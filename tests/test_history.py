from starlette.testclient import TestClient

from backend import app as app_mod


def _configure(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")


def test_reading_history_records_views_isolation_and_clear(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
        assert (
            client.post(
                "/api/auth/setup",
                json={"username": "admin", "password": "test-password-123"},
                headers=headers,
            ).status_code
            == 200
        )
        database = app_mod.app.state.db
        feed = database.get_feeds()[0]
        for art_id, title in (("art-history-1", "History One"), ("art-history-2", "History Two")):
            database.upsert_article(
                {
                    "id": art_id,
                    "feedId": feed["id"],
                    "externalId": art_id,
                    "canonicalUrl": f"https://example.org/{art_id}",
                    "title": title,
                    "author": "Author",
                    "publishedAt": "2026-12-18T10:00:00Z",
                    "wordCount": 200,
                    "estimatedReadMinutes": 2,
                    "isEvergreen": True,
                    "topics": feed.get("topics") or [],
                    "heroImage": {"url": "https://images.example/h.jpg", "alt": title},
                }
            )

        events = client.post(
            "/api/events",
            json={
                "events": [
                    {
                        "articleId": "art-history-1",
                        "feedId": feed["id"],
                        "signal": "reader-open",
                        "timestamp": "2026-12-19T10:00:00Z",
                    },
                    {
                        "articleId": "art-history-2",
                        "feedId": feed["id"],
                        "signal": "seen",
                        "timestamp": "2026-12-19T11:00:00Z",
                    },
                ]
            },
            headers=headers,
        )
        assert events.status_code == 200
        history = client.get("/api/history").json()
        assert [item["id"] for item in history["items"]] == [
            "art-history-2",
            "art-history-1",
        ]
        by_id = {item["id"]: item for item in history["items"]}
        assert by_id["art-history-1"]["openedAt"] == "2026-12-19T10:00:00Z"
        assert by_id["art-history-1"]["viewedAt"] == "2026-12-19T10:00:00Z"
        assert by_id["art-history-2"]["openedAt"] is None
        assert by_id["art-history-1"]["blog"]["id"] == feed["id"]
        assert by_id["art-history-1"]["heroImage"]["proxiedUrl"].startswith("/api/image?url=")
        assert by_id["art-history-1"]["feedTitle"] == feed["title"]

        # A later reader-open updates viewed/opened timestamps and moves the item first.
        client.post(
            "/api/events",
            json={
                "articleId": "art-history-1",
                "feedId": feed["id"],
                "signal": "reader-open",
                "timestamp": "2026-12-19T12:00:00Z",
            },
            headers=headers,
        )
        history = client.get("/api/history", params={"limit": 1}).json()
        assert len(history["items"]) == 1
        assert history["items"][0]["id"] == "art-history-1"
        assert history["items"][0]["openedAt"] == "2026-12-19T12:00:00Z"

        # History is per-user.
        bob = client.post(
            "/api/users",
            json={"username": "bob", "password": "bob-password-123"},
            headers=headers,
        )
        assert bob.status_code == 201
        client.post("/api/auth/logout", json={}, headers=headers)
        assert (
            client.post(
                "/api/auth/login",
                json={"username": "bob", "password": "bob-password-123"},
                headers=headers,
            ).status_code
            == 200
        )
        assert client.get("/api/history").json()["items"] == []
        assert client.delete("/api/history", headers=headers).json()["cleared"] == 0

        client.post("/api/auth/logout", json={}, headers=headers)
        assert (
            client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "test-password-123"},
                headers=headers,
            ).status_code
            == 200
        )

        # Removed feeds/private content are hidden from history.
        database.update_feed_metadata(feed["id"], {"status": "removed"})
        assert client.get("/api/history").json()["items"] == []
        database.update_feed_metadata(feed["id"], {"status": "active"})

        export = client.get("/api/export").json()
        assert {item["id"] for item in export["history"]} == {"art-history-1", "art-history-2"}

        cleared = client.delete("/api/history", headers=headers)
        assert cleared.status_code == 200
        assert cleared.json()["cleared"] == 2
        assert client.get("/api/history").json()["items"] == []
        assert client.get("/api/export").json()["history"] == []
        assert client.get("/api/bootstrap").json()["taste"]["seenArticleIds"] == []
