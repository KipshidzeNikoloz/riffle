import asyncio
import time

import httpx
import pytest
from starlette.testclient import TestClient

from backend import app as app_mod, backfill, db as db_mod


def _fresh_db(tmp_path):
    database = db_mod.Database(tmp_path / "riffle.db")
    database.init_and_seed(tmp_path / "missing-seed.json")
    user = database.create_user("admin", "hash", is_admin=True)
    feed = database.upsert_feed(
        {
            "id": "feed-backfill",
            "title": "Backfill Blog",
            "domain": "allowed.example",
            "feedUrl": "https://allowed.example/feed.xml",
            "siteUrl": "https://allowed.example",
            "author": "Author",
            "topics": ["indie-tech"],
            "ownerUserId": user["id"],
        }
    )
    return database, user, feed


def _article_html(title):
    paragraph = " ".join(
        [
            "Thoughtful independent writing about slow software and sustainable publishing."
        ]
        * 30
    )
    return (
        f"<html><head><title>{title}</title></head><body><article>"
        f"<h1>{title}</h1><p>{paragraph} {title}.</p></article></body></html>"
    ).encode()


def test_backfill_sitemap_robots_cap_cursor_and_progress(tmp_path, monkeypatch):
    database, _, feed = _fresh_db(tmp_path)
    monkeypatch.setattr(backfill.config, "is_safe_public_url", lambda url: url.startswith("https://allowed.example/"))
    database.upsert_article(
        {
            "id": "art-existing",
            "feedId": feed["id"],
            "externalId": "existing",
            "canonicalUrl": "https://allowed.example/existing-post",
            "title": "Existing",
            "publishedAt": "2026-01-01T00:00:00Z",
            "wordCount": 200,
        }
    )
    sitemap = b"""<?xml version="1.0" encoding="UTF-8"?>
    <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>https://allowed.example/post-1</loc><lastmod>2026-01-02</lastmod></url>
      <url><loc>https://allowed.example/private/post-2</loc><lastmod>2026-01-03T10:00:00Z</lastmod></url>
      <url><loc>https://allowed.example/post-3</loc></url>
      <url><loc>https://allowed.example/existing-post</loc></url>
      <url><loc>https://allowed.example/post-4</loc></url>
    </urlset>"""

    def handler(request):
        path = request.url.path
        if path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nDisallow: /private")
        if path == "/sitemap.xml":
            return httpx.Response(200, headers={"content-type": "application/xml"}, content=sitemap)
        if path.startswith("/post-"):
            return httpx.Response(200, headers={"content-type": "text/html"}, content=_article_html(path))
        return httpx.Response(404)

    transport = httpx.MockTransport(handler)
    run = database.create_backfill_run(feed["id"], "https://allowed.example/sitemap.xml", 4)
    result = asyncio.run(backfill.run_backfill_run(database, run["id"], transport=transport, delay_seconds=0))
    assert result["status"] == "completed"
    assert result["itemsSeen"] == 4
    assert result["itemsAdded"] == 2
    assert result["cursor"] == "https://allowed.example/existing-post"
    assert result["completedAt"]
    assert database.has_full_article(feed["id"], "https://allowed.example/post-1", min_words=150) is True
    assert database.has_full_article(feed["id"], "https://allowed.example/post-3", min_words=150) is True
    stored_posts = database.get_articles_by_feed(feed["id"], limit=20)
    post_one = next(a for a in stored_posts if a["canonicalUrl"] == "https://allowed.example/post-1")
    assert post_one["title"] == "/post-1"
    assert post_one["title"] != "https://allowed.example/post-1"
    assert database.has_stored_article(feed["id"], "https://allowed.example/private/post-2") is False
    assert database.has_stored_article(feed["id"], "https://allowed.example/post-4") is False

    # Resumable cursor skips already-evaluated leading entries.
    resumed = database.create_backfill_run(feed["id"], "https://allowed.example/sitemap.xml", 4)
    database.update_backfill_run(resumed["id"], cursor="https://allowed.example/post-3")
    result2 = asyncio.run(
        backfill.run_backfill_run(database, resumed["id"], transport=transport, delay_seconds=0)
    )
    assert result2["status"] == "completed"
    assert result2["cursor"] == "https://allowed.example/post-4"
    assert result2["itemsAdded"] == 1
    assert database.has_full_article(feed["id"], "https://allowed.example/post-4", min_words=150) is True


def test_backfill_host_policy_sitemap_index_and_failures(tmp_path, monkeypatch):
    database, _, feed = _fresh_db(tmp_path)
    assert (
        backfill.validate_sitemap_url(feed, "https://allowed.example/sitemap.xml")
        == "https://allowed.example/sitemap.xml"
    )
    assert (
        backfill.validate_sitemap_url(feed, "https://cdn.allowed.example/archive.xml")
        == "https://cdn.allowed.example/archive.xml"
    )
    for bad in (
        "https://evil.example/sitemap.xml",
        "http://127.0.0.1/sitemap.xml",
        "ftp://allowed.example/sitemap.xml",
        "not-a-url",
    ):
        with pytest.raises(backfill.BackfillError) as exc:
            backfill.validate_sitemap_url(feed, bad)
        assert exc.value.status_code == 400

    kind, entries = backfill.parse_sitemap(
        b'<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
        b"<sitemap><loc>https://allowed.example/s1.xml</loc></sitemap></sitemapindex>"
    )
    assert kind == "sitemapindex"
    assert entries == [("https://allowed.example/s1.xml", "")]
    with pytest.raises(backfill.BackfillError):
        backfill.parse_sitemap(b"<not-sitemap/>")
    with pytest.raises(backfill.BackfillError):
        backfill.parse_sitemap(b"<urlset>broken")

    # Host-policy failure is recorded on the run.
    monkeypatch.setattr(backfill.config, "is_safe_public_url", lambda url: url.startswith("https://allowed.example/"))
    run = database.create_backfill_run(feed["id"], "https://evil.example/sitemap.xml", 5)
    failed = asyncio.run(
        backfill.run_backfill_run(database, run["id"], transport=httpx.MockTransport(lambda r: httpx.Response(404)))
    )
    assert failed["status"] == "failed"
    assert "site host" in failed["error"]


def test_backfill_offsite_pages_redirects_robots_and_pacing(tmp_path, monkeypatch):
    database, _, feed = _fresh_db(tmp_path)
    monkeypatch.setattr(
        backfill.config,
        "is_safe_public_url",
        lambda url: url.startswith("https://allowed.example/") or url.startswith("https://evil.example/"),
    )

    requested = []
    sleep_calls = []

    def install(handler):
        return httpx.MockTransport(handler)

    async def fake_sleep(seconds):
        sleep_calls.append(seconds)

    # Off-site urlset locations are skipped before fetching.
    sitemap = b"""<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>https://allowed.example/post-ok</loc></url>
      <url><loc>https://evil.example/other-host</loc></url>
      <url><loc>https://allowed.example/redirect-away</loc></url>
    </urlset>"""

    def handler(request):
        requested.append(str(request.url))
        path = request.url.path
        if path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nDisallow: /private")
        if path == "/sitemap.xml":
            return httpx.Response(200, headers={"content-type": "application/xml"}, content=sitemap)
        if path == "/post-ok":
            return httpx.Response(200, headers={"content-type": "text/html"}, content=_article_html("OK"))
        if path == "/redirect-away":
            return httpx.Response(
                302, headers={"location": "https://evil.example/hop"}
            )
        return httpx.Response(404)

    real_sleep = backfill.asyncio.sleep
    monkeypatch.setattr(backfill.asyncio, "sleep", fake_sleep)
    run = database.create_backfill_run(feed["id"], "https://allowed.example/sitemap.xml", 5)
    result = asyncio.run(
        backfill.run_backfill_run(database, run["id"], transport=install(handler))
    )
    assert result["status"] == "completed"
    assert result["itemsAdded"] == 1
    assert all("evil.example" not in url for url in requested)
    assert not any("/private" in url for url in requested)
    assert 1.0 in sleep_calls
    monkeypatch.setattr(backfill.asyncio, "sleep", real_sleep)

    # robots.txt 5xx fails the run closed instead of crawling.
    def robots_500(request):
        if request.url.path == "/robots.txt":
            return httpx.Response(503)
        return httpx.Response(200, content=b"<urlset/>")

    run2 = database.create_backfill_run(feed["id"], "https://allowed.example/sitemap.xml", 5)
    failed = asyncio.run(
        backfill.run_backfill_run(database, run2["id"], transport=install(robots_500), delay_seconds=0)
    )
    assert failed["status"] == "failed"
    assert "503" in failed["error"]

    # robots.txt 404 is treated as absent and allows the run.
    def robots_404(request):
        path = request.url.path
        if path == "/robots.txt":
            return httpx.Response(404)
        if path == "/sitemap.xml":
            return httpx.Response(
                200,
                content=b'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
                b"<url><loc>https://allowed.example/post-ok</loc></url></urlset>",
            )
        if path == "/post-ok":
            return httpx.Response(200, headers={"content-type": "text/html"}, content=_article_html("OK2"))
        return httpx.Response(404)

    run3 = database.create_backfill_run(feed["id"], "https://allowed.example/sitemap.xml", 5)
    allowed_404 = asyncio.run(
        backfill.run_backfill_run(database, run3["id"], transport=install(robots_404), delay_seconds=0)
    )
    assert allowed_404["status"] == "completed"


def test_backfill_cancellation_and_active_run_guard(tmp_path, monkeypatch):
    database, _, feed = _fresh_db(tmp_path)
    monkeypatch.setattr(backfill.config, "is_safe_public_url", lambda url: url.startswith("https://allowed.example/"))
    run = database.create_backfill_run(feed["id"], "https://allowed.example/sitemap.xml", 5)
    with pytest.raises(ValueError):
        database.create_backfill_run(feed["id"], "https://allowed.example/sitemap.xml", 5)

    async def cancel_after_start():
        blocked = asyncio.Event()

        async def handler(request):
            await blocked.wait()
            return httpx.Response(200, content=b"<urlset/>")

        task = asyncio.create_task(
            backfill.run_backfill_run(
                database,
                run["id"],
                transport=httpx.MockTransport(handler),
                delay_seconds=0,
            )
        )
        await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(cancel_after_start())
    failed = database.get_backfill_run(run["id"])
    assert failed["status"] == "failed"
    assert "cancel" in failed["error"].lower()
    # Startup recovery clears any orphaned active rows.
    active = database.create_backfill_run(feed["id"], "https://allowed.example/sitemap.xml", 5)
    database.update_backfill_run(active["id"], status="running")
    assert database.recover_interrupted_backfill_runs() >= 1
    recovered = database.get_backfill_run(active["id"])
    assert recovered["status"] == "failed"
    assert "Interrupted" in recovered["error"]
    assert database.get_backfill_run(run["id"])["status"] == "failed"


def test_backfill_api_permissions_queue_and_progress(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
        assert client.post("/api/auth/setup", json={"username": "admin", "password": "test-password-123"}, headers=headers).status_code == 200
        database = app_mod.app.state.db
        curated = database.get_feeds()[0]
        imported = database.upsert_feed(
            {
                "id": "feed-bf-api",
                "title": "Owned Feed",
                "domain": "allowed.example",
                "feedUrl": "https://allowed.example/feed.xml",
                "siteUrl": "https://allowed.example",
                "ownerUserId": 1,
            }
        )

        async def fake_run(db, run_id, **kwargs):
            return db.update_backfill_run(
                run_id,
                status="completed",
                items_seen=1,
                items_added=1,
                completed_at="2026-12-19T12:00:00Z",
            )

        monkeypatch.setattr(app_mod.backfill_mod, "run_backfill_run", fake_run)

        assert client.post(f"/api/feeds/{imported['id']}/backfill", json={}, headers=headers).status_code == 202
        started = client.post(
            f"/api/feeds/{imported['id']}/backfill",
            json={"sitemapUrl": "https://allowed.example/sitemap.xml", "maxItems": 5},
            headers=headers,
        )
        # The first request already queued a run; wait for completion before starting again or allow 409.
        if started.status_code == 409:
            deadline = time.time() + 3
            while time.time() < deadline:
                runs = client.get(f"/api/feeds/{imported['id']}/backfill").json()["runs"]
                if runs and runs[0]["status"] == "completed":
                    break
                time.sleep(0.05)
            started = client.post(
                f"/api/feeds/{imported['id']}/backfill",
                json={"sitemapUrl": "https://allowed.example/sitemap.xml", "maxItems": 5},
                headers=headers,
            )
        assert started.status_code == 202
        run_id = started.json()["run"]["id"]
        deadline = time.time() + 3
        final = None
        while time.time() < deadline:
            runs = client.get(f"/api/feeds/{imported['id']}/backfill").json()["runs"]
            match = next((r for r in runs if r["id"] == run_id), None)
            if match and match["status"] == "completed":
                final = match
                break
            time.sleep(0.05)
        assert final is not None
        assert final["itemsAdded"] == 1

        assert (
            client.post(
                f"/api/feeds/{imported['id']}/backfill",
                json={"sitemapUrl": "https://evil.example/sitemap.xml"},
                headers=headers,
            ).status_code
            == 400
        )
        assert (
            client.post(
                f"/api/feeds/{imported['id']}/backfill",
                json={"sitemapUrl": "https://allowed.example/sitemap.xml", "maxItems": 51},
                headers=headers,
            ).status_code
            == 400
        )
        # Duplicate active run returns conflict.
        active = database.create_backfill_run(imported["id"], "https://allowed.example/sitemap.xml", 5)
        database.update_backfill_run(active["id"], status="queued")
        assert (
            client.post(
                f"/api/feeds/{imported['id']}/backfill",
                json={"sitemapUrl": "https://allowed.example/sitemap.xml"},
                headers=headers,
            ).status_code
            == 409
        )

        # Non-admin users cannot backfill curated shared feeds.
        assert client.post("/api/users", json={"username": "bob", "password": "bob-password-123"}, headers=headers).status_code == 201
        client.post("/api/auth/logout", json={}, headers=headers)
        assert client.post("/api/auth/login", json={"username": "bob", "password": "bob-password-123"}, headers=headers).status_code == 200
        assert (
            client.post(
                f"/api/feeds/{curated['id']}/backfill",
                json={"sitemapUrl": f"https://{curated['domain']}/sitemap.xml"},
                headers=headers,
            ).status_code
            == 403
        )


def test_backfill_refuses_removed_feed(tmp_path):
    database, _, feed = _fresh_db(tmp_path)
    run = database.create_backfill_run(feed["id"], "https://allowed.example/sitemap.xml", 5)
    database.update_feed_metadata(feed["id"], {"status": "removed"})
    result = asyncio.run(backfill.run_backfill_run(database, run["id"], delay_seconds=0))
    assert result["status"] == "failed"
    assert "removed" in result["error"].lower()
