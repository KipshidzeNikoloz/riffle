from contextlib import contextmanager
import sqlite3

from starlette.testclient import TestClient

from backend import app as app_mod, extractor, ranking


@contextmanager
def _make_client(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")
    with TestClient(app_mod.app) as client:
        client.headers.update({"Origin": "http://testserver"})
        setup = client.post(
            "/api/auth/setup",
            json={"username": "admin", "password": "test-password-123"},
        )
        assert setup.status_code == 200
        yield client


def _seed_article(
    database,
    feed_id,
    article_id,
    *,
    published_at="2026-12-16T10:00:00Z",
    word_count=150,
    topics=None,
    title=None,
    canonical_url=None,
    hook_excerpt="",
):
    database.upsert_article(
        {
            "id": article_id,
            "feedId": feed_id,
            "externalId": article_id,
            "canonicalUrl": canonical_url or f"https://example.org/{feed_id}/{article_id}",
            "title": title or article_id,
            "author": "Author",
            "publishedAt": published_at,
            "wordCount": word_count,
            "estimatedReadMinutes": 3,
            "isEvergreen": True,
            "topics": topics if topics is not None else [],
            "hookExcerpt": hook_excerpt,
        }
    )


def test_api_bootstrap_deck_following_blog_and_opml(tmp_path, monkeypatch):
    with _make_client(tmp_path, monkeypatch) as client:
        boot = client.get("/api/bootstrap")
        assert boot.status_code == 200
        boot_data = boot.json()
        assert len(boot_data["topics"]) == 12
        assert boot_data["stats"]["feedCount"] >= 28
        assert "syncStatus" in boot_data

        # Seed two realistic extracted articles (>= 80 words) for the first real feed
        feeds = app_mod.app.state.db.get_feeds()
        first_blog_id = feeds[0]["id"]
        paragraph = " ".join(
            [
                "Thoughtful independent writing about cities, software, and slow reading."
            ]
            * 20
        )
        for i in (1, 2):
            ext = extractor.extract_article_from_html(
                f"<html><body><article><h1>Real Essay {i}</h1><p>{paragraph} Essay {i}.</p></article></body></html>",
                f"{feeds[0]['siteUrl'].rstrip('/')}/essay-{i}",
                fallback_title=f"Real Essay {i}",
            )
            assert ext.get("wordCount", 0) >= 80
            app_mod.app.state.db.upsert_article(
                {
                    "id": f"art-test-{i}",
                    "feedId": first_blog_id,
                    "externalId": f"ext-{i}",
                    "canonicalUrl": f"{feeds[0]['siteUrl'].rstrip('/')}/essay-{i}",
                    "title": f"Real Essay {i}",
                    "author": feeds[0].get("author", "Author"),
                    "publishedAt": "2026-12-16T10:00:00Z",
                    "topics": feeds[0]["topics"],
                    "isEvergreen": True,
                    **ext,
                }
            )

        # For You deck
        deck = client.get("/api/deck?mode=for-you")
        assert deck.status_code == 200
        deck_json = deck.json()
        assert "syncStatus" in deck_json
        assert deck_json["syncStatus"]["cachedDeckCount"] == deck_json["syncStatus"]["cachedArticleCount"]
        items = deck_json["items"]
        assert len(items) >= 2
        assert all("readerHtml" not in item for item in items)
        assert all(
            "slides" not in item
            for item in items
            if item.get("carouselMode") != "highlight-trailer"
        )
        first_art = items[0]
        detail = client.get(f"/api/articles/{first_art['id']}")
        assert detail.status_code == 200
        assert detail.json().get("readerHtml")

        # Following is initially empty -> returns starterBlogs
        following_empty = client.get("/api/deck?mode=following").json()
        assert following_empty["items"] == []
        assert len(following_empty["starterBlogs"]) > 0

        # Follow blog + Like + Save article
        ev1 = client.post("/api/events", json={"feedId": first_blog_id, "signal": "follow-blog"})
        assert ev1.status_code == 200
        assert first_blog_id in ev1.json()["taste"]["followedFeedIds"]

        ev2 = client.post("/api/events", json={"articleId": first_art["id"], "signal": "like"})
        assert ev2.status_code == 200
        assert first_art["id"] in ev2.json()["taste"]["likedIds"]

        ev3 = client.post("/api/events", json={"articleId": first_art["id"], "signal": "save"})
        assert ev3.status_code == 200

        # Following now has articles from that blog
        following_now = client.get("/api/deck?mode=following").json()
        assert len(following_now["items"]) >= 1
        assert all(i["feedId"] == first_blog_id for i in following_now["items"])

        # Blog stream mode returns blog posts
        blog_stream = client.get(f"/api/deck?mode=blog&blogId={first_blog_id}").json()
        assert blog_stream["blog"]["id"] == first_blog_id
        assert len(blog_stream["items"]) >= 2

        # Saved endpoint
        saved = client.get("/api/saved?filter=all").json()
        assert any(i["id"] == first_art["id"] for i in saved["items"])

        # OPML export + import (verifies imported feed enters feeds table)
        monkeypatch.setattr(app_mod.config, "is_safe_public_url", lambda url: url.startswith("https://"))
        exp = client.get("/api/opml/export")
        assert exp.status_code == 200
        assert "<opml" in exp.text

        imp = client.post(
            "/api/opml/import",
            json={
                "xml": '<?xml version="1.0"?><opml version="2.0"><body><outline text="Example" xmlUrl="https://example.org/rss.xml" /></body></opml>'
            },
        )
        assert imp.status_code == 200
        assert imp.json()["importedCount"] == 1
        assert any(f["feedUrl"] == "https://example.org/rss.xml" for f in app_mod.app.state.db.get_feeds())


def test_mute_persistence_and_put_taste_validation(tmp_path, monkeypatch):
    with _make_client(tmp_path, monkeypatch) as client:
        feeds = app_mod.app.state.db.get_feeds()
        f1, f2 = feeds[0]["id"], feeds[1]["id"]

        assert client.post("/api/events", json={"feedId": f1, "signal": "follow-blog"}).status_code == 200
        muted = client.post("/api/events", json={"feedId": f1, "signal": "mute"})
        assert muted.status_code == 200
        taste = muted.json()["taste"]
        assert f1 in taste["mutedFeedIds"]
        assert f1 not in taste["followedFeedIds"]

        boot_taste = client.get("/api/bootstrap").json()["taste"]
        assert f1 in boot_taste["mutedFeedIds"]

        unmuted = client.post("/api/events", json={"feedId": f1, "signal": "unmute"})
        assert unmuted.json()["taste"]["mutedFeedIds"] == []
        muted2 = client.post("/api/events", json={"feedId": f1, "signal": "mute-blog"})
        assert f1 in muted2.json()["taste"]["mutedFeedIds"]
        unmuted2 = client.post("/api/events", json={"feedId": f1, "signal": "unmute-blog"})
        assert f1 not in unmuted2.json()["taste"]["mutedFeedIds"]

        put = client.put(
            "/api/taste",
            json={
                "mutedFeedIds": [f1, "ghost-feed", 123],
                "followedFeedIds": [f2, "ghost-feed", f1],
                "onboardingComplete": True,
                "theme": "dark",
                "readerPrefs": {"fontFamily": "sans", "fontSize": "lg"},
                "selectedTopics": ["urbanism", "ghost-topic", 123, "urbanism"],
                "dials": {"explorationRatio": 0.31, "lengthPreference": "quick"},
            },
        )
        assert put.status_code == 200
        saved_taste = put.json()["taste"]
        assert saved_taste["mutedFeedIds"] == [f1]
        assert saved_taste["followedFeedIds"] == [f2]
        assert saved_taste["onboardingComplete"] is True
        assert saved_taste["theme"] == "dark"
        assert saved_taste["readerPrefs"] == {
            "fontFamily": "sans",
            "fontSize": "lg",
            "lineHeight": "1.72",
            "columnWidth": "66ch",
            "paperTint": "paper",
            "showCardMeta": True,
            "reduceMotion": False,
        }
        assert saved_taste["selectedTopics"] == ["urbanism"]
        assert saved_taste["dials"]["explorationRatio"] == 0.31
        assert saved_taste["dials"]["lengthPreference"] == "quick"

        for invalid_bool in ("false", "true", 1, 0, [], {}):
            invalid = client.put("/api/taste", json={"onboardingComplete": invalid_bool})
            assert invalid.status_code == 200
            assert invalid.json()["taste"]["onboardingComplete"] is True

        reloaded = client.get("/api/bootstrap").json()["taste"]
        assert reloaded["mutedFeedIds"] == [f1]
        assert reloaded["followedFeedIds"] == [f2]
        assert reloaded["theme"] == "dark"


def test_opml_reimport_existing_curated_no_sync_and_muted_export(tmp_path, monkeypatch):
    with _make_client(tmp_path, monkeypatch) as client:
        database = app_mod.app.state.db
        curated = database.get_feeds()[:3]
        outlines = "".join(
            f'<outline xmlUrl="{feed["feedUrl"]}" />'
            for feed in curated
        )
        xml = f'<?xml version="1.0"?><opml version="2.0"><body>{outlines}</body></opml>'

        res = client.post("/api/opml/import", json={"xml": xml})
        assert res.status_code == 200
        body = res.json()
        assert body["importedCount"] == 0
        assert body["feeds"] == []
        assert database.get_taste(1).get("importedFeeds", []) == []
        assert app_mod.app.state.sync_task is None

        target = curated[0]
        taste = database.get_taste(1)
        taste["mutedFeedIds"] = [target["id"]]
        taste["importedFeeds"] = [{"title": target["title"], "feedUrl": target["feedUrl"]}]
        database.mutate_taste(1, lambda _conn, _stored: taste)
        exported = client.get("/api/opml/export")
        assert exported.status_code == 200
        exported_urls = {item["feedUrl"] for item in ranking.parse_opml(exported.text)}
        assert target["feedUrl"] not in exported_urls


def test_for_you_surfaces_older_unseen_article_past_seen_window(tmp_path, monkeypatch):
    with _make_client(tmp_path, monkeypatch) as client:
        database = app_mod.app.state.db
        feeds = database.get_feeds()
        feed_a, feed_b = feeds[0], feeds[1]
        _seed_article(
            database,
            feed_a["id"],
            "art-old-unseen",
            published_at="2020-01-01T00:00:00Z",
            word_count=150,
        )
        conn = sqlite3.connect(database.db_path)
        try:
            conn.executemany(
                "INSERT INTO articles (id, feed_id, canonical_url, title, published_at, ingested_at, word_count) VALUES (?, ?, ?, ?, ?, ?, ?)",
                [
                    (
                        f"art-seen-{i}",
                        feed_b["id"],
                        f"https://example.org/seen/{i}",
                        f"Seen Article {i}",
                        "2026-01-01T00:00:00Z",
                        "2026-01-01T00:00:00Z",
                        200,
                    )
                    for i in range(410)
                ],
            )
            conn.commit()
        finally:
            conn.close()

        taste = database.get_taste(1)
        taste["seenArticleIds"] = [f"art-seen-{i}" for i in range(410)]
        database.mutate_taste(1, lambda _conn, _stored: taste)

        deck = client.get("/api/deck?mode=for-you&limit=24").json()["items"]
        assert any(item["id"] == "art-old-unseen" for item in deck)


def test_seen_signals_exclusion_fallback_and_deck_guards(tmp_path, monkeypatch):
    with _make_client(tmp_path, monkeypatch) as client:
        database = app_mod.app.state.db
        feeds = database.get_feeds()
        f1, f2 = feeds[0]["id"], feeds[1]["id"]
        _seed_article(database, f1, "art-a1")
        _seed_article(database, f1, "art-a2")
        _seed_article(database, f1, "art-a3")
        _seed_article(database, f2, "art-b1")
        _seed_article(database, f2, "art-stub", word_count=10)

        deck = client.get("/api/deck?mode=for-you&limit=24").json()["items"]
        deck_ids = {item["id"] for item in deck}
        assert {"art-a1", "art-a2", "art-a3", "art-b1"} & deck_ids
        assert "art-stub" not in deck_ids
        assert sum(1 for item in deck if item["feedId"] == f1) <= 2
        assert any(item["feedId"] == f2 for item in deck)

        total_eligible = 4
        seen_ids = []
        for signal in ("seen", "carousel-complete", "reader-open"):
            items = client.get("/api/deck?mode=for-you&limit=24").json()["items"]
            assert items
            candidate = next(i["id"] for i in items if i["id"] not in seen_ids)
            res = client.post("/api/events", json={"articleId": candidate, "signal": signal})
            assert res.status_code == 200
            assert res.json()["taste"]["seenArticleIds"][-1] == candidate
            seen_ids.append(candidate)
            if len(seen_ids) < total_eligible:
                next_ids = {
                    i["id"]
                    for i in client.get("/api/deck?mode=for-you&limit=24").json()["items"]
                }
                assert candidate not in next_ids

        # Mark the last unseen article as seen too; fallback still returns a non-empty deck.
        remaining = client.get("/api/deck?mode=for-you&limit=24").json()["items"]
        assert remaining
        last_id = remaining[0]["id"]
        client.post("/api/events", json={"articleId": last_id, "signal": "seen"})
        fallback_items = client.get("/api/deck?mode=for-you&limit=24").json()["items"]
        assert fallback_items
        assert all(i["id"] != "art-stub" for i in fallback_items)


def test_validation_csrf_unknown_save_and_status(tmp_path, monkeypatch):
    with _make_client(tmp_path, monkeypatch) as client:
        # Non-dict JSON bodies rejected cleanly
        assert client.post("/api/events", json=[1, 2]).status_code == 400
        assert client.put("/api/taste", json=["bad"]).status_code == 400
        assert client.post("/api/opml/import", json=["bad"]).status_code == 400

        # Malformed JSON syntax remains 400
        malformed = client.post(
            "/api/events",
            content="{not-json",
            headers={"Content-Type": "application/json"},
        )
        assert malformed.status_code == 400

        # Unknown save/unsave IDs are ignored (no 500) so offline queues drain
        save = client.post("/api/events", json={"articleId": "art-ghost", "signal": "save"})
        assert save.status_code == 200
        batch = client.post(
            "/api/events",
            json={"events": [{"articleId": "art-ghost", "signal": "unsave"}, {"signal": "seen"}]},
        )
        assert batch.status_code == 200
        assert client.get("/api/saved").json()["items"] == []

        # CSRF/content-type guards
        text_plain = client.post(
            "/api/events",
            content='{"signal":"seen"}',
            headers={"Content-Type": "text/plain"},
        )
        assert text_plain.status_code == 415
        jsonx = client.post(
            "/api/events",
            content='{"signal":"seen"}',
            headers={"Content-Type": "application/jsonx"},
        )
        assert jsonx.status_code == 415
        charset_ok = client.post(
            "/api/events",
            content='{"signal":"seen"}',
            headers={"Content-Type": "application/json; charset=utf-8"},
        )
        assert charset_ok.status_code == 200
        bad_origin = client.post(
            "/api/events",
            json={"signal": "seen"},
            headers={"Origin": "https://evil.example"},
        )
        assert bad_origin.status_code == 403
        cross_site = client.post(
            "/api/events",
            json={"signal": "seen"},
            headers={"Sec-Fetch-Site": "cross-site"},
        )
        assert cross_site.status_code == 403
        unknown_site = client.post(
            "/api/events",
            json={"signal": "seen"},
            headers={"Sec-Fetch-Site": "weird-value"},
        )
        assert unknown_site.status_code == 403
        empty_site = client.post(
            "/api/events",
            json={"signal": "seen"},
            headers={"Sec-Fetch-Site": ""},
        )
        assert empty_site.status_code == 403
        same_origin = client.post(
            "/api/events",
            json={"signal": "seen"},
            headers={"Origin": "http://testserver"},
        )
        assert same_origin.status_code == 200
        monkeypatch.setenv("RIFFLE_ALLOWED_ORIGINS", "https://riffle.example")
        allowed_origin = client.post(
            "/api/events",
            json={"signal": "seen"},
            headers={"Origin": "https://riffle.example"},
        )
        assert allowed_origin.status_code == 200

        # Client-supplied forwarding headers are not trusted by default.
        forwarded_headers = {
            "Origin": "https://evil.example",
            "X-Forwarded-Host": "evil.example",
            "X-Forwarded-Proto": "https",
        }
        forwarded = client.post("/api/events", json={"signal": "seen"}, headers=forwarded_headers)
        assert forwarded.status_code == 403
        monkeypatch.setenv("RIFFLE_TRUST_PROXY_HEADERS", "1")
        # Spoofed X-Forwarded-Host must never authorize a cross-origin request.
        trusted_forwarded = client.post(
            "/api/events",
            json={"signal": "seen"},
            headers=forwarded_headers,
        )
        assert trusted_forwarded.status_code == 403
        # Trusted TLS proto alone still matches the real Host header.
        trust_real_host = client.post(
            "/api/events",
            json={"signal": "seen"},
            headers={
                "Origin": "https://testserver",
                "X-Forwarded-Proto": "https",
                "Host": "testserver",
            },
        )
        assert trust_real_host.status_code == 200

        # Event batch cap and body size cap
        too_many = client.post(
            "/api/events",
            json={"events": [{"signal": "seen"} for _ in range(201)]},
        )
        assert too_many.status_code == 400
        oversized = client.post(
            "/api/events",
            content=b" " * (2 * 1024 * 1024 + 10),
            headers={"Content-Type": "application/json"},
        )
        assert oversized.status_code == 413

        # OPML DOCTYPE/ENTITY rejected at the API boundary
        opml_unsafe = client.post(
            "/api/opml/import",
            json={
                "xml": '<?xml version="1.0"?><!DOCTYPE opml [<!ENTITY x "y">]><opml version="2.0"><body><outline xmlUrl="https://example.org/rss.xml" /></body></opml>'
            },
        )
        assert opml_unsafe.status_code == 400

        # Status aliases
        status = client.get("/api/status").json()
        assert status["cachedDeckCount"] == status["cachedArticleCount"]
        boot_status = client.get("/api/bootstrap").json()["syncStatus"]
        assert boot_status["cachedDeckCount"] == boot_status["cachedArticleCount"]


def test_saved_and_blog_sql_scoping_beyond_global_limits(tmp_path, monkeypatch):
    with _make_client(tmp_path, monkeypatch) as client:
        database = app_mod.app.state.db
        feeds = database.get_feeds()
        feed_a, feed_b = feeds[0], feeds[1]
        _seed_article(
            database,
            feed_a["id"],
            "art-old-saved",
            published_at="2020-01-01T00:00:00Z",
            word_count=150,
        )
        save = client.post("/api/events", json={"articleId": "art-old-saved", "signal": "save"})
        assert save.status_code == 200

        conn = sqlite3.connect(database.db_path)
        try:
            conn.executemany(
                "INSERT INTO articles (id, feed_id, canonical_url, title, published_at, ingested_at) VALUES (?, ?, ?, ?, ?, ?)",
                [
                    (
                        f"art-new-{i}",
                        feed_b["id"],
                        f"https://example.org/new/{i}",
                        f"New Article {i}",
                        "2026-01-01T00:00:00Z",
                        "2026-01-01T00:00:00Z",
                    )
                    for i in range(510)
                ],
            )
            conn.commit()
        finally:
            conn.close()

        saved = client.get("/api/saved?filter=all").json()["items"]
        assert any(i["id"] == "art-old-saved" for i in saved)
        assert client.get("/api/saved?filter=quick").json()["items"]
        assert all(i["id"] != "art-old-saved" for i in client.get("/api/saved?filter=deep").json()["items"])

        blog_stream = client.get(f"/api/deck?mode=blog&blogId={feed_a['id']}").json()
        assert any(i["id"] == "art-old-saved" for i in blog_stream["items"])

        boot = client.get("/api/bootstrap").json()
        assert boot["stats"]["articleCount"] == database.count_articles()


def test_saved_endpoint_preserves_saved_order_and_includes_saved_at(tmp_path, monkeypatch):
    with _make_client(tmp_path, monkeypatch) as client:
        database = app_mod.app.state.db
        feed = database.get_feeds()[0]
        _seed_article(database, feed["id"], "art-save-a", title="Saved First")
        _seed_article(database, feed["id"], "art-save-b", title="Saved Second")
        assert client.post("/api/events", json={"articleId": "art-save-a", "signal": "save"}).status_code == 200
        assert client.post("/api/events", json={"articleId": "art-save-b", "signal": "save"}).status_code == 200

        conn = sqlite3.connect(database.db_path)
        try:
            conn.execute(
                "UPDATE user_saved_items SET saved_at = ? WHERE user_id = 1 AND article_id = ?",
                ("2026-01-01T00:00:00Z", "art-save-a"),
            )
            conn.execute(
                "UPDATE user_saved_items SET saved_at = ? WHERE user_id = 1 AND article_id = ?",
                ("2026-02-01T00:00:00Z", "art-save-b"),
            )
            conn.commit()
        finally:
            conn.close()

        items = client.get("/api/saved").json()["items"]
        assert [item["id"] for item in items] == ["art-save-b", "art-save-a"]
        assert items[0]["savedAt"] == "2026-02-01T00:00:00Z"
        assert items[1]["savedAt"] == "2026-01-01T00:00:00Z"


def test_search_api_returns_summary_with_blog_and_guards(tmp_path, monkeypatch):
    with _make_client(tmp_path, monkeypatch) as client:
        database = app_mod.app.state.db
        assert database.db_path == tmp_path / "riffle.db"
        feed = database.get_feeds()[0]
        _seed_article(
            database,
            feed["id"],
            "art-search-hit",
            title="Zebra Crossing Field Notes",
            hook_excerpt="A quiet essay on urban crossings",
        )
        _seed_article(database, feed["id"], "art-search-other", title="Unrelated Essay")

        res = client.get("/api/search", params={"q": "  zebra crossing  "})
        assert res.status_code == 200
        body = res.json()
        assert body["query"] == "  zebra crossing  "
        assert [item["id"] for item in body["results"]] == ["art-search-hit"]
        hit = body["results"][0]
        assert hit["title"] == "Zebra Crossing Field Notes"
        assert hit["blog"]["id"] == feed["id"]
        assert hit["blog"]["title"] == feed["title"]
        for forbidden in ("readerHtml", "blocks", "slides"):
            assert forbidden not in hit

        hook_res = client.get("/api/search", params={"q": "urban crossings"})
        assert hook_res.status_code == 200
        assert [item["id"] for item in hook_res.json()["results"]] == ["art-search-hit"]

        short = client.get("/api/search", params={"q": " z "})
        assert short.status_code == 200
        assert short.json()["results"] == []

        missing = client.get("/api/search", params={"q": "nonexistentterm"})
        assert missing.status_code == 200
        assert missing.json()["results"] == []

def test_static_compression_and_cache_headers(tmp_path, monkeypatch):
    with _make_client(tmp_path, monkeypatch) as client:
        asset = client.get("/src/app.js", headers={"Accept-Encoding": "gzip"})
        assert asset.status_code == 200
        assert asset.headers.get("content-encoding") == "gzip"
        assert asset.headers.get("cache-control") == "no-cache"
        page = client.get("/")
        assert page.status_code == 200
        assert page.headers.get("cache-control") == "no-cache"
        font = client.get("/fonts/newsreader-latin.woff2")
        assert font.status_code == 200
        assert "max-age=86400" in font.headers.get("cache-control", "")


def test_undo_less_restores_seen_visibility():
    state = ranking.default_taste()
    article = {"id": "art-undo-less", "feedId": "feed-a", "topics": ["indie-tech"]}
    blog = {"id": "feed-a", "topics": ["indie-tech"]}
    state = ranking.apply_event(state, "less-like-this", article, blog)
    assert "art-undo-less" in state["seenArticleIds"]
    state = ranking.apply_event(state, "undo-less", article, blog)
    assert "art-undo-less" not in state["seenArticleIds"]


def test_following_ignores_stale_followed_feed_ids(tmp_path, monkeypatch):
    with _make_client(tmp_path, monkeypatch) as client:
        database = app_mod.app.state.db

        def set_stale(conn, stored):
            taste = dict(stored or {})
            taste["followedFeedIds"] = ["missing-feed-id"]
            return taste

        database.mutate_taste(1, set_stale)
        following = client.get("/api/deck?mode=following").json()
        assert following["items"] == []
        assert len(following["starterBlogs"]) > 0
        boot = client.get("/api/bootstrap").json()
        assert boot["stats"]["followedCount"] == 0


def test_following_deck_caps_and_balances_multiple_followed_feeds():
    state = ranking.default_taste()
    state["followedFeedIds"] = ["feed-a", "feed-b", "feed-c"]
    blogs = [
        {"id": fid, "title": f"Blog {fid[-1].upper()}", "topics": []}
        for fid in ("feed-a", "feed-b", "feed-c")
    ]
    articles = []
    for i in range(8):
        articles.append(
            {
                "id": f"a-{i}",
                "feedId": "feed-a",
                "title": f"A {i}",
                "topics": [],
                "wordCount": 200,
                "estimatedReadMinutes": 3,
                "qualityScore": 0.95,
                "publishedAt": f"2026-12-19T{10 + i:02d}:00:00Z",
            }
        )
    for fid in ("feed-b", "feed-c"):
        for i in range(2):
            articles.append(
                {
                    "id": f"{fid}-{i}",
                    "feedId": fid,
                    "title": f"{fid} {i}",
                    "topics": [],
                    "wordCount": 200,
                    "estimatedReadMinutes": 3,
                    "qualityScore": 0.7,
                    "publishedAt": "2026-12-10T00:00:00Z",
                }
            )

    deck = ranking.compose_deck("following", state, articles, blogs, limit=12)
    items = deck["items"]
    counts: dict[str, int] = {}
    for item in items:
        counts[item["feedId"]] = counts.get(item["feedId"], 0) + 1
        assert item["reasonLabel"].startswith("Because you follow Blog ")
    assert counts == {"feed-a": 2, "feed-b": 2, "feed-c": 2}
    assert len(items) == 6
    first_ids = [item["id"] for item in items]
    second_ids = [item["id"] for item in ranking.compose_deck(
        "following", state, articles, blogs, limit=12
    )["items"]]
    assert first_ids == second_ids


def test_following_deck_single_feed_fallback_allows_up_to_limit():
    state = ranking.default_taste()
    state["followedFeedIds"] = ["feed-solo"]
    blogs = [{"id": "feed-solo", "title": "Solo Blog", "topics": []}]
    articles = [
        {
            "id": f"solo-{i}",
            "feedId": "feed-solo",
            "title": f"Solo {i}",
            "topics": [],
            "wordCount": 200,
            "estimatedReadMinutes": 3,
            "qualityScore": 0.8,
            "publishedAt": f"2026-12-{19 - i:02d}T00:00:00Z",
        }
        for i in range(5)
    ]
    items = ranking.compose_deck("following", state, articles, blogs, limit=4)["items"]
    assert [item["id"] for item in items] == ["solo-0", "solo-1", "solo-2", "solo-3"]
    assert all(item["feedId"] == "feed-solo" for item in items)


def test_deck_omits_reader_html_and_queries_lean_candidates(tmp_path, monkeypatch):
    with _make_client(tmp_path, monkeypatch) as client:
        database = app_mod.app.state.db
        feed = database.get_feeds()[0]
        _seed_article(
            database,
            feed["id"],
            "art-lean-deck",
            published_at="2026-12-19T10:00:00Z",
            topics=feed["topics"],
        )
        secret = "SECRET_READER_BODY_" + ("x" * 20000)
        with database._connect() as conn:
            conn.execute(
                "UPDATE articles SET reader_html = ? WHERE id = ?",
                (f"<p>{secret}</p>", "art-lean-deck"),
            )
        candidates = database.get_for_you_candidates(limit=10, user_id=1)
        lean = next(item for item in candidates if item["id"] == "art-lean-deck")
        assert "readerHtml" not in lean
        assert lean["blocks"] == []
        lean_list = database.get_articles(limit=10, user_id=1, include_reader_html=False)
        assert all("readerHtml" not in item for item in lean_list)
        deck_res = client.get("/api/deck?mode=for-you&limit=24")
        assert deck_res.status_code == 200
        assert "SECRET_READER_BODY_" not in deck_res.text
        assert all("readerHtml" not in item for item in deck_res.json()["items"])
        assert "SECRET_READER_BODY_" in database.get_article("art-lean-deck")["readerHtml"]
