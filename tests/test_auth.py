from starlette.testclient import TestClient

from backend import app as app_mod


def _configure(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")


def _seed_article(database):
    feed = database.get_feeds()[0]
    database.upsert_article(
        {
            "id": "art-auth-test",
            "feedId": feed["id"],
            "externalId": "auth-test",
            "canonicalUrl": "https://example.org/auth-test",
            "title": "Auth Test Article",
            "author": "Author",
            "publishedAt": "2026-12-16T10:00:00Z",
            "wordCount": 200,
            "estimatedReadMinutes": 2,
            "topics": feed["topics"],
            "isEvergreen": True,
        }
    )
    return feed


def test_auth_setup_login_session_policy_and_csrf(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver"}
        status = client.get("/api/auth/status").json()
        assert status["needsSetup"] is True
        assert status["authenticated"] is False
        assert client.get("/api/health").status_code == 200
        assert client.get("/api/bootstrap").status_code == 401
        assert client.post("/api/auth/setup", json={"username": "admin", "password": "short"}).status_code == 403

        # Every mutating endpoint requires an Origin/Sec-Fetch-Site signal.
        assert (
            client.post(
                "/api/auth/setup",
                json={"username": "admin", "password": "test-password-123"},
            ).status_code
            == 403
        )

        setup = client.post(
            "/api/auth/setup",
            json={"username": "Admin", "displayName": "Owner", "password": "test-password-123"},
            headers=headers,
        )
        assert setup.status_code == 200
        assert setup.json()["user"]["username"] == "admin"
        assert setup.json()["user"]["isAdmin"] is True
        set_cookie = setup.headers.get("set-cookie", "")
        assert "riffle_session=" in set_cookie
        assert "HttpOnly" in set_cookie
        assert "SameSite=lax" in set_cookie.lower() or "samesite=lax" in set_cookie.lower()
        assert "Secure" not in set_cookie

        status = client.get("/api/auth/status").json()
        assert status["needsSetup"] is False
        assert status["authenticated"] is True
        assert status["user"]["username"] == "admin"
        assert client.get("/api/bootstrap").status_code == 200

        # Setup can only run once.
        again = client.post(
            "/api/auth/setup",
            json={"username": "other", "password": "test-password-123"},
            headers=headers,
        )
        assert again.status_code == 403

        # Logout clears access; wrong password fails and eventually locks out.
        out = client.post("/api/auth/logout", json={}, headers=headers)
        assert out.status_code == 200
        assert client.get("/api/bootstrap").status_code == 401
        for _ in range(5):
            bad = client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "wrong-password"},
                headers=headers,
            )
            assert bad.status_code == 401
        locked = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "test-password-123"},
            headers=headers,
        )
        assert locked.status_code == 429


def test_multi_user_isolation_and_password_change(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver"}
        setup = client.post(
            "/api/auth/setup",
            json={"username": "admin", "password": "test-password-123"},
            headers=headers,
        )
        assert setup.status_code == 200
        database = app_mod.app.state.db
        feed = _seed_article(database)

        created = client.post(
            "/api/users",
            json={"username": "bob", "displayName": "Bob", "password": "bob-password-123"},
            headers=headers,
        )
        assert created.status_code == 201
        bob = created.json()["user"]
        assert bob["isAdmin"] is False
        assert "password" not in str(bob).lower()

        # Admin saves article.
        save_admin = client.post(
            "/api/events",
            json={"articleId": "art-auth-test", "signal": "save"},
            headers=headers,
        )
        assert save_admin.status_code == 200
        assert client.get("/api/saved").json()["items"][0]["id"] == "art-auth-test"

        # Switch to bob; bob has isolated taste and saved shelf.
        client.post("/api/auth/logout", json={}, headers=headers)
        login_bob = client.post(
            "/api/auth/login",
            json={"username": "BOB", "password": "bob-password-123"},
            headers=headers,
        )
        assert login_bob.status_code == 200
        assert client.get("/api/saved").json()["items"] == []
        assert client.get("/api/bootstrap").json()["taste"]["savedIds"] == []
        assert (
            client.post(
                "/api/users",
                json={"username": "eve", "password": "eve-password-123"},
                headers=headers,
            ).status_code
            == 403
        )
        bob_save = client.post(
            "/api/events",
            json={"articleId": "art-auth-test", "signal": "save"},
            headers=headers,
        )
        assert bob_save.status_code == 200
        assert bob_save.json()["taste"]["savedIds"] == ["art-auth-test"]

        # Admin still has their own saved article.
        client.post("/api/auth/logout", json={}, headers=headers)
        client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "test-password-123"},
            headers=headers,
        )
        assert client.get("/api/saved").json()["items"][0]["id"] == "art-auth-test"
        users = client.get("/api/users").json()["users"]
        assert [u["username"] for u in users] == ["admin", "bob"]

        wrong_current = client.post(
            "/api/auth/password",
            json={"currentPassword": "wrong", "newPassword": "new-password-123"},
            headers=headers,
        )
        assert wrong_current.status_code == 403
        changed = client.post(
            "/api/auth/password",
            json={"currentPassword": "test-password-123", "newPassword": "new-password-123"},
            headers=headers,
        )
        assert changed.status_code == 200
        client.post("/api/auth/logout", json={}, headers=headers)
        assert (
            client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "test-password-123"},
                headers=headers,
            ).status_code
            == 401
        )
        assert (
            client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "new-password-123"},
                headers=headers,
            ).status_code
            == 200
        )

        # Admin can delete bob, but cannot delete themselves.
        assert client.request("DELETE", f"/api/users/{bob['id']}", headers={**headers, "Content-Type": "application/json"}).status_code == 200
        assert client.request("DELETE", "/api/users/1", headers={**headers, "Content-Type": "application/json"}).status_code == 400
        assert database.get_user(bob["id"]) is None


def test_auth_rate_limits_proxy_ip_spray_password_and_cleanup(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver"}
        setup = client.post(
            "/api/auth/setup",
            json={"username": "admin", "password": "test-password-123"},
            headers=headers,
        )
        assert setup.status_code == 200
        database = app_mod.app.state.db

        # Strict Origin requirement even when Sec-Fetch-Site is present.
        assert (
            client.post(
                "/api/events",
                json={"signal": "seen"},
                headers={"Sec-Fetch-Site": "same-origin"},
            ).status_code
            == 403
        )
        assert (
            client.post(
                "/api/events",
                json={"signal": "seen"},
                headers={"Origin": "http://testserver", "Sec-Fetch-Site": "same-site"},
            ).status_code
            == 403
        )
        assert (
            client.post(
                "/api/events",
                json={"signal": "seen"},
                headers={"Origin": "http://testserver", "Sec-Fetch-Site": "same-origin"},
            ).status_code
            == 200
        )

        # Admin creation validates isAdmin and displayName types.
        assert (
            client.post(
                "/api/users",
                json={"username": "badadmin", "password": "bad-password-123", "isAdmin": "false"},
                headers=headers,
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/users",
                json={"username": "badname", "password": "bad-password-123", "displayName": 5},
                headers=headers,
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/users",
                json={"username": "strictadmin", "password": "strict-password-123", "isAdmin": True},
                headers=headers,
            ).json()["user"]["isAdmin"]
            is True
        )

        client.post("/api/auth/logout", json={}, headers=headers)
        monkeypatch.setenv("RIFFLE_TRUST_PROXY_HEADERS", "1")
        base = {"Origin": "http://testserver"}
        for _ in range(5):
            bad = client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "wrong-password"},
                headers={**base, "X-Forwarded-For": "203.0.113.10"},
            )
            assert bad.status_code == 401
        locked = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "test-password-123"},
            headers={**base, "X-Forwarded-For": "203.0.113.10"},
        )
        assert locked.status_code == 429
        other_ip = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "test-password-123"},
            headers={**base, "X-Forwarded-For": "203.0.113.20"},
        )
        assert other_ip.status_code == 200

        # Password change wrong-current attempts are rate-limited.
        for _ in range(5):
            wrong_pw = client.post(
                "/api/auth/password",
                json={"currentPassword": "wrong", "newPassword": "new-password-123"},
                headers=base,
            )
            assert wrong_pw.status_code == 403
        assert (
            client.post(
                "/api/auth/password",
                json={"currentPassword": "test-password-123", "newPassword": "new-password-123"},
                headers=base,
            ).status_code
            == 429
        )
        database.clear_auth_attempts("password:1")

        # One IP spraying many usernames hits the per-IP cap.
        for idx in range(20):
            spray = client.post(
                "/api/auth/login",
                json={"username": f"ghost{idx}", "password": "wrong-password"},
                headers={**base, "X-Forwarded-For": "198.51.100.7"},
            )
            assert spray.status_code == 401
        assert (
            client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "test-password-123"},
                headers={**base, "X-Forwarded-For": "198.51.100.7"},
            ).status_code
            == 429
        )

        # Old auth attempt rows are pruned opportunistically.
        with database._connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO auth_attempts (key, attempts, first_attempt_at, locked_until) VALUES (?, ?, ?, NULL)",
                ("old-key", 1, "2020-01-01T00:00:00Z"),
            )
        assert database.cleanup_auth_attempts() >= 1
        with database._connect() as conn:
            assert conn.execute("SELECT 1 FROM auth_attempts WHERE key = 'old-key'").fetchone() is None


def test_login_lockout_is_scoped_per_ip_and_clears_credential_attempts(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    monkeypatch.setenv("RIFFLE_TRUST_PROXY_HEADERS", "1")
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
        client.post("/api/auth/logout", json={}, headers=headers)
        database = app_mod.app.state.db
        monkeypatch.setattr(
            app_mod.auth_mod,
            "verify_password",
            lambda password, stored_hash: password == "test-password-123",
        )

        # Distributed guesses across many IPs must not globally lock the username.
        for idx in range(26):
            bad = client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "wrong-password"},
                headers={**headers, "X-Forwarded-For": f"203.0.113.{idx + 1}"},
            )
            assert bad.status_code == 401
        assert database.auth_lock_until("user:admin") is None
        assert (
            client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "test-password-123"},
                headers={**headers, "X-Forwarded-For": "198.51.100.99"},
            ).status_code
            == 200
        )
        client.post("/api/auth/logout", json={}, headers=headers)

        # Successful login clears credential failures and stale legacy global keys.
        for _ in range(4):
            bad = client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "wrong-password"},
                headers={**headers, "X-Forwarded-For": "203.0.113.50"},
            )
            assert bad.status_code == 401
        with database._connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO auth_attempts (key, attempts, first_attempt_at, locked_until) "
                "VALUES (?, ?, ?, ?)",
                ("user:admin", 25, "2026-12-20T00:00:00Z", "2099-01-01T00:00:00Z"),
            )
        success = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "test-password-123"},
            headers={**headers, "X-Forwarded-For": "203.0.113.50"},
        )
        assert success.status_code == 200
        with database._connect() as conn:
            keys = {
                row["key"]
                for row in conn.execute("SELECT key FROM auth_attempts").fetchall()
            }
        assert "203.0.113.50:admin" not in keys
        assert "user:admin" not in keys
        # Credential attempts reset: four more failures stay unauthorized, not locked.
        client.post("/api/auth/logout", json={}, headers=headers)
        for _ in range(4):
            again = client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "wrong-password"},
                headers={**headers, "X-Forwarded-For": "203.0.113.50"},
            )
            assert again.status_code == 401


def test_setup_rate_limit_throttles_setup_token_bruteforce(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    monkeypatch.setenv("RIFFLE_SETUP_TOKEN", "setup-secret")
    monkeypatch.setenv("RIFFLE_TRUST_PROXY_HEADERS", "1")
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
        for _ in range(5):
            attempt = client.post(
                "/api/auth/setup",
                json={
                    "username": "admin",
                    "password": "test-password-123",
                    "setupToken": "wrong-token",
                },
                headers={**headers, "X-Forwarded-For": "198.51.100.10"},
            )
            assert attempt.status_code == 403
        blocked = client.post(
            "/api/auth/setup",
            json={
                "username": "admin",
                "password": "test-password-123",
                "setupToken": "setup-secret",
            },
            headers={**headers, "X-Forwarded-For": "198.51.100.10"},
        )
        assert blocked.status_code == 429
        # Another client IP is not affected and still sets up successfully.
        setup = client.post(
            "/api/auth/setup",
            json={
                "username": "admin",
                "password": "test-password-123",
                "setupToken": "setup-secret",
            },
            headers={**headers, "X-Forwarded-For": "203.0.113.20"},
        )
        assert setup.status_code == 200


def test_oversized_password_is_rejected_before_scrypt(tmp_path, monkeypatch):
    from backend import auth as auth_mod

    _configure(tmp_path, monkeypatch)
    oversized = "x" * (auth_mod.MAX_PASSWORD_LENGTH + 1)
    scrypt_calls = []
    real_scrypt = auth_mod.hashlib.scrypt

    def spy_scrypt(*args, **kwargs):
        scrypt_calls.append(1)
        return real_scrypt(*args, **kwargs)

    monkeypatch.setattr(auth_mod.hashlib, "scrypt", spy_scrypt)
    valid_hash = auth_mod.hash_password("test-password-123")
    assert len(scrypt_calls) == 1
    scrypt_calls.clear()
    assert auth_mod.verify_password(oversized, valid_hash) is False
    assert scrypt_calls == []
    assert auth_mod.validate_password(oversized) is False
    import pytest

    with pytest.raises(ValueError):
        auth_mod.hash_password(oversized)
    assert scrypt_calls == []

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
        client.post("/api/auth/logout", json={}, headers=headers)
        scrypt_calls.clear()
        rejected = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": oversized},
            headers=headers,
        )
        assert rejected.status_code == 401
        assert scrypt_calls == []


def test_trusted_proxy_https_sets_secure_cookie_and_security_headers(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    monkeypatch.setenv("RIFFLE_TRUST_PROXY_HEADERS", "1")
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
        setup = client.post(
            "/api/auth/setup",
            json={"username": "admin", "password": "test-password-123"},
            headers=headers,
        )
        assert setup.status_code == 200
        assert "Secure" not in setup.headers.get("set-cookie", "")

        page = client.get("/", headers={"X-Forwarded-Proto": "https"})
        assert page.status_code == 200
        assert page.headers.get("strict-transport-security") == (
            "max-age=31536000; includeSubDomains"
        )
        assert page.headers.get("x-frame-options") == "DENY"
        assert page.headers.get("permissions-policy") == (
            "camera=(), microphone=(), geolocation=()"
        )
        csp = page.headers.get("content-security-policy", "")
        assert "form-action 'self'" in csp
        plain_page = client.get("/")
        assert "strict-transport-security" not in plain_page.headers

        status = client.get("/api/status")
        assert status.headers.get("cache-control") == "no-store"
        auth_status = client.get("/api/auth/status")
        assert auth_status.headers.get("cache-control") == "no-store"

        client.post("/api/auth/logout", json={}, headers=headers)
        proxied_login = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "test-password-123"},
            headers={**headers, "Origin": "https://testserver", "X-Forwarded-Proto": "https"},
        )
        assert proxied_login.status_code == 200
        assert "Secure" in proxied_login.headers.get("set-cookie", "")
        # Restore a plain session for the remaining checks.
        client.cookies.clear()
        assert (
            client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "test-password-123"},
                headers=headers,
            ).status_code
            == 200
        )


def test_non_admin_cannot_trigger_sync_and_status_is_scoped(tmp_path, monkeypatch):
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
        private_feed = database.upsert_feed(
            {
                "id": "feed-admin-private-sync",
                "title": "Admin Private Sync",
                "domain": "adminsync.example",
                "feedUrl": "https://adminsync.example/feed.xml",
                "siteUrl": "https://adminsync.example",
                "sourceTier": "imported",
                "ownerUserId": 1,
                "topics": ["indie-tech"],
            }
        )
        database.upsert_article(
            {
                "id": "art-admin-private-sync",
                "feedId": private_feed["id"],
                "externalId": "admin-private-sync",
                "canonicalUrl": "https://adminsync.example/post",
                "title": "Admin Private Sync Article",
                "author": "Admin",
                "publishedAt": "2026-12-16T10:00:00Z",
                "wordCount": 180,
                "estimatedReadMinutes": 2,
                "isEvergreen": True,
                "topics": ["indie-tech"],
            }
        )
        created = client.post(
            "/api/users",
            json={"username": "bob", "password": "bob-password-123"},
            headers=headers,
        )
        assert created.status_code == 201
        monkeypatch.setattr(app_mod.app.state.sync_manager, "status", "syncing", raising=False)
        client.post("/api/auth/logout", json={}, headers=headers)
        assert (
            client.post(
                "/api/auth/login",
                json={"username": "bob", "password": "bob-password-123"},
                headers=headers,
            ).status_code
            == 200
        )
        started = []
        monkeypatch.setattr(app_mod, "_start_sync_task", lambda app: started.append(True))
        refused = client.post("/api/sync/refresh", json={}, headers=headers)
        assert refused.status_code == 403
        assert started == []
        status = client.get("/api/status").json()
        assert status["cachedArticleCount"] == 0
        assert status["cachedDeckCount"] == 0
        assert status["degradedFeedCount"] == 0
        assert status["activeJob"] is None
        assert status["totalCount"] == 0



def test_password_hash_uses_hardened_scrypt_and_verifies_legacy_cost():
    from backend import auth as auth_mod

    legacy = auth_mod.hash_password("correct horse battery staple")
    scheme, n_raw, r_raw, p_raw, salt_raw, digest_raw = legacy.split("$")
    assert scheme == "scrypt"
    assert int(n_raw) == 2**15
    assert auth_mod.verify_password("correct horse battery staple", legacy) is True
    assert auth_mod.verify_password("wrong password", legacy) is False
    # Existing hashes produced with the previous cost still verify.
    import base64, hashlib

    salt = b"0123456789abcdef"
    digest = hashlib.scrypt(
        b"old-password-123", salt=salt, n=2**14, r=8, p=1, dklen=32
    )
    old_hash = "scrypt$16384$8$1${}${}".format(
        base64.b64encode(salt).decode(), base64.b64encode(digest).decode()
    )
    assert auth_mod.verify_password("old-password-123", old_hash) is True
