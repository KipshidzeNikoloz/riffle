import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import socket
import threading
import time

import httpx
import pytest

from backend import config, db as db_mod, ranking, rss, worker


def test_config_default_data_dir_is_repo_relative():
    if not os.environ.get("RIFFLE_DATA_DIR"):
        assert config.DATA_DIR == Path(config.__file__).resolve().parent.parent / "data"
        assert config.DB_PATH == config.DATA_DIR / "riffle.db"


def test_ssrf_url_guard_blocks_private_and_non_http(monkeypatch):
    def public_resolver(host, *args, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))]

    monkeypatch.setattr(config, "_resolve_host", public_resolver)
    assert config.is_safe_public_url("https://solar.lowtechmagazine.com/feeds/all-en.atom.xml") is True
    assert config.is_safe_public_url("http://127.0.0.1:8768/secret") is False
    assert config.is_safe_public_url("http://localhost/admin") is False
    assert config.is_safe_public_url("http://192.168.1.1/router") is False
    assert config.is_safe_public_url("http://10.0.0.5/internal") is False
    assert config.is_safe_public_url("http://169.254.169.254/latest/meta-data/") is False
    assert config.is_safe_public_url("http://:@example.com/") is False
    assert config.is_safe_public_url("file:///etc/passwd") is False
    assert config.is_safe_public_url("javascript:alert(1)") is False
    assert config.clean_public_http_url("https://user:pass@example.org/post") is None
    assert config.clean_public_http_url("https://example.org/post\nX: y") is None
    assert config.clean_http_url("http://127.0.0.1/x") == "http://127.0.0.1/x"
    assert config.clean_public_http_url("http://127.0.0.1/x") is None


def test_ssrf_fails_closed_on_dns_failure_and_pins_public_ips(monkeypatch):
    def failing_resolver(host, *args, **kwargs):
        raise OSError("NXDOMAIN")

    monkeypatch.setattr(config, "_resolve_host", failing_resolver)
    assert config.is_safe_public_url("https://unresolvable.example/feed.xml") is False

    monkeypatch.setattr(config, "_resolve_host", lambda host, *args, **kwargs: [])
    assert config.is_safe_public_url("https://unresolvable.example/feed.xml") is False

    def private_resolver(host, *args, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 0))]

    monkeypatch.setattr(config, "_resolve_host", private_resolver)
    assert config.is_safe_public_url("https://internal.example/feed.xml") is False
    with pytest.raises(ValueError):
        config.resolve_public_host("internal.example")

    def public_resolver(host, *args, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))]

    monkeypatch.setattr(config, "_resolve_host", public_resolver)
    assert config.resolve_public_host("feeds.example") == ["93.184.216.34"]
    assert config.is_safe_public_url("https://feeds.example/feed.xml") is True

    class _SentinelBackend:
        async def connect_tcp(self, *args, **kwargs):
            raise AssertionError("underlying backend must not be contacted")

        async def connect_unix_socket(self, *args, **kwargs):
            raise AssertionError("unix sockets must not be used")

        async def sleep(self, seconds):
            return None

    monkeypatch.setattr(config, "_resolve_host", private_resolver)
    backend = config.SSRFAsyncNetworkBackend(backend=_SentinelBackend())
    with pytest.raises(config.httpcore.ConnectError):
        asyncio.run(backend.connect_tcp("internal.example", 443))


def test_parse_rss_atom_json_and_block_xxe():
    rss_xml = b"""<?xml version="1.0"?>
    <rss version="2.0"><channel><title>Test</title>
      <item>
        <title>First Post</title>
        <link>https://example.com/post-1</link>
        <guid>g1</guid>
        <description>&lt;p&gt;Hello world&lt;/p&gt;</description>
      </item>
    </channel></rss>"""
    items = rss.parse_feed_bytes(rss_xml, "https://example.com/feed.xml")
    assert len(items) == 1
    assert items[0]["title"] == "First Post"
    assert items[0]["url"] == "https://example.com/post-1"

    atom_xml = b"""<?xml version="1.0"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <id>a1</id>
        <title>Atom Entry</title>
        <link rel="alternate" href="https://example.com/atom-1" />
        <content type="html">&lt;p&gt;Atom body&lt;/p&gt;</content>
      </entry>
    </feed>"""
    atom_items = rss.parse_feed_bytes(atom_xml, "https://example.com/atom.xml")
    assert len(atom_items) == 1
    assert atom_items[0]["title"] == "Atom Entry"

    json_feed = b'{"version":"https://jsonfeed.org/version/1.1","items":[{"id":"j1","url":"https://example.com/j1","title":"JSON Entry","content_html":"<p>Hi</p>"}]}'
    json_items = rss.parse_feed_bytes(json_feed, "https://example.com/feed.json")
    assert len(json_items) == 1
    assert json_items[0]["title"] == "JSON Entry"

    xxe = b"""<?xml version="1.0"?>
    <!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
    <rss version="2.0"><channel><item><title>&xxe;</title><link>https://example.com/x</link></item></channel></rss>"""
    xxe_items = rss.parse_feed_bytes(xxe, "https://example.com/xxe.xml")
    assert not xxe_items or "root:" not in xxe_items[0]["title"]


def test_rss_atom_json_parser_handles_hostile_payloads():
    # JSON Feed: non-dict authors/author entries and non-string date values.
    json_feed = b"""{
      "authors": ["not-a-dict"],
      "items": [
        {"id": "j1", "url": "https://example.org/j1", "title": "JSON One",
         "authors": [null], "date_published": 12345,
         "content_html": "<p>Hello</p>",
         "attachments": [{"mime_type": "image/png", "url": "javascript:alert(1)"}]},
        {"id": "j2", "url": "http://[bad", "title": "Bad URL",
         "author": {"name": "Ada"}, "date_modified": ["bad"]}
      ]
    }"""
    items = rss.parse_feed_bytes(json_feed, "https://example.org/feed.json")
    assert len(items) == 2
    assert items[0]["author"] == ""
    assert items[0]["published_at"] == ""
    assert items[0]["image_url"] == ""
    assert items[1]["url"] == ""

    # XML comments in RSS items/root, extreme dates, and unsafe URL schemes.
    rss_xml = b"""<?xml version="1.0"?>
    <rss version="2.0"><channel><!-- top --><title>T</title>
      <item><!-- item comment -->
        <title>Post</title>
        <link>javascript:alert(1)</link>
        <guid>g1</guid>
        <pubDate>Thu, 01 Jan 99999 00:00:00 +0000</pubDate>
        <description>&lt;p&gt;Body&lt;/p&gt;</description>
        <enclosure url="data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;" type="image/png" />
      </item>
      <item>
        <title>IPv6</title>
        <link>http://[bad</link>
        <guid>g2</guid>
      </item>
    </channel></rss>"""
    items = rss.parse_feed_bytes(rss_xml, "https://example.org/feed.xml")
    assert len(items) == 2
    assert items[0]["url"] == ""
    assert items[0]["published_at"] == ""
    assert items[0]["image_url"] == ""
    assert items[1]["url"] == ""

    # RSS 1.0 RDF description is retained; namespaced elements are found by local name.
    rdf_xml = b"""<?xml version="1.0"?>
    <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
             xmlns="http://purl.org/rss/1.0/">
      <channel rdf:about="https://example.org/"><title>RDF Feed</title></channel>
      <item rdf:about="https://example.org/rdf-post">
        <title>RDF Post</title>
        <link>https://example.org/rdf-post</link>
        <description>RSS 1.0 description text</description>
      </item>
    </rdf:RDF>"""
    items = rss.parse_feed_bytes(rdf_xml, "https://example.org/rdf.xml")
    assert items[0]["title"] == "RDF Post"
    assert items[0]["url"] == "https://example.org/rdf-post"
    assert items[0]["summary_html"] == "RSS 1.0 description text"

    # Atom base64 content is decoded; Atom type=text is escaped rather than emitted as HTML.
    encoded = base64.b64encode(b"<p>Decoded Atom body</p>").decode()
    atom_xml = f"""<?xml version="1.0"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <id>a1</id><title>Atom One</title>
        <link rel="alternate" href="https://example.org/a1" />
        <content type="html" mode="base64">{encoded}</content>
      </entry>
      <entry>
        <id>a2</id><title>Atom Two</title>
        <link rel="alternate" href="https://example.org/a2" />
        <content type="text">&lt;script&gt;alert(1)&lt;/script&gt;</content>
      </entry>
    </feed>""".encode()
    items = rss.parse_feed_bytes(atom_xml, "https://example.org/atom.xml")
    assert items[0]["content_html"] == "<p>Decoded Atom body</p>"
    assert "<script>" not in items[1]["content_html"]
    assert "&lt;script&gt;" in items[1]["content_html"]


def test_fetch_feed_blocks_https_downgrade_and_strips_cond_headers_cross_host(monkeypatch):
    monkeypatch.setattr(rss, "is_safe_public_url", lambda url: url.startswith(("https://a.example", "https://b.example")))
    feed = {
        "feedUrl": "https://a.example/feed.xml",
        "etag": '"etag-1"',
        "lastModified": "Mon, 01 Jan 2024 00:00:00 GMT",
    }
    seen_headers = []
    feed_xml = b'<?xml version="1.0"?><rss version="2.0"><channel><title>T</title></channel></rss>'

    def handler(request):
        seen_headers.append((str(request.url), dict(request.headers)))
        if request.url.host == "a.example":
            return httpx.Response(302, headers={"location": "https://b.example/feed.xml"})
        return httpx.Response(200, headers={"content-type": "application/xml"}, content=feed_xml)

    async def run_fetch(transport):
        async with httpx.AsyncClient(transport=transport, follow_redirects=False) as client:
            return await rss.fetch_feed(client, feed)

    result = asyncio.run(run_fetch(httpx.MockTransport(handler)))
    assert result["status"] == "ok"
    assert seen_headers[1][0].startswith("https://b.example/")
    assert "if-none-match" not in {k.lower() for k in seen_headers[1][1]}
    assert "if-modified-since" not in {k.lower() for k in seen_headers[1][1]}

    def downgrade_handler(request):
        return httpx.Response(302, headers={"location": "http://a.example/feed.xml"})

    result = asyncio.run(run_fetch(httpx.MockTransport(downgrade_handler)))
    assert result["status"] == "blocked"
    assert "downgrade" in result["error"].lower()


def test_db_wal_seed_and_opml_roundtrip(tmp_path):
    database = db_mod.Database(tmp_path / "riffle.db")
    database.init_and_seed()
    feeds = database.get_feeds()
    assert len(feeds) >= 28
    # Zero retired fake prototype feeds remain
    assert all(f["id"] not in db_mod.RETIRED_FEED_IDS for f in feeds)

    due = database.get_feeds_due_for_sync(limit=10, priority_topics=["indie-tech"])
    assert len(due) == 10

    opml_xml = ranking.export_opml(feeds[:3], [], [])
    parsed = ranking.parse_opml(opml_xml)
    assert len(parsed) == 3
    assert parsed[0]["feedUrl"].startswith("http")


def test_export_opml_dedupes_and_hides_muted_curated_imports():
    blogs = [
        {"id": "muted-blog", "title": "Muted", "feedUrl": "https://example.org/muted.xml"},
        {"id": "blog-a", "title": "Blog A", "feedUrl": "https://example.org/a.xml"},
    ]
    imported = [
        {"title": "Muted Imported", "feedUrl": "https://example.org/muted.xml"},
        {"title": "Blog A Dup", "feedUrl": "https://example.org/a.xml"},
        {"title": "New", "feedUrl": "https://example.org/new.xml"},
        {"title": "New Dup", "feedUrl": "https://example.org/new.xml"},
    ]
    xml_out = ranking.export_opml(blogs, imported, ["muted-blog"])
    parsed = ranking.parse_opml(xml_out)
    assert [item["feedUrl"] for item in parsed] == [
        "https://example.org/a.xml",
        "https://example.org/new.xml",
    ]


def test_opml_rejects_doctype_entity_and_over_500_outlines():
    for bad in (
        '<?xml version="1.0"?><!DOCTYPE opml [<!ENTITY x "boom">]><opml version="2.0"><body><outline xmlUrl="https://example.org/rss.xml" /></body></opml>',
        '<?xml version="1.0"?><!ENTITY x "boom"><opml version="2.0"><body><outline xmlUrl="https://example.org/rss.xml" /></body></opml>',
    ):
        with pytest.raises(ValueError):
            ranking.parse_opml(bad)

    def build(outline_count):
        outlines = "".join(
            f'<outline text="T{i}" xmlUrl="https://example.org/feed-{i}.xml" />'
            for i in range(outline_count)
        )
        return f'<?xml version="1.0"?><opml version="2.0"><body>{outlines}</body></opml>'

    assert len(ranking.parse_opml(build(500))) == 500
    with pytest.raises(ValueError):
        ranking.parse_opml(build(501))

    duplicate = (
        '<?xml version="1.0"?><opml version="2.0"><body>'
        '<outline type="rss" xmlUrl="https://example.org/feed.xml" title="A" />'
        '<outline type="rss" xmlUrl="HTTPS://Example.org/feed.xml/" title="B" />'
        "</body></opml>"
    )
    parsed_dupes = ranking.parse_opml(duplicate)
    assert len(parsed_dupes) == 1
    assert parsed_dupes[0]["feedUrl"] == "https://example.org/feed.xml"


def test_ranking_mute_aliases_and_seen_fifo(monkeypatch):
    state = ranking.default_taste()
    state = ranking.apply_event(state, "follow-blog", None, {"id": "f1", "topics": []})
    state = ranking.apply_event(state, "mute", None, {"id": "f1", "topics": []})
    assert "f1" in state["mutedFeedIds"]
    assert "f1" not in state["followedFeedIds"]
    state = ranking.apply_event(state, "unmute-blog", None, {"id": "f1", "topics": []})
    assert "f1" not in state["mutedFeedIds"]

    state = ranking.apply_event(state, "mute-blog", None, None)
    assert None not in state["mutedFeedIds"] and "" not in state["mutedFeedIds"]

    state["seenArticleIds"] = [f"a{i}" for i in range(1000)]
    state = ranking.apply_event(
        state,
        "seen",
        {"id": "a500", "feedId": "f1", "topics": []},
        {"id": "f1", "topics": []},
    )
    assert len(state["seenArticleIds"]) == 1000
    assert state["seenArticleIds"][-1] == "a500"
    assert state["seenArticleIds"].count("a500") == 1

    state = ranking.apply_event(
        state,
        "seen",
        {"id": "a-new", "feedId": "f1", "topics": []},
        {"id": "f1", "topics": []},
    )
    assert len(state["seenArticleIds"]) == 1000
    assert state["seenArticleIds"][-1] == "a-new"
    assert "a0" not in state["seenArticleIds"]


def _resolver_public(monkeypatch):
    def fake(host, *args, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))]

    monkeypatch.setattr(config, "_resolve_host", fake)


def test_fetch_feed_rejects_html_redirect_loop_and_streams_cap(monkeypatch):
    _resolver_public(monkeypatch)
    feed = {"feedUrl": "https://feeds.example/feed.xml"}

    async def fetch_with(handler):
        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport, follow_redirects=False) as client:
            return await rss.fetch_feed(client, feed)

    def html_type_handler(request):
        return httpx.Response(
            200,
            headers={"content-type": "text/html"},
            content=b"<html><body>login</body></html>",
        )

    result = asyncio.run(fetch_with(html_type_handler))
    assert result["status"] == "error"

    def html_body_handler(request):
        return httpx.Response(
            200,
            headers={"content-type": "application/xml"},
            content=b"<!DOCTYPE html><html><body>login</body></html>",
        )

    result = asyncio.run(fetch_with(html_body_handler))
    assert result["status"] == "error"

    def make_html_handler(payload):
        def handler(request):
            return httpx.Response(
                200,
                headers={"content-type": "application/xml"},
                content=payload,
            )

        return handler

    for html_payload in (
        b"  \t<!DOCTYPE   html><html>x</html>",
        b"<?xml version='1.0'?><!DOCTYPE html><html>x</html>",
        b"\xef\xbb\xbf  <!-- login -->\n<!doctype html><html>x</html>",
        b"  <!-- comment --> <html><body>x</body></html>",
    ):
        result = asyncio.run(fetch_with(make_html_handler(html_payload)))
        assert result["status"] == "error"
        assert "HTML" in result["error"]

    redirect_calls = {"count": 0}

    def redirect_loop_handler(request):
        redirect_calls["count"] += 1
        return httpx.Response(302, headers={"location": "/loop"}, content=b"")

    result = asyncio.run(fetch_with(redirect_loop_handler))
    assert result["status"] == "error"
    assert redirect_calls["count"] == rss.MAX_REDIRECTS + 1

    def missing_location_handler(request):
        return httpx.Response(302, content=b"")

    result = asyncio.run(fetch_with(missing_location_handler))
    assert result["status"] == "error"

    def server_error_handler(request):
        return httpx.Response(500, content=b"oops")

    result = asyncio.run(fetch_with(server_error_handler))
    assert result["status"] == "error"

    class OversizeStream(httpx.AsyncByteStream):
        def __init__(self):
            self.chunks_read = 0

        async def __aiter__(self):
            for _ in range(50):
                self.chunks_read += 1
                yield b"a" * (1024 * 1024)

        async def aclose(self):
            return None

    stream = OversizeStream()

    def oversize_handler(request):
        return httpx.Response(
            200,
            headers={"content-type": "application/xml"},
            stream=stream,
        )

    result = asyncio.run(fetch_with(oversize_handler))
    assert result["status"] == "error"
    assert "size" in result["error"].lower()
    assert stream.chunks_read <= 8

    def empty_feed_handler(request):
        return httpx.Response(
            200,
            headers={"content-type": "application/xml"},
            content=b'<?xml version="1.0"?><rss version="2.0"><channel><title>Empty</title></channel></rss>',
        )

    result = asyncio.run(fetch_with(empty_feed_handler))
    assert result["status"] == "ok"
    assert result["entries"] == []


def _fresh_db(tmp_path):
    database = db_mod.Database(tmp_path / "riffle.db")
    database.init_and_seed(tmp_path / "missing-seed.json")
    return database


def _add_feed(database, feed_id="feed-test"):
    database.upsert_feed(
        {
            "id": feed_id,
            "title": "Test Feed",
            "domain": "example.org",
            "feedUrl": f"https://example.org/{feed_id}.xml",
            "siteUrl": "https://example.org",
            "topics": ["indie-tech"],
            "postsPerWeekAvg": 1.0,
            "status": "active",
        }
    )
    return feed_id


def test_worker_sync_stores_and_re_extracts_short_rows_but_skips_full_rows(tmp_path):
    database = _fresh_db(tmp_path)
    feed_id = _add_feed(database, "feed-big")

    body = " ".join(["Substantial article body words written for this test."] * 20)
    entries = [
        {
            "external_id": f"e{i}",
            "url": f"https://example.org/post-{i}",
            "title": f"Post {i}",
            "published_at": "2026-12-01T00:00:00Z",
            "content_html": f"<p>{body} Item {i}.</p>",
        }
        for i in range(12)
    ]

    async def fetcher(client, feed):
        return {"status": "ok", "entries": entries}

    result = asyncio.run(worker.sync_once(database, limit=1, feed_fetcher=fetcher))
    assert result["articlesUpserted"] == 12
    stored = database.get_articles_by_feed(feed_id, 100)
    assert len(stored) == 12
    assert database.has_full_article(feed_id, "https://example.org/post-0", min_words=150) is True
    assert database.has_stored_article(feed_id, "https://example.org/post-0") is True

    # Pre-store a short (<150 word) article; a later sync must not re-extract/re-count it.
    database.upsert_article(
        {
            "id": "art-short",
            "feedId": feed_id,
            "externalId": "short-1",
            "canonicalUrl": "https://example.org/short-existing",
            "title": "Short Original",
            "publishedAt": "2026-12-01T00:00:00Z",
            "wordCount": 50,
            "estimatedReadMinutes": 1,
        }
    )
    before_count = database.count_articles()

    async def short_fetcher(client, feed):
        return {
            "status": "ok",
            "entries": [
                {
                    "external_id": "short-1",
                    "url": "https://example.org/short-existing",
                    "title": "Short Changed Title",
                    "published_at": "2026-12-02T00:00:00Z",
                    "content_html": f"<p>{body}</p>",
                }
            ],
        }

    database.update_feed_sync_state(feed_id, {"nextFetchAt": "2000-01-01T00:00:00Z"})
    result = asyncio.run(worker.sync_once(database, limit=1, feed_fetcher=short_fetcher))
    assert result["articlesUpserted"] == 1
    assert database.count_articles() == before_count
    updated = database.get_article("art-short")
    assert updated["title"] == "Short Changed Title"
    assert updated["wordCount"] >= 150

    # Once full, the same stored article is skipped on the next sync.
    database.update_feed_sync_state(feed_id, {"nextFetchAt": "2000-01-01T00:00:00Z"})
    again = asyncio.run(worker.sync_once(database, limit=1, feed_fetcher=short_fetcher))
    assert again["articlesUpserted"] == 0
    assert database.get_article("art-short")["title"] == "Short Changed Title"


def test_failed_feed_recovers_after_five_failures(tmp_path):
    database = _fresh_db(tmp_path)
    feed_id = _add_feed(database, "feed-flaky")

    async def failing_fetcher(client, feed):
        return {"status": "error", "error": "boom", "entries": []}

    for _ in range(5):
        database.update_feed_sync_state(feed_id, {"nextFetchAt": "2000-01-01T00:00:00Z"})
        asyncio.run(worker.sync_once(database, limit=1, feed_fetcher=failing_fetcher))

    feed = database.get_feed(feed_id)
    assert feed["consecutiveFailures"] == 5
    assert feed["status"] in ("degraded", "dead")
    assert feed["lastError"] == "boom"

    database.update_feed_sync_state(feed_id, {"nextFetchAt": "2000-01-01T00:00:00Z"})
    assert any(f["id"] == feed_id for f in database.get_feeds_due_for_sync(limit=10))

    async def healthy_fetcher(client, feed):
        return {"status": "ok", "entries": []}

    asyncio.run(worker.sync_once(database, limit=1, feed_fetcher=healthy_fetcher))
    feed = database.get_feed(feed_id)
    assert feed["status"] == "active"
    assert feed["consecutiveFailures"] == 0
    assert feed["lastError"] == ""


def test_fetch_feed_rejects_invalid_payloads_but_accepts_valid_empty_feeds(monkeypatch):
    _resolver_public(monkeypatch)
    feed = {"feedUrl": "https://feeds.example/feed.xml"}

    async def fetch_payload(content, content_type="application/xml"):
        def handler(request):
            return httpx.Response(200, headers={"content-type": content_type}, content=content)

        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport, follow_redirects=False) as client:
            return await rss.fetch_feed(client, feed)

    for bad_payload in (b"", b"not xml at all", b"<data/>", b'{"version":"https://jsonfeed.org/version/1.1"}'):
        result = asyncio.run(fetch_payload(bad_payload))
        assert result["status"] == "error", bad_payload
        assert result["entries"] == []

    empty_rss = b'<?xml version="1.0"?><rss version="2.0"><channel><title>Empty</title></channel></rss>'
    result = asyncio.run(fetch_payload(empty_rss))
    assert result["status"] == "ok"
    assert result["entries"] == []

    empty_json = b'{"version":"https://jsonfeed.org/version/1.1","items":[]}'
    result = asyncio.run(fetch_payload(empty_json, "application/feed+json"))
    assert result["status"] == "ok"
    assert result["entries"] == []


def test_worker_selects_unseen_entries_beyond_first_fifty(tmp_path):
    database = _fresh_db(tmp_path)
    feed_id = _add_feed(database, "feed-capped")

    # First 50 feed entries are already stored as full articles.
    for i in range(50):
        database.upsert_article(
            {
                "id": f"art-pre-{i}",
                "feedId": feed_id,
                "externalId": f"pre-{i}",
                "canonicalUrl": f"https://example.org/pre-{i}",
                "title": f"Stored {i}",
                "publishedAt": "2026-12-01T00:00:00Z",
                "wordCount": 200,
                "estimatedReadMinutes": 2,
            }
        )

    body = " ".join(["Unseen article body words written for this archive test."] * 20)
    entries = [
        {
            "external_id": f"pre-{i}",
            "url": f"https://example.org/pre-{i}",
            "title": f"Stored {i}",
            "published_at": "2026-12-01T00:00:00Z",
            "content_html": f"<p>{body}</p>",
        }
        for i in range(50)
    ] + [
        {
            "external_id": f"new-{i}",
            "url": f"https://example.org/new-{i}",
            "title": f"New {i}",
            "published_at": "2026-12-02T00:00:00Z",
            "content_html": f"<p>{body} New {i}.</p>",
        }
        for i in range(5)
    ]

    async def fetcher(client, feed):
        return {"status": "ok", "entries": entries}

    result = asyncio.run(worker.sync_once(database, limit=1, feed_fetcher=fetcher))
    assert result["articlesUpserted"] == 5
    for i in range(5):
        assert database.has_stored_article(feed_id, f"https://example.org/new-{i}") is True


def test_mutate_taste_serializes_concurrent_read_modify_write(tmp_path):
    database = db_mod.Database(tmp_path / "riffle.db")
    database.init_and_seed(tmp_path / "missing-seed.json")
    user = database.create_user("concurrent", "hash", is_admin=False)

    def apply_delta(index):
        def updater(conn, stored):
            time.sleep(0.003)
            keys = stored.get("concurrentKeys")
            if not isinstance(keys, list):
                keys = []
            return {**stored, "concurrentKeys": [*keys, index]}

        return updater

    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(lambda i: database.mutate_taste(user["id"], apply_delta(i)), range(20)))

    final = database.get_taste(user["id"])
    assert sorted(final["concurrentKeys"]) == list(range(20))


def test_worker_bounds_extraction_and_records_sync_failures(tmp_path, monkeypatch):
    database = _fresh_db(tmp_path)
    feed_id = _add_feed(database, "feed-sem")
    body = " ".join(["Substantial article body words written for this test."] * 20)
    entries = [
        {
            "external_id": f"ext-{i}",
            "url": f"https://example.org/ext-{i}",
            "title": f"Entry {i}",
            "published_at": "2026-12-01T00:00:00Z",
            "content_html": f"<p>{body} Entry {i}.</p>",
        }
        for i in range(12)
    ]

    active = {"count": 0, "max": 0}
    lock = threading.Lock()
    real_extract = worker.extract_article_from_html

    def slow_extract(*args, **kwargs):
        with lock:
            active["count"] += 1
            active["max"] = max(active["max"], active["count"])
        time.sleep(0.02)
        try:
            return real_extract(*args, **kwargs)
        finally:
            with lock:
                active["count"] -= 1

    monkeypatch.setattr(worker, "extract_article_from_html", slow_extract)

    async def fetcher(client, feed):
        return {"status": "ok", "entries": entries}

    result = asyncio.run(worker.sync_once(database, limit=1, feed_fetcher=fetcher))
    assert result["articlesUpserted"] == 12
    assert active["max"] <= 4

    def fail_record(**kwargs):
        raise RuntimeError("recording unavailable")

    monkeypatch.setattr(database, "record_sync_run", fail_record)

    async def empty_fetcher(client, feed):
        return {"status": "ok", "entries": []}

    second = asyncio.run(worker.sync_once(database, limit=1, feed_fetcher=empty_fetcher))
    assert second["status"] == "idle"


def test_worker_safe_http_url_rejects_userinfo_and_controls():
    assert worker._safe_http_url("https://example.org/post") == "https://example.org/post"
    assert worker._safe_http_url("https://user:pass@example.org/post") is None
    assert worker._safe_http_url("https://example.org/post\nX: y") is None
    assert worker._safe_http_url("https://exa%mple.org/post") is None
    assert worker._safe_http_url("http://[bad") is None


def test_worker_fallback_html_fetch_enforces_redirect_ssrf_and_byte_cap(monkeypatch):
    monkeypatch.setattr(
        worker.config,
        "is_safe_public_url",
        lambda url: url.startswith("https://allowed.example/"),
    )
    monkeypatch.setattr(worker, "MAX_ARTICLE_BYTES", 64)

    def handler(request):
        if request.url.path == "/start":
            return httpx.Response(302, headers={"location": "https://private.example/secret"})
        if request.url.path == "/downgrade":
            return httpx.Response(302, headers={"location": "http://allowed.example/final"})
        if request.url.path == "/ok":
            return httpx.Response(302, headers={"location": "/final"})
        if request.url.path == "/final":
            return httpx.Response(
                200, headers={"content-type": "text/html"}, content=b"<p>hello</p>"
            )
        if request.url.path == "/huge":
            return httpx.Response(
                200,
                headers={"content-type": "text/html"},
                content=b"<p>" + b"x" * 100 + b"</p>",
            )
        return httpx.Response(404)

    class NoStreamClient:
        def __init__(self, inner):
            self.inner = inner

        async def get(self, url):
            return await self.inner.get(url)

    async def run():
        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(
            transport=transport, follow_redirects=False
        ) as inner:
            client = NoStreamClient(inner)
            blocked = await worker._fetch_article_html(
                client, "https://allowed.example/start"
            )
            downgrade = await worker._fetch_article_html(
                client, "https://allowed.example/downgrade"
            )
            ok = await worker._fetch_article_html(client, "https://allowed.example/ok")
            huge = await worker._fetch_article_html(client, "https://allowed.example/huge")
        return blocked, downgrade, ok, huge

    blocked, downgrade, ok, huge = asyncio.run(run())
    assert blocked == ""
    assert downgrade == ""
    assert ok == "<p>hello</p>"
    assert huge == ""


def test_worker_feed_roundtrip_preserves_author_and_bio(tmp_path):
    database = _fresh_db(tmp_path)
    feed = database.upsert_feed(
        {
            "id": "f1",
            "title": "Feed",
            "domain": "f1.example",
            "feedUrl": "https://f1.example/feed.xml",
            "siteUrl": "https://f1.example",
            "author": "Ada Writer",
            "bio": "Essays",
        }
    )
    parsed = database.get_feed(feed["id"])
    assert parsed["author"] == "Ada Writer"
    assert parsed["bio"] == "Essays"


def test_article_upsert_prevents_cross_feed_overwrite_and_duplicate_rows(tmp_path):
    database = db_mod.Database(tmp_path / "riffle.db")
    database.init_and_seed(tmp_path / "missing-seed.json")
    feed1 = database.upsert_feed(
        {
            "id": "feed-upsert-1",
            "title": "First",
            "domain": "one.example",
            "feedUrl": "https://one.example/feed.xml",
            "siteUrl": "https://one.example",
            "topics": ["indie-tech"],
        }
    )
    feed2 = database.upsert_feed(
        {
            "id": "feed-upsert-2",
            "title": "Second",
            "domain": "two.example",
            "feedUrl": "https://two.example/feed.xml",
            "siteUrl": "https://two.example",
            "topics": ["indie-tech"],
        }
    )
    first = database.upsert_article(
        {
            "id": "art-shared-id",
            "feedId": feed1["id"],
            "externalId": "one",
            "canonicalUrl": "https://one.example/post",
            "title": "Original One",
            "readerHtml": "<p>original one body</p>",
        }
    )
    assert first["id"] == "art-shared-id"
    second = database.upsert_article(
        {
            "id": "art-shared-id",
            "feedId": feed2["id"],
            "externalId": "two",
            "canonicalUrl": "https://two.example/post",
            "title": "Intruder Two",
            "readerHtml": "<p>two body</p>",
        }
    )
    assert second["id"] != "art-shared-id"
    assert database.get_article("art-shared-id")["title"] == "Original One"
    assert database.get_article("art-shared-id")["feedId"] == feed1["id"]
    assert database.get_article(second["id"])["title"] == "Intruder Two"
    assert database.get_article(second["id"])["feedId"] == feed2["id"]

    # Different caller-supplied IDs for the same feed URL update the existing row.
    row_a = database.upsert_article(
        {
            "id": "candidate-a",
            "feedId": feed2["id"],
            "externalId": "same",
            "canonicalUrl": "https://two.example/stable",
            "title": "Title A",
        }
    )
    row_b = database.upsert_article(
        {
            "id": "candidate-b",
            "feedId": feed2["id"],
            "externalId": "same",
            "canonicalUrl": "https://two.example/stable",
            "title": "Title B",
        }
    )
    assert row_a["id"] == row_b["id"] == "candidate-a"
    assert database.get_article("candidate-b") is None
    assert database.get_article("candidate-a")["title"] == "Title B"


def test_ssrf_transport_uses_pinned_backend_and_requirements_are_pinned():
    transport = config.create_ssrf_safe_transport()
    assert isinstance(transport._pool._network_backend, config.SSRFAsyncNetworkBackend)
    req_path = Path(__file__).resolve().parent.parent / "requirements.txt"
    lines = [
        line.strip()
        for line in req_path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    assert lines
    assert all("==" in line for line in lines), lines
    dev_path = Path(__file__).resolve().parent.parent / "requirements-dev.txt"
    dev_lines = [
        line.strip()
        for line in dev_path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.strip().startswith(("#", "-r"))
    ]
    assert dev_lines and all("==" in line for line in dev_lines), dev_lines


def test_sync_runs_retention_bounds_history(tmp_path, monkeypatch):
    database = _fresh_db(tmp_path)
    monkeypatch.setenv("RIFFLE_SYNC_RUN_RETENTION", "3")
    for i in range(6):
        database.record_sync_run(
            status="completed",
            started_at=f"2026-12-1{i}T00:00:00Z",
            completed_at=f"2026-12-1{i}T00:01:00Z",
            feeds_total=1,
            feeds_succeeded=1,
        )
    with database._connect() as conn:
        ids = [int(r["id"]) for r in conn.execute("SELECT id FROM sync_runs ORDER BY id DESC")]
    assert ids == [6, 5, 4]
    assert database.get_last_sync()["id"] == 6
    monkeypatch.setenv("RIFFLE_SYNC_RUN_RETENTION", "not-a-number")
    newer = database.record_sync_run(status="completed")
    with database._connect() as conn:
        count = int(conn.execute("SELECT COUNT(*) FROM sync_runs").fetchone()[0])
    assert count == 4
    assert newer["id"] == 7


def test_article_retention_disabled_default_and_preserves_references(tmp_path, monkeypatch):
    database = _fresh_db(tmp_path)
    feed_id = _add_feed(database, "feed-retention")
    user = database.create_user("retention", "hash", is_admin=False)
    monkeypatch.delenv("RIFFLE_ARTICLE_RETENTION_DAYS", raising=False)

    def add_article(aid, ingested_at):
        database.upsert_article(
            {
                "id": aid,
                "feedId": feed_id,
                "externalId": aid,
                "canonicalUrl": f"https://example.org/{aid}",
                "title": aid,
                "publishedAt": ingested_at,
                "ingestedAt": ingested_at,
                "wordCount": 200,
                "estimatedReadMinutes": 2,
                "isEvergreen": True,
                "topics": ["indie-tech"],
                "readerHtml": "<p>Body text.</p>",
            }
        )

    from datetime import datetime, timezone

    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    for aid in (
        "art-ret-plain",
        "art-ret-saved",
        "art-ret-hl",
        "art-ret-history",
        "art-ret-liked",
    ):
        add_article(aid, "2020-01-01T00:00:00Z")
    add_article("art-ret-fresh", now_iso)
    with database._connect() as conn:
        database._save_article_in_conn(conn, user["id"], "art-ret-saved", now_iso)
        database._record_history_in_conn(
            conn, user["id"], "art-ret-history", feed_id, "2020-01-01T00:00:00Z"
        )

    def like(conn, stored):
        return {**stored, "likedIds": ["art-ret-liked"]}

    database.mutate_taste(user["id"], like)
    database.create_highlight(user["id"], "art-ret-hl", "Quoted passage")

    assert database.prune_old_articles() == 0
    assert database.get_article("art-ret-plain") is not None

    monkeypatch.setenv("RIFFLE_ARTICLE_RETENTION_DAYS", "30")
    assert database.prune_old_articles() == 1
    assert database.get_article("art-ret-plain") is None
    for kept in (
        "art-ret-saved",
        "art-ret-hl",
        "art-ret-history",
        "art-ret-liked",
        "art-ret-fresh",
    ):
        assert database.get_article(kept) is not None, kept


def test_sqlite_wal_enabled_and_concurrent_api_db_work_does_not_lock(tmp_path):
    database = _fresh_db(tmp_path)
    feed_id = _add_feed(database, "feed-concurrent")
    user = database.create_user("concurrent-user", "hash", is_admin=False)
    with database._connect() as conn:
        assert str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower() == "wal"
        assert int(conn.execute("PRAGMA busy_timeout").fetchone()[0]) == 5000
        assert int(conn.execute("PRAGMA foreign_keys").fetchone()[0]) == 1
    assert database._wal_initialized is True

    def writer(worker_id):
        for i in range(10):
            database.upsert_article(
                {
                    "id": f"art-conc-{worker_id}-{i}",
                    "feedId": feed_id,
                    "externalId": f"conc-{worker_id}-{i}",
                    "canonicalUrl": f"https://example.org/conc-{worker_id}-{i}",
                    "title": f"Concurrent {worker_id}-{i}",
                    "publishedAt": f"2026-12-{10 + i:02d}T10:00:00Z",
                    "ingestedAt": "2026-12-20T00:00:00Z",
                    "wordCount": 200,
                    "estimatedReadMinutes": 2,
                    "isEvergreen": True,
                    "topics": ["indie-tech"],
                    "hookExcerpt": "Concurrent hook.",
                    "readerHtml": "<p>Concurrent body.</p>",
                }
            )

    def taste_writer():
        def bump(conn, stored):
            return {**stored, "counter": int(stored.get("counter", 0)) + 1}

        for _ in range(10):
            database.mutate_taste(user["id"], bump)

    def reader():
        for _ in range(20):
            assert database.get_feeds()
            database.get_articles(limit=20, user_id=None)
            database.get_for_you_candidates(limit=20)
            database.get_latest_article_summaries([feed_id])
            database.search_articles("Concurrent")

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [
            *(pool.submit(writer, w) for w in range(4)),
            pool.submit(taste_writer),
            *(pool.submit(reader) for _ in range(3)),
        ]
        for future in futures:
            future.result()

    assert database.get_taste(user["id"])["counter"] == 10
    assert database.count_articles() == 40
