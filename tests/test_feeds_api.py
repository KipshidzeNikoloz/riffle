from starlette.testclient import TestClient

from backend import app as app_mod


def _configure(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")


def _login(client, username, password):
    return client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
        headers={"Origin": "http://testserver", "Content-Type": "application/json"},
    )


def _seed_article(database, feed_id, article_id, published_at):
    database.upsert_article(
        {
            "id": article_id,
            "feedId": feed_id,
            "externalId": article_id,
            "canonicalUrl": f"https://example.org/{feed_id}/{article_id}",
            "title": f"Archive Post {article_id}",
            "author": "Author",
            "publishedAt": published_at,
            "wordCount": 200,
            "estimatedReadMinutes": 2,
            "isEvergreen": True,
            "topics": ["indie-tech"],
            "hookExcerpt": "Archive excerpt",
        }
    )


def test_feeds_directory_creator_profile_and_archive_pagination(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
        assert client.get("/api/feeds").status_code == 401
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
        for idx in range(1, 6):
            _seed_article(database, feed["id"], f"art-archive-{idx}", f"2026-12-1{idx}T10:00:00Z")

        # Directory search matches metadata and reports article counts.
        directory = client.get(f"/api/feeds?q={feed['title'].split()[0]}")
        assert directory.status_code == 200
        matches = directory.json()["feeds"]
        found = [f for f in matches if f["id"] == feed["id"]]
        assert len(found) == 1
        assert found[0]["articleCount"] >= 5
        assert found[0]["title"] == feed["title"]

        topic = feed["topics"][0]
        topic_matches = client.get(f"/api/feeds?q={topic}").json()["feeds"]
        assert any(f["id"] == feed["id"] for f in topic_matches)

        # Directory is paginatable past 100 feeds (full curated catalog).
        all_feeds = client.get("/api/feeds?limit=500").json()
        assert len(all_feeds["feeds"]) > 100
        assert all_feeds["hasMore"] is False
        page1 = client.get("/api/feeds?limit=10&offset=0").json()
        page2 = client.get("/api/feeds?limit=10&offset=10").json()
        assert len(page1["feeds"]) == 10 and page1["hasMore"] is True
        assert len(page2["feeds"]) == 10
        assert {f["id"] for f in page1["feeds"]}.isdisjoint({f["id"] for f in page2["feeds"]})

        # Creator profile returns metadata plus related blogs from the blogroll.
        seeded_with_blogroll = next(
            (f for f in database.get_feeds() if f.get("blogrollIds")),
            None,
        )
        assert seeded_with_blogroll is not None
        detail = client.get(f"/api/feeds/{seeded_with_blogroll['id']}")
        assert detail.status_code == 200
        detail_json = detail.json()
        assert detail_json["feed"]["id"] == seeded_with_blogroll["id"]
        assert detail_json["feed"]["bio"] == seeded_with_blogroll["bio"]
        related_ids = [b["id"] for b in detail_json["relatedBlogs"]]
        assert related_ids
        assert seeded_with_blogroll["id"] not in related_ids

        # Chronological, stable cursor archive: newest first, no duplicates.
        page1 = client.get(f"/api/feeds/{feed['id']}/articles?limit=2")
        assert page1.status_code == 200
        body1 = page1.json()
        assert [a["id"] for a in body1["items"]] == ["art-archive-5", "art-archive-4"]
        assert body1["items"][0]["blog"]["id"] == feed["id"]
        assert body1["nextCursor"]

        page2 = client.get(
            f"/api/feeds/{feed['id']}/articles?limit=2&cursor={body1['nextCursor']}"
        ).json()
        assert [a["id"] for a in page2["items"]] == ["art-archive-3", "art-archive-2"]
        assert page2["nextCursor"]

        page3 = client.get(
            f"/api/feeds/{feed['id']}/articles?limit=2&cursor={page2['nextCursor']}"
        ).json()
        assert [a["id"] for a in page3["items"]] == ["art-archive-1"]
        assert page3["nextCursor"] is None

        assert client.get(f"/api/feeds/{feed['id']}/articles?cursor=not-a-cursor").status_code == 400
        assert client.get("/api/feeds/missing-feed").status_code == 404
        assert client.get("/api/feeds/missing-feed/articles").status_code == 404

        # A user's imported feed is hidden from other accounts and searchable by its owner.
        created = client.post(
            "/api/users",
            json={"username": "bob", "password": "bob-password-123"},
            headers=headers,
        )
        assert created.status_code == 201
        bob_id = created.json()["user"]["id"]
        database.upsert_feed(
            {
                "id": "feed-bob-private",
                "title": "Zebra Woodworking Journal",
                "domain": "zebra.example",
                "feedUrl": "https://zebra.example/feed.xml",
                "siteUrl": "https://zebra.example",
                "bio": "Quiet joinery notes for bob only.",
                "topics": ["design-type"],
                "ownerUserId": bob_id,
            }
        )
        admin_search = client.get("/api/feeds?q=zebra").json()["feeds"]
        assert admin_search == []
        assert client.get("/api/feeds/feed-bob-private").status_code == 404
        assert client.get("/api/feeds/feed-bob-private/articles").status_code == 404

        client.post("/api/auth/logout", json={}, headers=headers)
        assert _login(client, "bob", "bob-password-123").status_code == 200
        bob_search = client.get("/api/feeds?q=zebra").json()["feeds"]
        assert [f["id"] for f in bob_search] == ["feed-bob-private"]
        bob_detail = client.get("/api/feeds/feed-bob-private")
        assert bob_detail.status_code == 200
        assert bob_detail.json()["feed"]["bio"] == "Quiet joinery notes for bob only."
        assert client.get("/api/feeds/feed-bob-private/articles").status_code == 200


def test_blog_deck_stream_cursor_pagination(tmp_path, monkeypatch):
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
        feed = database.get_feeds()[0]
        for idx in range(1, 6):
            _seed_article(database, feed["id"], f"art-deck-{idx}", f"2026-12-1{idx}T10:00:00Z")

        collected = []
        cursor = None
        for _ in range(4):
            url = f"/api/deck?mode=blog&blogId={feed['id']}&limit=2"
            if cursor:
                url += f"&cursor={cursor}"
            page = client.get(url)
            assert page.status_code == 200
            body = page.json()
            assert body["blog"]["id"] == feed["id"]
            assert len(body["items"]) <= 2
            assert all(item["feedId"] == feed["id"] for item in body["items"])
            collected.extend(item["id"] for item in body["items"])
            cursor = body["nextCursor"]
            if not cursor:
                break

        assert cursor is None
        assert len(collected) == 5
        assert len(set(collected)) == 5
        assert set(collected) == {f"art-deck-{idx}" for idx in range(1, 6)}
        assert client.get(f"/api/deck?mode=blog&blogId={feed['id']}&cursor=bad").status_code == 400
        missing = client.get("/api/deck?mode=blog&blogId=missing-blog").json()
        assert missing["items"] == []
        assert missing["nextCursor"] is None


def test_spa_deep_link_routes_serve_index_without_breaking_assets(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        for path in (
            "/articles/art-deep-link",
            "/feeds/kottke",
            "/feeds/kottke?stream=1",
            "/blogs/kottke",
            "/discover",
            "/discover/packs/small-web-selfhost",
            "/discover/deck",
            "/library",
            "/library/history",
            "/settings",
            "/settings/profile",
            "/saved",
            "/saved/highlights",
        ):
            res = client.get(path)
            assert res.status_code == 200, path
            assert "text/html" in res.headers.get("content-type", "")
            assert '<div id="app"' in res.text or "id=\"app\"" in res.text
        asset = client.get("/src/app.js")
        assert asset.status_code == 200
        assert "javascript" in asset.headers.get("content-type", "")
