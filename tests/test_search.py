import sqlite3

from starlette.testclient import TestClient

from backend import app as app_mod


def _configure(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")


def _client(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    ctx = TestClient(app_mod.app)
    return ctx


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


def _article(database, feed_id, article_id, *, title=None, hook="", author="Author", topics=None, body=""):
    database.upsert_article(
        {
            "id": article_id,
            "feedId": feed_id,
            "externalId": article_id,
            "canonicalUrl": f"https://example.org/{article_id}",
            "title": title or f"Neutral Title {article_id}",
            "author": author,
            "publishedAt": "2026-12-16T10:00:00Z",
            "wordCount": 200,
            "estimatedReadMinutes": 2,
            "isEvergreen": True,
            "topics": topics or [],
            "hookExcerpt": hook,
            "readerHtml": f"<p>{body}</p>" if body else "",
        }
    )


def test_search_v2_finds_body_blog_domain_topics_and_excludes_removed(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        _setup_admin(client)
        database = app_mod.app.state.db
        feed = database.get_feeds()[0]
        _article(
            database,
            feed["id"],
            "art-search-v2",
            title="Neutral Field Notes",
            hook="Plain summary about tools",
            topics=["weird-history"],
            body="A secret xylophone passage hidden in the article body.",
        )

        for query in ("xylophone", "weird", feed["title"].split()[0], feed["domain"].split(".")[0]):
            res = client.get("/api/search", params={"q": query})
            assert res.status_code == 200, query
            ids = [item["id"] for item in res.json()["results"]]
            assert "art-search-v2" in ids, (query, ids)

        # Removed feeds are hidden from search results.
        database.update_feed_metadata(feed["id"], {"status": "removed"})
        assert client.get("/api/search", params={"q": "xylophone"}).json()["results"] == []


def test_search_v2_pagination_and_query_guards(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        _setup_admin(client)
        database = app_mod.app.state.db
        feed = database.get_feeds()[0]
        for idx in range(5):
            _article(
                database,
                feed["id"],
                f"art-needle-{idx}",
                title=f"Needle story number {idx}",
                body=f"Needle body paragraph {idx}.",
            )
            with database._connect() as conn:
                conn.execute(
                    "UPDATE articles SET published_at = ? WHERE id = ?",
                    (f"2026-12-1{idx}T10:00:00Z", f"art-needle-{idx}"),
                )

        collected = []
        for offset, expected_len, expected_more in ((0, 2, True), (2, 2, True), (4, 1, False)):
            res = client.get(
                "/api/search", params={"q": "needle", "limit": 2, "offset": offset}
            )
            assert res.status_code == 200
            body = res.json()
            assert body["limit"] == 2
            assert body["offset"] == offset
            assert body["hasMore"] is expected_more
            ids = [item["id"] for item in body["results"]]
            assert len(ids) == expected_len
            collected.extend(ids)
        assert len(collected) == 5
        assert len(set(collected)) == 5

        clamped = client.get("/api/search", params={"q": "needle", "limit": 999, "offset": -4})
        assert clamped.status_code == 200
        assert clamped.json()["limit"] == 50
        assert clamped.json()["offset"] == 0
        assert client.get("/api/search", params={"q": " z "}).json()["results"] == []
        assert client.get("/api/search", params={"q": "x" * 300}).status_code == 200
        bad_params = client.get("/api/search", params={"q": "needle", "limit": "bad", "offset": "bad"})
        assert bad_params.status_code == 200
        assert bad_params.json()["limit"] == 20
        assert bad_params.json()["offset"] == 0


def test_search_v2_falls_back_to_like_when_fts_unavailable(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        _setup_admin(client)
        database = app_mod.app.state.db
        feed = database.get_feeds()[0]
        _article(
            database,
            feed["id"],
            "art-search-like",
            title="Neutral Title",
            topics=["science-nature"],
            body="Platypus monotreme notes live in this paragraph.",
        )
        with sqlite3.connect(database.db_path) as conn:
            conn.execute("DROP TABLE articles_fts")
            conn.commit()

        res = client.get("/api/search", params={"q": "platypus monotreme"})
        assert res.status_code == 200
        assert [item["id"] for item in res.json()["results"]] == ["art-search-like"]

        # Offset is clamped and response items contain summaries, not full article blobs.
        clamped = client.get("/api/search", params={"q": "platypus", "offset": 999999})
        assert clamped.status_code == 200
        assert clamped.json()["offset"] == 500
        assert clamped.json()["results"] == []


def test_search_fts_strips_html_quotes_terms_and_updates_on_rename(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        _setup_admin(client)
        database = app_mod.app.state.db
        feed = database.upsert_feed(
            {
                "id": "feed-fts-rename",
                "title": "Qzxvfeedalpha",
                "domain": "qzxvalpha.example",
                "feedUrl": "https://qzxvalpha.example/feed.xml",
                "siteUrl": "https://qzxvalpha.example",
                "ownerUserId": 1,
                "sourceTier": "imported",
                "topics": ["indie-tech"],
            }
        )
        _article(
            database,
            feed["id"],
            "art-fts-strip",
            title="Neutral Field Notes",
            body='Heartbeat word <a href="https://secret.example/hidden" class="blockquote">visibleword</a> not or and.',
        )

        # HTML tags/attributes are not indexed.
        with sqlite3.connect(database.db_path) as conn:
            trigger_sql = dict(
                conn.execute(
                    "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'articles_fts_%'"
                ).fetchall()
            )
        assert {"articles_fts_ai", "articles_fts_au", "articles_fts_ad"} <= set(trigger_sql)
        for name in ("articles_fts_au", "articles_fts_ad"):
            assert "OLD.rowid" in trigger_sql[name]
            assert "OLD.id" not in trigger_sql[name]
        assert "NEW.rowid" in trigger_sql["articles_fts_ai"]
        assert "NEW.rowid" in trigger_sql["articles_fts_au"]

        def forbidden_like(*args, **kwargs):
            raise AssertionError("LIKE fallback should not run after successful FTS query")

        monkeypatch.setattr(database, "_search_articles_like", forbidden_like)
        assert database.search_articles("blockquote") == []
        assert database.search_articles("secret.example") == []
        assert database.search_articles("heartbeat")[0]["id"] == "art-fts-strip"
        # Uppercase FTS operators are quoted as terms instead of syntax errors.
        assert database.search_articles("NOT OR AND")[0]["id"] == "art-fts-strip"
        # Zero-hit FTS queries do not fall through to a LIKE table scan.
        assert database.search_articles("zznonexistenttoken") == []

        # Feed renames update FTS immediately.
        assert database.search_articles("Qzxvfeedalpha")[0]["id"] == "art-fts-strip"
        database.update_feed_metadata(feed["id"], {"title": "Qzxvfeedbeta"})
        assert database.search_articles("Qzxvfeedbeta")[0]["id"] == "art-fts-strip"
        assert database.search_articles("Qzxvfeedalpha") == []

        # Updating article body reindexes via the UPDATE trigger.
        _article(
            database,
            feed["id"],
            "art-fts-strip",
            title="Neutral Field Notes",
            body="Replacement xylophone content.",
        )
        assert database.search_articles("xylophone")[0]["id"] == "art-fts-strip"
        assert database.search_articles("heartbeat") == []


def test_search_like_fallback_uses_search_text_column(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        _setup_admin(client)
        database = app_mod.app.state.db
        feed = database.get_feeds()[0]
        _article(
            database,
            feed["id"],
            "art-search-notext",
            title="Neutral Field Notes",
            body="Fallback only body sentence.",
        )
        with sqlite3.connect(database.db_path) as conn:
            conn.execute("DROP TABLE articles_fts")
            conn.commit()
        assert [item["id"] for item in database.search_articles("fallback sentence")] == [
            "art-search-notext"
        ]


def test_taste_rejects_nan_and_ranking_guards_bad_weights(tmp_path, monkeypatch):
    import math

    from backend import ranking

    assert math.isfinite(ranking._clamp(float("nan"), 0.0, 1.0))
    assert ranking._clamp(float("nan"), -1.0, 2.0) == -1.0
    state = ranking.default_taste()
    state["topicWeights"] = {"indie-tech": float("nan")}
    state["blogWeights"] = {"f1": "not-a-number"}
    state["dials"]["explorationRatio"] = float("nan")
    article = {
        "id": "art-nan",
        "feedId": "f1",
        "title": "NaN article",
        "topics": ["indie-tech"],
        "wordCount": 200,
        "estimatedReadMinutes": 2,
        "qualityScore": float("nan"),
        "publishedAt": "2026-12-10T00:00:00Z",
    }
    blog = {
        "id": "f1",
        "title": "Blog",
        "domain": "f1.example",
        "topics": ["indie-tech"],
        "qualityScore": float("nan"),
        "postsPerWeekAvg": float("nan"),
    }
    updated = ranking.apply_event(state, "like", article, blog)
    assert all(math.isfinite(v) for v in updated["topicWeights"].values())
    assert all(math.isfinite(v) for v in updated["blogWeights"].values())
    deck = ranking.compose_deck("for-you", updated, [article], [blog])
    assert deck["items"]
    assert math.isfinite(deck["items"][0]["score"])

    with _client(tmp_path, monkeypatch) as client:
        headers = _setup_admin(client)
        res = client.put(
            "/api/taste",
            content='{"dials":{"explorationRatio":NaN}}',
            headers=headers,
        )
        assert res.status_code == 200
        assert "NaN" not in res.text
        assert res.json()["taste"]["dials"]["explorationRatio"] == 0.25


def test_for_you_empty_topic_imported_feed_is_neutral_core_not_wildcard_starved():
    from backend import ranking

    def article(aid, feed_id, topics, quality):
        return {
            "id": aid,
            "feedId": feed_id,
            "title": aid,
            "topics": topics,
            "wordCount": 200,
            "estimatedReadMinutes": 3,
            "qualityScore": quality,
            "isEvergreen": False,
        }

    def blog(fid, index, blogroll_ids=None):
        return {
            "id": fid,
            "title": fid,
            "domain": f"{fid}.example",
            "topics": ["urbanism"],
            "postsPerWeekAvg": 1.0,
            "qualityScore": 0.5,
            "blogrollIds": blogroll_ids or [],
            "index": index,
        }

    state = ranking.default_taste()
    state["selectedTopics"] = ["urbanism"]
    state["followedFeedIds"] = ["follow-seed"]
    state["dials"]["explorationRatio"] = 0.1
    blogs = [blog("follow-seed", 0, ["wild-0", "wild-1", "wild-2"])]
    articles = []
    for i in range(9):
        fid = f"core-{i}"
        blogs.append(blog(fid, i + 1))
        articles.extend(article(f"{fid}-a", fid, ["urbanism"], 0.4) for _ in (0, 1))
        articles[-1]["id"] = f"{fid}-b"
    for i in range(3):
        fid = f"wild-{i}"
        blogs.append(blog(fid, 20 + i))
        articles.extend(article(f"{fid}-a", fid, ["weird-history"], 0.9) for _ in (0, 1))
        articles[-1]["id"] = f"{fid}-b"
    articles.append(article("imported-empty-topic", "imported-feed", [], 1.0))
    blogs.append(blog("imported-feed", 30))

    deck = ranking.compose_deck("for-you", state, articles, blogs, limit=24)
    items = {item["id"]: item for item in deck["items"]}
    assert "imported-empty-topic" in items
    assert items["imported-empty-topic"]["reasonLabel"] != "Wildcard discovery · Indie Web"
