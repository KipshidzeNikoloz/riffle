from concurrent.futures import ThreadPoolExecutor

from starlette.testclient import TestClient

from backend import app as app_mod, db as db_mod


def _configure(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")


def _headers():
    return {"Origin": "http://testserver", "Content-Type": "application/json"}


def _setup_admin(client):
    assert (
        client.post(
            "/api/auth/setup",
            json={"username": "admin", "password": "test-password-123"},
            headers=_headers(),
        ).status_code
        == 200
    )


def test_cross_user_private_feed_article_events_highlights_and_opml(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    monkeypatch.setattr(app_mod, "_start_sync_task", lambda app: None)
    monkeypatch.setattr(app_mod.config, "is_safe_public_url", lambda url: True)
    with TestClient(app_mod.app) as client:
        _setup_admin(client)
        database = app_mod.app.state.db
        private_feed = database.upsert_feed(
            {
                "id": "feed-admin-private",
                "title": "Admin Private",
                "domain": "private.example",
                "feedUrl": "https://private.example/feed.xml",
                "siteUrl": "https://private.example",
                "sourceTier": "imported",
                "ownerUserId": 1,
            }
        )
        database.upsert_article(
            {
                "id": "art-admin-private",
                "feedId": private_feed["id"],
                "externalId": "priv-1",
                "canonicalUrl": "https://private.example/secret-post",
                "title": "Secret Admin Article",
                "author": "Admin",
                "publishedAt": "2026-12-16T10:00:00Z",
                "wordCount": 180,
                "estimatedReadMinutes": 2,
                "isEvergreen": True,
                "topics": ["indie-tech"],
                "hookExcerpt": "Private hook",
                "readerHtml": "<p>Private body</p>",
            }
        )
        assert client.post("/api/users", json={"username": "bob", "password": "bob-password-123"}, headers=_headers()).status_code == 201
        bob_id = next(u["id"] for u in database.list_users() if u["username"] == "bob")
        client.post("/api/auth/logout", json={}, headers=_headers())
        assert client.post("/api/auth/login", json={"username": "bob", "password": "bob-password-123"}, headers=_headers()).status_code == 200

        assert client.get("/api/articles/art-admin-private").status_code == 404
        assert client.get(f"/api/feeds/{private_feed['id']}").status_code == 404
        for signal in ("save", "like", "follow-blog", "mute-blog"):
            assert client.post("/api/events", json={"articleId": "art-admin-private", "signal": signal}, headers=_headers()).status_code == 200
        assert client.post("/api/events", json={"feedId": private_feed["id"], "signal": "follow-blog"}, headers=_headers()).status_code == 200
        assert client.post("/api/highlights", json={"articleId": "art-admin-private", "quote": "stolen"}, headers=_headers()).status_code == 404
        assert client.get("/api/saved").json()["items"] == []
        assert client.get("/api/liked").json()["items"] == []
        assert client.get("/api/highlights").json()["items"] == []
        bob_taste = database.get_taste(bob_id)
        for field in ("likedIds", "followedFeedIds", "mutedFeedIds"):
            assert private_feed["id"] not in (bob_taste.get(field) or [])
            assert "art-admin-private" not in (bob_taste.get(field) or [])
        assert client.get("/api/bootstrap").json()["stats"]["articleCount"] == 0

        # OPML import by Bob cannot resurrect or rename Admin's removed private feed.
        assert client.post("/api/auth/logout", json={}, headers=_headers()).status_code == 200
        assert client.post("/api/auth/login", json={"username": "admin", "password": "test-password-123"}, headers=_headers()).status_code == 200
        assert client.delete(f"/api/feeds/{private_feed['id']}", headers=_headers()).status_code == 200
        client.post("/api/auth/logout", json={}, headers=_headers())
        assert client.post("/api/auth/login", json={"username": "bob", "password": "bob-password-123"}, headers=_headers()).status_code == 200
        xml = (
            '<?xml version="1.0"?><opml version="2.0"><body>'
            '<outline text="Hijack" xmlUrl="https://private.example/feed.xml" />'
            "</body></opml>"
        )
        imported = client.post("/api/opml/import", json={"xml": xml}, headers=_headers())
        assert imported.status_code == 200
        admin_feed_after = database.get_feed(private_feed["id"])
        assert admin_feed_after["status"] == "removed"
        assert admin_feed_after["ownerUserId"] == 1
        assert admin_feed_after["title"] == "Admin Private"
        bob_feeds = [
            f for f in database.get_feeds(user_id=bob_id)
            if f["feedUrl"] == "https://private.example/feed.xml"
        ]
        assert len(bob_feeds) == 1
        assert bob_feeds[0]["id"] != private_feed["id"]
        assert bob_feeds[0]["ownerUserId"] == bob_id
        assert bob_feeds[0]["title"] != "Admin Private"

        # Deleting a user removes their owned private feeds.
        client.post("/api/auth/logout", json={}, headers=_headers())
        assert client.post("/api/auth/login", json={"username": "admin", "password": "test-password-123"}, headers=_headers()).status_code == 200
        assert client.delete(f"/api/users/{bob_id}", headers=_headers()).status_code == 200
        assert database.get_feed(bob_feeds[0]["id"]) is None


def test_unauth_oversized_body_gets_401_and_proxy_host_spoof_stays_blocked(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        oversized = client.post(
            "/api/events",
            content=b" " * (2 * 1024 * 1024 + 10),
            headers={"Origin": "http://testserver", "Content-Type": "application/json"},
        )
        assert oversized.status_code == 401
        _setup_admin(client)
        monkeypatch.setenv("RIFFLE_TRUST_PROXY_HEADERS", "1")
        spoofed = client.post(
            "/api/events",
            json={"signal": "seen"},
            headers={
                "Origin": "https://evil.example",
                "X-Forwarded-Host": "evil.example",
                "X-Forwarded-Proto": "https",
            },
        )
        assert spoofed.status_code == 403
        monkeypatch.setenv("RIFFLE_ALLOWED_ORIGINS", "https://riffle.example")
        allowed = client.post(
            "/api/events",
            json={"signal": "seen"},
            headers={"Origin": "https://riffle.example"},
        )
        assert allowed.status_code == 200


def test_auth_atomic_setup_failure_rotation_and_token(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    database = db_mod.Database(tmp_path / "riffle.db")
    database.init_and_seed(tmp_path / "missing-seed.json")

    # Concurrent failures serialize and lock the key.
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lambda _: database.record_auth_failure("ip:user", max_attempts=5), range(8)))
    assert database.auth_lock_until("ip:user") is not None
    with database._connect() as conn:
        row = conn.execute("SELECT attempts FROM auth_attempts WHERE key = 'ip:user'").fetchone()
    assert int(row["attempts"]) == 8

    # First-admin creation is atomic; only one concurrent caller wins.
    def first_admin(idx):
        return database.create_first_admin(f"admin{idx}", "hash")

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(first_admin, range(4)))
    assert len([r for r in results if r is not None]) == 1
    assert database.delete_user(1) is True

    with TestClient(app_mod.app) as client:
        monkeypatch.setenv("RIFFLE_SETUP_TOKEN", "setup-secret")
        assert client.get("/api/auth/status").json()["setupTokenRequired"] is True
        assert (
            client.post(
                "/api/auth/setup",
                json={"username": "admin", "password": "test-password-123"},
                headers=_headers(),
            ).status_code
            == 403
        )
        setup = client.post(
            "/api/auth/setup",
            json={
                "username": "admin",
                "password": "test-password-123",
                "setupToken": "setup-secret",
            },
            headers=_headers(),
        )
        assert setup.status_code == 200
        old_cookie = client.cookies.get("riffle_session")
        assert old_cookie
        changed = client.post(
            "/api/auth/password",
            json={"currentPassword": "test-password-123", "newPassword": "new-password-123"},
            headers=_headers(),
        )
        assert changed.status_code == 200
        new_cookie = client.cookies.get("riffle_session")
        assert new_cookie and new_cookie != old_cookie
        assert client.get("/api/bootstrap").status_code == 200
        with TestClient(app_mod.app) as stale_client:
            stale_client.cookies.set("riffle_session", old_cookie)
            assert stale_client.get("/api/bootstrap").status_code == 401


def test_feed_url_uniqueness_is_scoped_per_owner(tmp_path):
    database = db_mod.Database(tmp_path / "riffle.db")
    database.init_and_seed(tmp_path / "missing-seed.json")
    alice = database.create_user("alice", "h")
    bob = database.create_user("bob", "h")
    base = {
        "title": "Shared Feed URL",
        "domain": "shared.example",
        "feedUrl": "https://shared.example/feed.xml",
        "siteUrl": "https://shared.example",
        "sourceTier": "imported",
    }
    a = database.upsert_feed({**base, "ownerUserId": alice["id"]})
    b = database.upsert_feed({**base, "ownerUserId": bob["id"]})
    assert a["id"] != b["id"]
    assert a["ownerUserId"] == alice["id"]
    assert b["ownerUserId"] == bob["id"]
    a2 = database.upsert_feed({**base, "ownerUserId": alice["id"], "title": "Updated"})
    assert a2["id"] == a["id"]
    assert a2["title"] == "Updated"
