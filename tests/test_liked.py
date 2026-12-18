from starlette.testclient import TestClient

from backend import app as app_mod


def _configure(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")


def _seed(database, article_id):
    feed = database.get_feeds()[0]
    database.upsert_article(
        {
            "id": article_id,
            "feedId": feed["id"],
            "externalId": article_id,
            "canonicalUrl": f"https://example.org/{article_id}",
            "title": f"Liked {article_id}",
            "author": "Author",
            "publishedAt": "2026-12-16T10:00:00Z",
            "wordCount": 180,
            "estimatedReadMinutes": 2,
            "isEvergreen": True,
            "topics": feed["topics"],
            "hookExcerpt": "Liked excerpt",
        }
    )


def test_liked_endpoint_order_scoping_and_auth(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
        assert client.get("/api/liked").status_code == 401
        assert client.post("/api/auth/setup", json={"username": "admin", "password": "test-password-123"}, headers=headers).status_code == 200
        database = app_mod.app.state.db
        _seed(database, "art-liked-1")
        _seed(database, "art-liked-2")
        for aid in ("art-liked-2", "art-liked-1"):
            assert client.post("/api/events", json={"articleId": aid, "signal": "like"}, headers=headers).status_code == 200
        res = client.get("/api/liked")
        assert res.status_code == 200
        items = res.json()["items"]
        assert [item["id"] for item in items] == ["art-liked-2", "art-liked-1"]
        assert items[0]["title"] == "Liked art-liked-2"
        assert items[0]["blog"]["id"] == database.get_feeds()[0]["id"]
        assert "readerHtml" in items[0]

        # Unlike removes from liked shelf; per-user isolation.
        assert client.post("/api/events", json={"articleId": "art-liked-2", "signal": "unlike"}, headers=headers).status_code == 200
        assert [item["id"] for item in client.get("/api/liked").json()["items"]] == ["art-liked-1"]

        assert client.post("/api/users", json={"username": "bob", "password": "bob-password-123"}, headers=headers).status_code == 201
        client.post("/api/auth/logout", json={}, headers=headers)
        assert client.post("/api/auth/login", json={"username": "bob", "password": "bob-password-123"}, headers=headers).status_code == 200
        assert client.get("/api/liked").json()["items"] == []
        assert client.post("/api/events", json={"articleId": "art-liked-1", "signal": "like"}, headers=headers).status_code == 200
        assert [item["id"] for item in client.get("/api/liked").json()["items"]] == ["art-liked-1"]
        client.post("/api/auth/logout", json={}, headers=headers)
        assert client.post("/api/auth/login", json={"username": "admin", "password": "test-password-123"}, headers=headers).status_code == 200
        assert [item["id"] for item in client.get("/api/liked").json()["items"]] == ["art-liked-1"]
