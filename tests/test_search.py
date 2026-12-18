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
