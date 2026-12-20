import asyncio

import httpx
import pytest
from starlette.testclient import TestClient

from backend import app as app_mod, config, db as db_mod, discovery, images, rss, worker

ICO_BYTES = b"\x00\x00\x01\x00\x01\x00\x01\x01\x00\x00\x01\x00\x18\x00\x30\x00\x00\x00\x16\x00\x00\x00"


def _configure(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")


def _setup_admin(client):
    headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
    assert (
        client.post(
            "/api/auth/setup",
            json={"username": "admin", "password": "test-password-123"},
            headers=headers,
        ).status_code
        == 200
    )
    return headers


def test_migration_15_adds_feed_icon_columns_and_preserves_icons(tmp_path, monkeypatch):
    db_path = tmp_path / "icon-migration.db"
    database = db_mod.Database(db_path)
    real_migrations = db_mod._MIGRATIONS
    monkeypatch.setattr(db_mod, "_MIGRATIONS", real_migrations[:14])
    database.init_and_seed(tmp_path / "missing-seed.json")
    assert database.get_schema_version() == 14
    feed = database.upsert_feed(
        {
            "id": "feed-icon-migration",
            "title": "Icon Migration",
            "domain": "icon.example",
            "feedUrl": "https://icon.example/feed.xml",
            "siteUrl": "https://icon.example",
            "topics": ["indie-tech"],
        }
    )
    with database._connect() as conn:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(feeds)")}
    assert "icon_url" not in columns
    assert "icon_fetched_at" not in columns

    monkeypatch.setattr(db_mod, "_MIGRATIONS", real_migrations)
    assert database.migrate() == db_mod.SCHEMA_VERSION == 15
    migrated = database.get_feed(feed["id"])
    assert migrated["iconUrl"] == ""
    assert migrated["iconFetchedAt"] is None
    database.update_feed_metadata(
        feed["id"],
        {
            "iconUrl": "https://icon.example/apple-touch-icon.png",
            "iconFetchedAt": "2026-12-20T00:00:00Z",
        },
    )
    updated = database.get_feed(feed["id"])
    assert updated["iconUrl"] == "https://icon.example/apple-touch-icon.png"
    assert updated["iconFetchedAt"] == "2026-12-20T00:00:00Z"
    assert updated["iconEndpoint"] == f"/api/feeds/{feed['id']}/icon"
    # Re-upserting feed metadata must not wipe the stored icon.
    database.upsert_feed({**feed, "title": "Renamed"})
    preserved = database.get_feed(feed["id"])
    assert preserved["title"] == "Renamed"
    assert preserved["iconUrl"] == "https://icon.example/apple-touch-icon.png"


def test_rss_atom_rss_json_feed_icons_are_extracted(monkeypatch):
    atom = b"""<?xml version="1.0"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <title>Atom</title>
      <icon>https://example.org/assets/icon.png</icon>
      <entry>
        <id>a1</id><title>Entry</title>
        <link rel="alternate" href="https://example.org/a1" />
      </entry>
    </feed>"""
    entries, icon_url, error = rss._parse_feed_document(atom, "https://example.org/atom.xml")
    assert error is None
    assert entries and entries[0]["title"] == "Entry"
    assert icon_url == "https://example.org/assets/icon.png"

    rss_doc = b"""<?xml version="1.0"?>
    <rss version="2.0"><channel>
      <title>RSS</title>
      <image><url>/favicon.ico</url></image>
      <item><title>Post</title><link>https://example.org/post</link></item>
    </channel></rss>"""
    entries, icon_url, error = rss._parse_feed_document(rss_doc, "https://example.org/feed.xml")
    assert error is None
    assert entries and entries[0]["title"] == "Post"
    assert icon_url == "https://example.org/favicon.ico"

    json_feed = b'{"version":"https://jsonfeed.org/version/1.1","icon":"/icon.webp","items":[{"id":"j1","url":"https://example.org/j1","title":"JSON"}]}'
    entries, icon_url, error = rss._parse_feed_document(json_feed, "https://example.org/feed.json")
    assert error is None
    assert entries and entries[0]["title"] == "JSON"
    assert icon_url == "https://example.org/icon.webp"

    monkeypatch.setattr(rss, "is_safe_public_url", lambda url: url.startswith("https://example.org/"))
    transport = httpx.MockTransport(
        lambda request: httpx.Response(
            200,
            headers={"content-type": "application/atom+xml"},
            content=atom,
        )
    )

    async def fake_fetch():
        async with httpx.AsyncClient(transport=transport) as client:
            return await rss.fetch_feed(client, {"feedUrl": "https://example.org/atom.xml"})

    fetched = asyncio.run(fake_fetch())
    assert fetched["status"] == "ok"
    assert fetched["icon_url"] == "https://example.org/assets/icon.png"


def test_html_discovery_extracts_favicon_and_apple_touch_icon(monkeypatch):
    monkeypatch.setattr(discovery.config, "is_safe_public_url", lambda url: url.startswith("https://allowed.example/"))

    def handler(request):
        if request.url.path == "/site":
            return httpx.Response(
                200,
                headers={"content-type": "text/html"},
                content=(
                    '<html><head>'
                    '<link rel="alternate" type="application/rss+xml" href="/feed.xml">'
                    '<link rel="apple-touch-icon" href="/touch.png">'
                    '<link rel="icon" href="/assets/favicon.png">'
                    '</head></html>'
                ),
            )
        if request.url.path == "/apple":
            return httpx.Response(
                200,
                headers={"content-type": "text/html"},
                content='<html><head><link rel="apple-touch-icon" href="/touch.png"></head></html>',
            )
        return httpx.Response(404, content=b"")

    transport = httpx.MockTransport(handler)
    site = asyncio.run(
        discovery.discover_feeds("https://allowed.example/site", transport=transport)
    )
    assert site["iconUrl"] == "https://allowed.example/assets/favicon.png"
    apple = asyncio.run(
        discovery.discover_feeds("https://allowed.example/apple", transport=transport)
    )
    assert apple["iconUrl"] == "https://allowed.example/touch.png"


def test_worker_stores_feed_icon_url_metadata(tmp_path):
    database = db_mod.Database(tmp_path / "worker-icon.db")
    database.init_and_seed(tmp_path / "missing-seed.json")
    feed = database.upsert_feed(
        {
            "id": "feed-worker-icon",
            "title": "Worker Icon",
            "domain": "worker-icon.example",
            "feedUrl": "https://worker-icon.example/feed.xml",
            "siteUrl": "https://worker-icon.example",
            "topics": ["indie-tech"],
        }
    )

    async def fake_fetch(client, target):
        assert target["id"] == feed["id"]
        return {
            "status": "ok",
            "etag": None,
            "last_modified": None,
            "icon_url": "https://icon.example/feed-icon.ico",
            "entries": [],
        }

    asyncio.run(worker.sync_once(database, limit=1, feed_fetcher=fake_fetch))
    updated = database.get_feed(feed["id"])
    assert updated["iconUrl"] == "https://icon.example/feed-icon.ico"
    assert updated["iconFetchedAt"]
    assert updated["iconEndpoint"] == f"/api/feeds/{feed['id']}/icon"


def test_feed_icon_endpoint_auth_cache_fallback_and_ssrf(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = _setup_admin(client)
        missing_icon = client.get("/api/feeds/missing/icon")
        assert missing_icon.status_code == 404
        assert "private" in missing_icon.headers["cache-control"]
        assert "no-store" in missing_icon.headers["cache-control"]
        database = app_mod.app.state.db
        feed = database.upsert_feed(
            {
                "id": "feed-icon-api",
                "title": "Icon API",
                "domain": "icons.example",
                "feedUrl": "https://icons.example/feed.xml",
                "siteUrl": "https://icons.example",
                "topics": ["indie-tech"],
            }
        )
        database.update_feed_metadata(
            feed["id"], {"iconUrl": "https://icons.example/apple-touch-icon.png"}
        )
        detail = client.get(f"/api/feeds/{feed['id']}").json()["feed"]
        assert detail["iconUrl"] == "https://icons.example/apple-touch-icon.png"
        assert detail["iconEndpoint"] == f"/api/feeds/{feed['id']}/icon"
        directory_feed = database.get_feed(feed["id"])
        summary = app_mod._safe_blog_summary(directory_feed)
        assert summary["iconUrl"] == directory_feed["iconUrl"]
        assert summary["iconEndpoint"] == f"/api/feeds/{feed['id']}/icon"
        listed = client.get("/api/feeds?q=Icon").json()["feeds"]
        listed_feed = next(item for item in listed if item["id"] == feed["id"])
        assert listed_feed["iconUrl"] == directory_feed["iconUrl"]
        assert listed_feed["iconEndpoint"] == f"/api/feeds/{feed['id']}/icon"

        calls = []

        async def fake_fetch_icon(url, **kwargs):
            calls.append(url)
            return ICO_BYTES, "image/x-icon"

        monkeypatch.setattr(images, "fetch_icon", fake_fetch_icon)
        first = client.get(f"/api/feeds/{feed['id']}/icon")
        assert first.status_code == 200
        assert first.content == ICO_BYTES
        assert first.headers["content-type"].startswith("image/x-icon")
        assert "private" in first.headers["cache-control"]
        second = client.get(f"/api/feeds/{feed['id']}/icon")
        assert second.status_code == 200
        assert calls == ["https://icons.example/apple-touch-icon.png"]

        # Fallback to site /favicon.ico when no stored icon URL exists.
        another = database.upsert_feed(
            {
                "id": "feed-icon-fallback",
                "title": "Fallback Icon",
                "domain": "fallback.example",
                "feedUrl": "https://fallback.example/feed.xml",
                "siteUrl": "https://fallback.example/blog",
                "topics": ["indie-tech"],
            }
        )
        calls.clear()
        fallback = client.get(f"/api/feeds/{another['id']}/icon")
        assert fallback.status_code == 200
        assert calls == ["https://fallback.example/favicon.ico"]

        # Failures bubble as 404 instead of 500 and are negatively cached briefly.
        fail_calls = []

        async def failing_fetch_icon(url, **kwargs):
            fail_calls.append(url)
            raise images.ImageProxyError(502, "upstream failed")

        monkeypatch.setattr(images, "fetch_icon", failing_fetch_icon)
        database.update_feed_metadata(another["id"], {"iconUrl": ""})
        app_mod.app.state.icon_cache.clear()
        app_mod.app.state.icon_fail_cache.clear()
        failed_first = client.get(f"/api/feeds/{another['id']}/icon")
        assert failed_first.status_code == 404
        assert "private" in failed_first.headers["cache-control"]
        assert "no-store" in failed_first.headers["cache-control"]
        failed_second = client.get(f"/api/feeds/{another['id']}/icon")
        assert failed_second.status_code == 404
        assert fail_calls == ["https://fallback.example/favicon.ico"]

        # A feed whose stored and fallback URLs are both unsafe never fetches.
        unsafe = database.upsert_feed(
            {
                "id": "feed-icon-unsafe",
                "title": "Unsafe Icon",
                "domain": "127.0.0.1",
                "feedUrl": "https://unsafe.example/feed.xml",
                "siteUrl": "http://127.0.0.1/site",
                "topics": ["indie-tech"],
            }
        )
        database.update_feed_metadata(unsafe["id"], {"iconUrl": "http://127.0.0.1/icon.ico"})
        calls.clear()
        assert client.get(f"/api/feeds/{unsafe['id']}/icon").status_code == 404
        assert calls == []

        # Private feed icons are hidden from other accounts.
        bob = client.post(
            "/api/users",
            json={"username": "bob", "password": "bob-password-123"},
            headers=headers,
        ).json()["user"]
        database.upsert_feed(
            {
                "id": "feed-icon-private",
                "title": "Bob Icon",
                "domain": "bob.example",
                "feedUrl": "https://bob.example/feed.xml",
                "siteUrl": "https://bob.example",
                "sourceTier": "imported",
                "ownerUserId": bob["id"],
                "topics": ["indie-tech"],
            }
        )
        client.post("/api/auth/logout", json={}, headers=headers)
        assert (
            client.post(
                "/api/auth/login",
                json={"username": "bob", "password": "bob-password-123"},
                headers=headers,
            ).status_code
            == 200
        )
        assert client.get(f"/api/feeds/{feed['id']}/icon").status_code == 404
        # Unauthenticated requests stay blocked.
        with TestClient(app_mod.app) as anon:
            assert anon.get(f"/api/feeds/{feed['id']}/icon").status_code == 401


def test_feed_create_persists_probed_icon_url(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = _setup_admin(client)
        monkeypatch.setattr(app_mod, "_start_sync_task", lambda app: None)

        async def probe_with_icon(url):
            return True, "", "https://icons.example/discovered.ico"

        monkeypatch.setattr(app_mod, "_probe_feed_url", probe_with_icon)
        created = client.post(
            "/api/feeds",
            json={"feedUrl": "https://icons.example/feed.xml", "title": "Icon Feed"},
            headers=headers,
        )
        assert created.status_code == 201
        feed = created.json()["feed"]
        assert feed["iconUrl"] == "https://icons.example/discovered.ico"
        assert feed["iconEndpoint"] == f"/api/feeds/{feed['id']}/icon"

        async def probe_with_unsafe_icon(url):
            return True, "", "http://127.0.0.1/private.ico"

        monkeypatch.setattr(app_mod, "_probe_feed_url", probe_with_unsafe_icon)
        created_unsafe = client.post(
            "/api/feeds",
            json={"feedUrl": "https://icons.example/feed2.xml", "title": "Unsafe Icon Feed"},
            headers=headers,
        )
        assert created_unsafe.status_code == 201
        assert created_unsafe.json()["feed"]["iconUrl"] == ""


def test_fetch_icon_ssrf_redirect_and_256kb_cap(monkeypatch):
    monkeypatch.setattr(
        images.config,
        "is_safe_public_url",
        lambda url: url.startswith(("https://allowed.example/", "http://allowed.example/")),
    )

    def handler(request):
        if request.url.path == "/redirect-private":
            return httpx.Response(302, headers={"location": "http://127.0.0.1/icon.ico"})
        if request.url.path == "/redirect-downgrade":
            return httpx.Response(302, headers={"location": "http://allowed.example/icon.ico"})
        if request.url.path == "/huge":
            return httpx.Response(
                200, headers={"content-type": "image/x-icon"}, content=b"\x00\x00\x01\x00" + b"x" * (256 * 1024)
            )
        return httpx.Response(
            200, headers={"content-type": "image/vnd.microsoft.icon"}, content=ICO_BYTES
        )

    transport = httpx.MockTransport(handler)

    data, ctype = asyncio.run(
        images.fetch_icon("https://allowed.example/icon.ico", transport=transport)
    )
    assert data == ICO_BYTES
    assert ctype == "image/x-icon"

    with pytest.raises(images.ImageProxyError) as exc:
        asyncio.run(images.fetch_icon("http://127.0.0.1/icon.ico", transport=transport))
    assert exc.value.status_code == 400
    for path in ("/redirect-private", "/redirect-downgrade"):
        with pytest.raises(images.ImageProxyError) as exc:
            asyncio.run(
                images.fetch_icon(f"https://allowed.example{path}", transport=transport)
            )
        assert exc.value.status_code == 400
    with pytest.raises(images.ImageProxyError) as exc:
        asyncio.run(
            images.fetch_icon("https://allowed.example/huge", transport=transport)
        )
    assert exc.value.status_code == 413

def test_feed_summaries_expose_icon_endpoint_for_site_fallback(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        _setup_admin(client)
        database = app_mod.app.state.db
        feed = next(
            f for f in database.get_feeds()
            if not f.get("iconUrl") and str(f.get("siteUrl") or "").startswith("https://")
        )
        expected = f"/api/feeds/{feed['id']}/icon"
        assert feed["iconEndpoint"] == expected
        detail = client.get(f"/api/feeds/{feed['id']}").json()["feed"]
        assert detail["iconUrl"] == ""
        assert detail["iconEndpoint"] == expected
        summary = app_mod._safe_blog_summary(feed)
        assert "iconUrl" not in summary
        assert summary["iconEndpoint"] == expected
        listed = client.get("/api/feeds?limit=500").json()["feeds"]
        listed_feed = next(item for item in listed if item["id"] == feed["id"])
        assert listed_feed["iconEndpoint"] == expected

        calls = []

        async def fake_fetch_icon(url, **kwargs):
            calls.append(url)
            return ICO_BYTES, "image/x-icon"

        monkeypatch.setattr(images, "fetch_icon", fake_fetch_icon)
        app_mod.app.state.icon_cache.clear()
        app_mod.app.state.icon_fail_cache.clear()
        response = client.get(expected)
        assert response.status_code == 200
        assert calls and calls[0].endswith("/favicon.ico")

        unsafe = database.upsert_feed(
            {
                "id": "feed-site-only-unsafe",
                "title": "Local Site",
                "domain": "127.0.0.1",
                "feedUrl": "https://local.example/feed.xml",
                "siteUrl": "http://127.0.0.1/site",
                "topics": ["indie-tech"],
            }
        )
        unsafe_summary = app_mod._safe_blog_summary(database.get_feed(unsafe["id"]))
        assert "iconEndpoint" not in unsafe_summary
