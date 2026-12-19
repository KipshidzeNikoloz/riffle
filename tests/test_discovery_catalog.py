import asyncio
import json

import httpx
import pytest
from starlette.testclient import TestClient

from backend import app as app_mod, catalog, discovery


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


def test_discovery_parses_alternate_links_filters_unsafe_and_handles_errors(monkeypatch):
    def allow(url):
        return url.startswith("https://allowed.example/")

    monkeypatch.setattr(discovery.config, "is_safe_public_url", allow)

    def handler(request):
        if request.url.path == "/site":
            return httpx.Response(
                200,
                headers={"content-type": "text/html; charset=utf-8"},
                content=(
                    '<html><head>'
                    '<link rel="alt" href="/ignored.xml" type="application/rss+xml">'
                    '<link rel="alternate" type="application/rss+xml" href="/feed.xml" title="Main Feed">'
                    '<link rel="alternate" type="application/atom+xml" href="https://allowed.example/atom.xml" title="Atom 1.0">'
                    '<link rel="alternate" type="application/json" href="/wp-json/wp/v2/pages/1">'
                    '<link rel="alternate" type="application/feed+json" href="/feed.json" title="JSON Feed">'
                    '<link rel="alternate" type="application/rss+xml" href="http://127.0.0.1/secret.xml">'
                    '<link rel="alternate" type="text/css" href="/style.css">'
                    '</head></html>'
                ),
            )
        if request.url.path == "/redirect":
            return httpx.Response(302, headers={"location": "/site"})
        if request.url.path == "/bad-redirect":
            return httpx.Response(302, headers={"location": "http://127.0.0.1/internal"})
        if request.url.path == "/feed.xml":
            return httpx.Response(
                200, headers={"content-type": "application/rss+xml"}, content=b"<rss><channel/></rss>"
            )
        if request.url.path == "/empty":
            return httpx.Response(200, headers={"content-type": "text/html"}, content=b"<html></html>")
        if request.url.path == "/missing":
            return httpx.Response(404, content=b"nope")
        if request.url.path == "/huge":
            return httpx.Response(200, headers={"content-type": "text/html"}, content=b"x" * 100)
        return httpx.Response(200, headers={"content-type": "text/plain"}, content=b"")

    def run(path="/site", max_bytes=None):
        transport = httpx.MockTransport(handler)
        return asyncio.run(
            discovery.discover_feeds(
                f"https://allowed.example{path}", transport=transport, max_bytes=max_bytes
            )
        )

    site = run()
    assert [c["feedUrl"] for c in site["candidates"]] == [
        "https://allowed.example/feed.xml",
        "https://allowed.example/atom.xml",
        "https://allowed.example/feed.json",
    ]
    assert site["candidates"][0]["title"] == "Main Feed"
    assert site["candidates"][1]["title"] == ""
    assert site["candidates"][2]["type"] == "application/feed+json"

    assert run("/redirect")["candidates"][0]["feedUrl"] == "https://allowed.example/feed.xml"
    assert all("wp-json" not in c["feedUrl"] for c in site["candidates"])
    direct = run("/feed.xml")
    assert direct["candidates"][0]["feedUrl"] == "https://allowed.example/feed.xml"
    assert direct["candidates"][0]["type"] == "application/rss+xml"
    assert run("/empty")["candidates"] == []

    with pytest.raises(discovery.DiscoveryError) as exc:
        asyncio.run(discovery.discover_feeds("https://blocked.example/site", transport=httpx.MockTransport(handler)))
    assert exc.value.status_code == 400
    with pytest.raises(discovery.DiscoveryError) as exc:
        run("/bad-redirect")
    assert exc.value.status_code == 400
    with pytest.raises(discovery.DiscoveryError) as exc:
        run("/missing")
    assert exc.value.status_code == 502
    with pytest.raises(discovery.DiscoveryError) as exc:
        run("/huge", max_bytes=10)
    assert exc.value.status_code == 413


def test_discovery_caps_candidates_and_handles_xhtml_and_bad_hrefs(monkeypatch):
    links = "".join(
        f'<link rel="alternate" type="application/rss+xml" href="/feed-{i}.xml">'
        for i in range(250)
    )
    links += '<link rel="alternate" type="application/rss+xml" href="http://[bad">'
    html = f"<html><head>{links}</head><body>site</body></html>"

    dns_calls = {"count": 0}

    def allow(url):
        dns_calls["count"] += 1
        return url.startswith("https://allowed.example/")

    monkeypatch.setattr(discovery.config, "is_safe_public_url", allow)

    def handler(request):
        if request.url.path == "/xhtml":
            return httpx.Response(
                200, headers={"content-type": "application/xhtml+xml"}, content=html.encode()
            )
        return httpx.Response(200, headers={"content-type": "text/html"}, content=html.encode())

    transport = httpx.MockTransport(handler)
    result = asyncio.run(
        discovery.discover_feeds("https://allowed.example/site", transport=transport)
    )
    assert len(result["candidates"]) == discovery.MAX_DISCOVERY_CANDIDATES
    assert dns_calls["count"] <= discovery.MAX_DISCOVERY_CANDIDATES + 2

    xhtml = asyncio.run(
        discovery.discover_feeds("https://allowed.example/xhtml", transport=transport)
    )
    # application/xhtml+xml must be treated as an HTML page, not returned as a direct feed.
    assert len(xhtml["candidates"]) == discovery.MAX_DISCOVERY_CANDIDATES
    assert xhtml["candidates"][0]["feedUrl"].startswith("https://allowed.example/feed-")


def test_discover_endpoint_auth_and_candidates(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
        assert client.post("/api/feeds/discover", json={"url": "https://example.org"}, headers=headers).status_code == 401
        _setup_admin(client)

        async def fake_discover(url):
            return {"url": url, "candidates": [{"feedUrl": url + "/feed.xml", "title": "Feed", "type": "application/rss+xml"}]}

        monkeypatch.setattr(app_mod.discovery_mod, "discover_feeds", fake_discover)
        res = client.post("/api/feeds/discover", json={"url": "https://example.org"}, headers=headers)
        assert res.status_code == 200
        assert res.json()["candidates"][0]["feedUrl"] == "https://example.org/feed.xml"
        assert client.post("/api/feeds/discover", json={}, headers=headers).status_code == 400
        assert client.post("/api/feeds/discover", json={"url": "ftp://example.org"}, headers=headers).status_code == 400

        async def fail_discover(url):
            raise discovery.DiscoveryError(502, "Site returned HTTP 500")

        monkeypatch.setattr(app_mod.discovery_mod, "discover_feeds", fail_discover)
        failed = client.post("/api/feeds/discover", json={"url": "https://example.org"}, headers=headers)
        assert failed.status_code == 502
        assert "HTTP 500" in failed.json()["error"]


def test_starter_blogs_are_topic_aware_and_exclude_muted(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = _setup_admin(client)
        database = app_mod.app.state.db
        urbanism_feeds = [f for f in database.get_feeds() if "urbanism" in (f.get("topics") or [])]
        assert urbanism_feeds
        muted_id = urbanism_feeds[0]["id"]
        put = client.put(
            "/api/taste",
            json={"selectedTopics": ["urbanism"], "mutedFeedIds": [muted_id]},
            headers=headers,
        )
        assert put.status_code == 200
        starters = client.get("/api/bootstrap").json()["starterBlogs"]
        assert starters
        assert all(blog["id"] != muted_id for blog in starters)
        assert "urbanism" in (starters[0].get("topics") or [])


def test_catalog_lint_accepts_seed_and_rejects_broken_fixtures(tmp_path):
    report = catalog.validate_catalog()
    assert report["ok"] is True, report["errors"]
    assert report["feedCount"] == 114
    assert report["topicCount"] == 12
    assert catalog.main(["--check"]) == 0
    assert "114 curated independent feeds" in (app_mod.WEB_DIR.parent / "README.md").read_text()

    bad_path = tmp_path / "bad-seed.json"
    bad_path.write_text(
        json.dumps(
            {
                "topics": [{"id": "t1", "label": "Topic"}],
                "blogs": [
                    {
                        "id": "a",
                        "title": "A",
                        "domain": "a.example",
                        "feedUrl": "https://a.example/feed.xml",
                        "siteUrl": "https://a.example",
                        "topics": ["missing-topic"],
                        "blogrollIds": ["a", "ghost"],
                        "accentLight": "red",
                    },
                    {
                        "id": "a",
                        "title": "B",
                        "domain": "b.example",
                        "feedUrl": "https://a.example/feed.xml",
                        "siteUrl": "ftp://b.example",
                        "topics": [],
                    },
                ],
            }
        )
    )
    bad = catalog.validate_catalog(bad_path)
    assert bad["ok"] is False
    joined = "\n".join(bad["errors"])
    for needle in ("duplicate blog id", "duplicate feedUrl", "invalid siteUrl", "unknown topic", "blogroll references itself", "unknown blogroll target", "invalid accentLight"):
        assert needle in joined
    assert catalog.main(["--check", "--path", str(bad_path)]) == 1
