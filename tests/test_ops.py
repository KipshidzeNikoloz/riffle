import sqlite3

from starlette.testclient import TestClient

from backend import app as app_mod


def _configure(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")


def test_user_export_readiness_and_scoping(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
        assert client.get("/api/ready").status_code == 200
        assert client.get("/api/ready").json() == {"status": "ready"}
        assert client.get("/api/export").status_code == 401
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
        database.upsert_article(
            {
                "id": "art-export-1",
                "feedId": feed["id"],
                "externalId": "export-1",
                "canonicalUrl": "https://example.org/export-1",
                "title": "Exportable Article",
                "author": "Author",
                "publishedAt": "2026-12-16T10:00:00Z",
                "wordCount": 180,
                "estimatedReadMinutes": 2,
                "isEvergreen": True,
                "topics": feed["topics"],
            }
        )
        assert (
            client.post(
                "/api/events", json={"articleId": "art-export-1", "signal": "save"}, headers=headers
            ).status_code
            == 200
        )
        assert (
            client.post(
                "/api/highlights",
                json={"articleId": "art-export-1", "quote": "Export quote", "note": "Keep this"},
                headers=headers,
            ).status_code
            == 201
        )
        database.upsert_feed(
            {
                "id": "feed-export-admin",
                "title": "Admin Import",
                "domain": "admin.example",
                "feedUrl": "https://admin.example/feed.xml",
                "siteUrl": "https://admin.example",
                "sourceTier": "imported",
                "ownerUserId": 1,
            }
        )
        bob = client.post(
            "/api/users",
            json={"username": "bob", "password": "bob-password-123"},
            headers=headers,
        ).json()["user"]
        database.upsert_feed(
            {
                "id": "feed-export-bob",
                "title": "Bob Import",
                "domain": "bob.example",
                "feedUrl": "https://bob.example/feed.xml",
                "siteUrl": "https://bob.example",
                "sourceTier": "imported",
                "ownerUserId": bob["id"],
            }
        )

        exported = client.get("/api/export")
        assert exported.status_code == 200
        assert "attachment" in exported.headers.get("content-disposition", "")
        payload = exported.json()
        assert payload["schemaVersion"] == app_mod.db_mod.SCHEMA_VERSION
        assert payload["exportedAt"].endswith("Z")
        assert payload["user"]["username"] == "admin"
        assert "passwordHash" not in payload["user"]
        assert "password" not in str(payload["user"]).lower()
        assert payload["taste"]["theme"] in ("light", "dark")
        assert [row["articleId"] for row in payload["saved"]] == ["art-export-1"]
        assert payload["saved"][0]["snapshot"]["title"] == "Exportable Article"
        assert [h["quote"] for h in payload["highlights"]] == ["Export quote"]
        assert [f["id"] for f in payload["importedFeeds"]] == ["feed-export-admin"]

        # Readiness fails while the schema is behind.
        monkeypatch.setattr(database, "get_schema_version", lambda: 1)
        not_ready = client.get("/api/ready")
        assert not_ready.status_code == 503
        assert not_ready.json() == {"status": "migrating"}


def test_saved_snapshot_survives_hard_feed_deletion(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
        assert client.post(
            "/api/auth/setup",
            json={"username": "admin", "password": "test-password-123"},
            headers=headers,
        ).status_code == 200
        database = app_mod.app.state.db
        feed = database.upsert_feed(
            {
                "id": "feed-hard-delete",
                "title": "Disappearing Blog",
                "domain": "gone.example",
                "feedUrl": "https://gone.example/feed.xml",
                "siteUrl": "https://gone.example",
                "topics": ["indie-tech"],
            }
        )
        database.upsert_article(
            {
                "id": "art-hard-delete",
                "feedId": feed["id"],
                "externalId": "hard-delete-1",
                "canonicalUrl": "https://gone.example/post",
                "title": "Saved Before Deletion",
                "publishedAt": "2026-12-16T10:00:00Z",
                "wordCount": 180,
                "estimatedReadMinutes": 2,
                "hookExcerpt": "A saved excerpt.",
                "blocks": [{"type": "paragraph", "text": "Saved body paragraph."}],
                "readerHtml": "<p>Saved body paragraph.</p>",
            }
        )
        assert client.post(
            "/api/events",
            json={"articleId": "art-hard-delete", "signal": "save"},
            headers=headers,
        ).status_code == 200

        conn = sqlite3.connect(database.db_path)
        try:
            conn.execute("PRAGMA foreign_keys = ON")
            conn.execute("DELETE FROM feeds WHERE id = ?", (feed["id"],))
            conn.commit()
        finally:
            conn.close()

        assert database.get_article("art-hard-delete") is None
        assert client.get("/api/articles/art-hard-delete").status_code == 404
        saved = client.get("/api/saved").json()["items"]
        assert len(saved) == 1
        item = saved[0]
        assert item["id"] == "art-hard-delete"
        assert item["snapshotOnly"] is True
        assert item["title"] == "Saved Before Deletion"
        assert item["feedTitle"] == "Disappearing Blog"
        assert item["blog"]["title"] == "Disappearing Blog"
        assert item["blocks"][0]["text"] == "Saved body paragraph."
        assert "Saved body paragraph" in item["readerHtml"]
        exported = client.get("/api/export").json()
        assert [row["articleId"] for row in exported["saved"]] == ["art-hard-delete"]

def test_expensive_endpoint_rate_limits(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
        assert client.post(
            "/api/auth/setup",
            json={"username": "admin", "password": "test-password-123"},
            headers=headers,
        ).status_code == 200

        app_mod.app.state.rate_buckets = {}
        assert app_mod._consume_rate_limit(app_mod.app, 1, "unit", 2, 60) is True
        assert app_mod._consume_rate_limit(app_mod.app, 1, "unit", 2, 60) is True
        assert app_mod._consume_rate_limit(app_mod.app, 1, "unit", 2, 60) is False
        assert app_mod._consume_rate_limit(app_mod.app, 2, "unit", 2, 60) is True

        async def fake_discover(url):
            return {"url": url, "candidates": []}

        monkeypatch.setattr(app_mod.discovery_mod, "discover_feeds", fake_discover)
        app_mod.app.state.rate_buckets = {}
        for _ in range(10):
            assert client.post(
                "/api/feeds/discover",
                json={"url": "https://example.org"},
                headers=headers,
            ).status_code == 200
        limited = client.post(
            "/api/feeds/discover",
            json={"url": "https://example.org"},
            headers=headers,
        )
        assert limited.status_code == 429
        assert "Too many requests" in limited.json()["error"]

        started = []
        monkeypatch.setattr(app_mod, "_start_sync_task", lambda app: started.append(True))
        app_mod.app.state.rate_buckets = {}
        assert client.post("/api/sync/refresh", json={}, headers=headers).status_code == 200
        assert client.post("/api/sync/refresh", json={}, headers=headers).status_code == 200
        assert client.post("/api/sync/refresh", json={}, headers=headers).status_code == 429
        assert len(started) == 2
