from starlette.testclient import TestClient

from backend import app as app_mod, ranking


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


def test_feed_create_validation_probe_and_duplicate(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = _setup_admin(client)
        started = []
        monkeypatch.setattr(app_mod, "_start_sync_task", lambda app: started.append(True))

        async def ok_probe(url):
            return True, "", ""

        monkeypatch.setattr(app_mod, "_probe_feed_url", ok_probe)
        created = client.post(
            "/api/feeds",
            json={
                "feedUrl": "https://example.org/feed.xml",
                "title": "  My Import  ",
                "siteUrl": "https://example.org",
                "topics": ["urbanism", "bogus-topic"],
            },
            headers=headers,
        )
        assert created.status_code == 201
        feed = created.json()["feed"]
        assert feed["title"] == "My Import"
        assert feed["ownerUserId"] == 1
        assert feed["sourceTier"] == "imported"
        assert feed["topics"] == ["urbanism"]
        assert feed["domain"] == "example.org"
        assert started == [True]

        taste = client.get("/api/bootstrap").json()["taste"]
        assert any(item["feedUrl"] == "https://example.org/feed.xml" for item in taste["importedFeeds"])
        assert client.get(f"/api/feeds/{feed['id']}").status_code == 200

        # Duplicate URL returns conflict before probing.
        duplicate = client.post(
            "/api/feeds",
            json={"feedUrl": "https://example.org/feed.xml"},
            headers=headers,
        )
        assert duplicate.status_code == 409

        # Invalid inputs.
        assert client.post("/api/feeds", json={"feedUrl": "ftp://example.org/f"}, headers=headers).status_code == 400
        assert client.post("/api/feeds", json={"feedUrl": "https://example.org/x", "title": 3}, headers=headers).status_code == 400
        assert client.post("/api/feeds", json={"feedUrl": "https://example.org/x", "topics": "x"}, headers=headers).status_code == 400
        assert client.post("/api/feeds", json={"feedUrl": "https://example.org/x", "siteUrl": "nope"}, headers=headers).status_code == 400

        async def bad_probe(url):
            return False, "Invalid XML feed", ""

        monkeypatch.setattr(app_mod, "_probe_feed_url", bad_probe)
        failed = client.post(
            "/api/feeds",
            json={"feedUrl": "https://example.org/broken.xml"},
            headers=headers,
        )
        assert failed.status_code == 400
        assert "Invalid XML feed" in failed.json()["error"]
        assert client.get("/api/feeds/missing-feed").status_code == 404


def test_feed_update_pause_resume_ownership_and_due_skip(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = _setup_admin(client)
        database = app_mod.app.state.db
        started = []
        monkeypatch.setattr(app_mod, "_start_sync_task", lambda app: started.append(True))

        async def ok_probe(url):
            return True, "", ""

        monkeypatch.setattr(app_mod, "_probe_feed_url", ok_probe)
        feed = client.post(
            "/api/feeds",
            json={"feedUrl": "https://example.org/feed.xml", "title": "Owned"},
            headers=headers,
        ).json()["feed"]
        feed_id = feed["id"]

        curated = database.get_feeds()[0]
        curated_patch = client.patch(
            f"/api/feeds/{curated['id']}", json={"status": "paused"}, headers=headers
        )
        assert curated_patch.status_code == 403

        assert client.patch(f"/api/feeds/{feed_id}", json={}, headers=headers).status_code == 400
        assert client.patch(f"/api/feeds/{feed_id}", json={"status": "off"}, headers=headers).status_code == 400
        assert client.patch(f"/api/feeds/{feed_id}", json={"title": " "}, headers=headers).status_code == 400
        assert client.patch(f"/api/feeds/{feed_id}", json={"topics": "bad"}, headers=headers).status_code == 400

        paused = client.patch(
            f"/api/feeds/{feed_id}",
            json={"status": "paused", "title": "Renamed", "topics": ["indie-tech", "ghost"]},
            headers=headers,
        )
        assert paused.status_code == 200
        updated = paused.json()["feed"]
        assert updated["status"] == "paused"
        assert updated["title"] == "Renamed"
        assert updated["topics"] == ["indie-tech"]
        due_ids = {f["id"] for f in database.get_feeds_due_for_sync(limit=500)}
        assert feed_id not in due_ids

        # Another account cannot see or edit the feed.
        assert (
            client.post(
                "/api/users",
                json={"username": "bob", "password": "bob-password-123"},
                headers=headers,
            ).status_code
            == 201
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
        assert client.patch(f"/api/feeds/{feed_id}", json={"status": "active"}, headers=headers).status_code == 404

        client.post("/api/auth/logout", json={}, headers=headers)
        assert (
            client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "test-password-123"},
                headers=headers,
            ).status_code
            == 200
        )
        resumed = client.patch(f"/api/feeds/{feed_id}", json={"status": "active"}, headers=headers)
        assert resumed.status_code == 200
        resumed_feed = resumed.json()["feed"]
        assert resumed_feed["status"] == "active"
        assert resumed_feed["nextFetchAt"] is None
        assert resumed_feed["lastError"] == ""
        assert feed_id in {f["id"] for f in database.get_feeds_due_for_sync(limit=500)}
        assert len(started) >= 2

        # A sync finishing after a pause must not silently re-activate the feed.
        database.update_feed_metadata(feed_id, {"status": "paused"})
        database.update_feed_sync_state(
            feed_id, {"status": "active", "lastFetchedAt": "2026-12-19T12:00:00Z"}
        )
        preserved = database.get_feed(feed_id)
        assert preserved["status"] == "paused"
        assert preserved["lastFetchedAt"] == "2026-12-19T12:00:00Z"


def test_feed_soft_delete_preserves_saved_and_cleans_taste(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = _setup_admin(client)
        database = app_mod.app.state.db
        monkeypatch.setattr(app_mod, "_start_sync_task", lambda app: None)

        async def ok_probe(url):
            return True, "", ""

        monkeypatch.setattr(app_mod, "_probe_feed_url", ok_probe)
        feed = client.post(
            "/api/feeds",
            json={"feedUrl": "https://example.org/private.xml", "title": "Private"},
            headers=headers,
        ).json()["feed"]
        feed_id = feed["id"]

        database.upsert_article(
            {
                "id": "art-private-1",
                "feedId": feed_id,
                "externalId": "p1",
                "canonicalUrl": "https://example.org/private-post",
                "title": "Private Post About Zebras",
                "publishedAt": "2026-12-16T10:00:00Z",
                "wordCount": 180,
                "estimatedReadMinutes": 2,
                "isEvergreen": True,
                "blocks": [{"type": "paragraph", "text": "Saved body paragraph."}],
                "slides": [
                    {
                        "index": 1,
                        "kind": "content",
                        "blocks": [{"type": "paragraph", "text": "Saved body paragraph."}],
                    }
                ],
                "readerHtml": "<p>Saved body paragraph.</p>",
            }
        )
        assert (
            client.post("/api/events", json={"articleId": "art-private-1", "signal": "save"}, headers=headers).status_code
            == 200
        )
        assert (
            client.post(
                "/api/events", json={"feedId": feed_id, "signal": "follow-blog"}, headers=headers
            ).status_code
            == 200
        )
        hl = client.post(
            "/api/highlights",
            json={"articleId": "art-private-1", "quote": "Zebra sentence."},
            headers=headers,
        )
        assert hl.status_code == 201

        curated = database.get_feeds()[0]
        assert client.delete(f"/api/feeds/{curated['id']}", headers=headers).status_code == 403
        removed = client.delete(f"/api/feeds/{feed_id}", headers=headers)
        assert removed.status_code == 200

        assert client.get(f"/api/feeds/{feed_id}").status_code == 404
        assert feed_id not in {f["id"] for f in client.get("/api/feeds?limit=100").json()["feeds"]}
        assert feed_id not in {f["id"] for f in database.get_feeds_due_for_sync(limit=500)}
        assert database.get_feed(feed_id)["status"] == "removed"

        # A sync finishing after removal must not resurrect the feed.
        database.update_feed_sync_state(feed_id, {"status": "active"})
        assert database.get_feed(feed_id)["status"] == "removed"

        saved = client.get("/api/saved").json()["items"]
        saved_item = next(item for item in saved if item["id"] == "art-private-1")
        assert saved_item["feedTitle"] == "Private"
        assert saved_item["blog"]["title"] == "Private"
        assert saved_item["blocks"][0]["text"] == "Saved body paragraph."
        assert "Saved body paragraph" in saved_item["readerHtml"]
        highlights = client.get("/api/highlights").json()["items"]
        assert len(highlights) == 1
        assert client.get("/api/search?q=Zebras").json()["results"] == []
        assert client.get("/api/articles/art-private-1").status_code == 404

        taste = database.get_taste(1)
        assert not any(
            entry.get("feedUrl") == "https://example.org/private.xml"
            for entry in taste.get("importedFeeds", [])
            if isinstance(entry, dict)
        )
        assert feed_id not in taste.get("followedFeedIds", [])
        assert feed_id not in taste.get("mutedFeedIds", [])

        # Removing a feed does not reserve its URL forever.
        assert not database.feed_url_exists("https://example.org/private.xml", user_id=1)
        readded = client.post(
            "/api/feeds",
            json={"feedUrl": "https://example.org/private.xml", "title": "Re-added"},
            headers=headers,
        )
        assert readded.status_code == 201
        assert readded.json()["feed"]["id"] == feed_id
        assert readded.json()["feed"]["status"] == "active"


def test_opml_export_includes_followed_and_imported_only(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = _setup_admin(client)
        database = app_mod.app.state.db
        monkeypatch.setattr(app_mod, "_start_sync_task", lambda app: None)

        async def ok_probe(url):
            return True, "", ""

        monkeypatch.setattr(app_mod, "_probe_feed_url", ok_probe)
        imported = client.post(
            "/api/feeds",
            json={"feedUrl": "https://example.org/imported.xml", "title": "Imported"},
            headers=headers,
        ).json()["feed"]
        feeds = database.get_feeds(user_id=1)
        followed = feed = next(f for f in feeds if f["id"] != imported["id"])
        not_followed = next(f for f in feeds if f["id"] not in (followed["id"], imported["id"]))
        assert (
            client.post("/api/events", json={"feedId": followed["id"], "signal": "follow-blog"}, headers=headers).status_code
            == 200
        )

        exported = client.get("/api/opml/export")
        assert exported.status_code == 200
        urls = {item["feedUrl"] for item in ranking.parse_opml(exported.text)}
        assert followed["feedUrl"] in urls
        assert imported["feedUrl"] in urls
        assert not_followed["feedUrl"] not in urls

        # Muted followed feeds stay out of the export.
        assert client.post("/api/events", json={"feedId": followed["id"], "signal": "mute"}, headers=headers).status_code == 200
        exported_muted = client.get("/api/opml/export")
        urls_muted = {item["feedUrl"] for item in ranking.parse_opml(exported_muted.text)}
        assert followed["feedUrl"] not in urls_muted
        assert imported["feedUrl"] in urls_muted

        # OPML re-import reports skipped duplicates.
        cur = database.get_feeds()[0]
        xml = f'<?xml version="1.0"?><opml version="2.0"><body><outline xmlUrl="{cur["feedUrl"]}" /></body></opml>'
        imp = client.post("/api/opml/import", json={"xml": xml}, headers=headers)
        assert imp.status_code == 200
        body = imp.json()
        assert body["importedCount"] == 0
        assert body["skippedCount"] == 1
        assert body["skipped"][0]["reason"] == "already_exists"
