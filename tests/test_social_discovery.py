from contextlib import contextmanager
import json

from starlette.testclient import TestClient

from backend import app as app_mod, config as config_mod, packs as packs_mod, ranking

HEADERS = {"Origin": "http://testserver", "Content-Type": "application/json"}
ADMIN_PASSWORD = "test-password-123"


@contextmanager
def _client(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")
    monkeypatch.setattr(app_mod.config, "SEED_PACKS_PATH", tmp_path / "seed_packs.json")
    with TestClient(app_mod.app) as client:
        yield client


def _setup_admin(client, username="admin", password=ADMIN_PASSWORD):
    res = client.post(
        "/api/auth/setup",
        json={"username": username, "password": password},
        headers=HEADERS,
    )
    assert res.status_code == 200
    return res.json()["user"]


def _login(client, username, password=ADMIN_PASSWORD):
    res = client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
        headers=HEADERS,
    )
    assert res.status_code == 200
    return res.json()["user"]


def _logout(client):
    assert client.post("/api/auth/logout", json={}, headers=HEADERS).status_code == 200


def _create_user(client, username, password, display_name=""):
    res = client.post(
        "/api/users",
        json={"username": username, "displayName": display_name, "password": password},
        headers=HEADERS,
    )
    assert res.status_code == 201
    return res.json()["user"]


def _seed_article(
    database,
    feed_id,
    article_id,
    *,
    title=None,
    topics=None,
    published_at="2026-12-16T10:00:00Z",
    hook_excerpt="A hook excerpt.",
    reader_html="<p>Body paragraph.</p>",
    hero_image=None,
    blocks=None,
    word_count=180,
    estimated_read_minutes=3,
    is_evergreen=True,
):
    database.upsert_article(
        {
            "id": article_id,
            "feedId": feed_id,
            "externalId": article_id,
            "canonicalUrl": f"https://example.org/{feed_id}/{article_id}",
            "title": title or article_id,
            "author": "Author",
            "publishedAt": published_at,
            "wordCount": word_count,
            "estimatedReadMinutes": estimated_read_minutes,
            "isEvergreen": is_evergreen,
            "topics": topics if topics is not None else [],
            "hookExcerpt": hook_excerpt,
            "readerHtml": reader_html,
            "blocks": blocks or [],
            "heroImage": hero_image,
        }
    )


def _write_packs(path, packs):
    path.write_text(json.dumps({"packs": packs}), encoding="utf-8")
    return path


def test_profile_update_validation_and_reader_preferences_roundtrip(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        assert client.patch("/api/auth/profile", json={}, headers=HEADERS).status_code == 401
        _setup_admin(client)
        defaults = client.get("/api/bootstrap").json()["taste"]["readerPrefs"]
        assert defaults == {
            "fontFamily": "serif",
            "fontSize": "md",
            "lineHeight": "1.72",
            "columnWidth": "66ch",
            "paperTint": "paper",
            "showCardMeta": True,
            "reduceMotion": False,
        }

        updated = client.patch(
            "/api/auth/profile",
            json={
                "displayName": "Editorial Name",
                "bio": "Writes about cities.",
                "website": "https://example.org/me",
                "publicProfile": True,
                "showSaved": False,
                "showHighlights": False,
            },
            headers=HEADERS,
        )
        assert updated.status_code == 200
        user = updated.json()["user"]
        assert user["displayName"] == "Editorial Name"
        assert user["bio"] == "Writes about cities."
        assert user["website"] == "https://example.org/me"
        assert user["publicProfile"] is True
        assert user["showSaved"] is False
        assert user["showHighlights"] is False
        assert "passwordHash" not in user
        assert "passwordhash" not in json.dumps(user).lower()
        status_user = client.get("/api/auth/status").json()["user"]
        assert status_user["bio"] == "Writes about cities."
        assert status_user["publicProfile"] is True

        reset = client.patch(
            "/api/auth/profile",
            json={"displayName": "   ", "website": ""},
            headers=HEADERS,
        )
        assert reset.status_code == 200
        assert reset.json()["user"]["displayName"] == "admin"
        assert reset.json()["user"]["website"] == ""

        invalid_payloads = [
            {"displayName": 5},
            {"displayName": "x" * 81},
            {"bio": 5},
            {"bio": "x" * 501},
            {"website": 5},
            {"website": "not-a-url"},
            {"website": "ftp://example.org"},
            {"website": "http://localhost:8080"},
            {"website": "https://example.org/" + "a" * 300},
            {"publicProfile": "true"},
            {"showSaved": 1},
            {"showHighlights": None},
            {"showFollowing": "true"},
        ]
        for payload in invalid_payloads:
            res = client.patch("/api/auth/profile", json=payload, headers=HEADERS)
            assert res.status_code == 400, payload
        assert client.patch("/api/auth/profile", json=["bad"], headers=HEADERS).status_code == 400

        put = client.put(
            "/api/taste",
            json={
                "readerPrefs": {
                    "fontFamily": "sans",
                    "fontSize": "lg",
                    "showCardMeta": False,
                    "reduceMotion": True,
                }
            },
            headers=HEADERS,
        )
        assert put.status_code == 200
        prefs = put.json()["taste"]["readerPrefs"]
        assert prefs == {
            "fontFamily": "sans",
            "fontSize": "lg",
            "lineHeight": "1.72",
            "columnWidth": "66ch",
            "paperTint": "paper",
            "showCardMeta": False,
            "reduceMotion": True,
        }
        reloaded = client.get("/api/bootstrap").json()["taste"]["readerPrefs"]
        assert reloaded == prefs
        ignored = client.put(
            "/api/taste",
            json={"readerPrefs": {"showCardMeta": "no", "reduceMotion": 1}},
            headers=HEADERS,
        ).json()["taste"]["readerPrefs"]
        assert ignored["showCardMeta"] is False
        assert ignored["reduceMotion"] is True
        tuned = client.put(
            "/api/taste",
            json={
                "readerPrefs": {
                    "fontFamily": "charter",
                    "fontSize": "3xl",
                    "lineHeight": 1.92,
                    "columnWidth": "76",
                    "paperTint": "Sepia",
                }
            },
            headers=HEADERS,
        ).json()["taste"]["readerPrefs"]
        assert tuned["fontFamily"] == "book"
        assert tuned["fontSize"] == "3xl"
        assert tuned["lineHeight"] == "1.92"
        assert tuned["columnWidth"] == "76ch"
        assert tuned["paperTint"] == "sepia"
        aliases = client.put(
            "/api/taste",
            json={
                "readerPrefs": {
                    "fontFamily": "atkinson",
                    "fontSize": "bogus",
                    "lineHeight": "2.4",
                    "columnWidth": "12ch",
                    "paperTint": "neon",
                }
            },
            headers=HEADERS,
        ).json()["taste"]["readerPrefs"]
        assert aliases["fontFamily"] == "hyperlegible"
        assert aliases["fontSize"] == "3xl"
        assert aliases["lineHeight"] == "1.92"
        assert aliases["columnWidth"] == "76ch"
        assert aliases["paperTint"] == "sepia"
        newsreader = client.put(
            "/api/taste",
            json={"readerPrefs": {"fontFamily": "newsreader", "fontSize": "xs"}},
            headers=HEADERS,
        ).json()["taste"]["readerPrefs"]
        assert newsreader["fontFamily"] == "serif"
        assert newsreader["fontSize"] == "xs"
        reloaded_tuned = client.get("/api/bootstrap").json()["taste"]["readerPrefs"]
        assert reloaded_tuned["fontFamily"] == "serif"
        assert reloaded_tuned["fontSize"] == "xs"
        assert reloaded_tuned["lineHeight"] == "1.92"
        assert reloaded_tuned["columnWidth"] == "76ch"
        assert reloaded_tuned["paperTint"] == "sepia"
        assert (
            client.put("/api/taste", json={"selectedTopics": []}, headers=HEADERS).status_code
            == 400
        )


def test_public_profile_privacy_self_access_follows_and_shared_shelves(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        _setup_admin(client)
        database = app_mod.app.state.db
        alice = _create_user(client, "alice", "alice-password-123", display_name="Alice")
        feeds = database.get_feeds()
        feed_public, feed_second = feeds[0], feeds[1]
        _seed_article(
            database,
            feed_public["id"],
            "art-public",
            title="Public Post Title",
            topics=feed_public["topics"],
        )
        _seed_article(
            database,
            feed_second["id"],
            "art-snapshot",
            title="Snapshot Post Title",
            topics=feed_second["topics"],
            hero_image={"url": "https://cdn.example/snap.jpg", "width": 1200, "height": 800},
            blocks=[{"type": "paragraph", "text": "Snapshot body."}],
        )
        private_feed = database.upsert_feed(
            {
                "id": "alice-private-feed",
                "title": "Secret Alice Feed",
                "domain": "alice-private.example",
                "feedUrl": "https://alice-private.example/feed.xml",
                "siteUrl": "https://alice-private.example",
                "sourceTier": "imported",
                "ownerUserId": alice["id"],
                "topics": ["indie-tech"],
            }
        )
        _seed_article(
            database,
            private_feed["id"],
            "art-private",
            title="Private Alice Post",
            topics=["indie-tech"],
        )

        _logout(client)
        _login(client, "alice", "alice-password-123")
        for article_id in ("art-public", "art-snapshot", "art-private"):
            save = client.post(
                "/api/events",
                json={"articleId": article_id, "signal": "save"},
                headers=HEADERS,
            )
            assert save.status_code == 200
        highlight = client.post(
            "/api/highlights",
            json={
                "articleId": "art-public",
                "quote": "A public quote.",
                "note": "Public note.",
            },
            headers=HEADERS,
        )
        assert highlight.status_code == 201
        assert client.post(
            "/api/events",
            json={"feedId": feed_public["id"], "signal": "follow-blog"},
            headers=HEADERS,
        ).status_code == 200
        assert client.post(
            "/api/events",
            json={"feedId": private_feed["id"], "signal": "follow-blog"},
            headers=HEADERS,
        ).status_code == 200

        # Snapshot fallback: saved article disappears but snapshot remains usable.
        with database._connect() as conn:
            conn.execute("DELETE FROM articles WHERE id = 'art-snapshot'")

        # Default profile is private: other users get 404, self still sees it.
        _logout(client)
        _login(client, "admin")
        assert client.get("/api/readers/alice").status_code == 404
        assert client.get("/api/readers").json() == {"readers": []}
        assert client.post("/api/readers/alice/follow", json={}, headers=HEADERS).status_code == 404
        assert client.request("DELETE", "/api/readers/alice/follow", headers=HEADERS).status_code == 404

        _logout(client)
        _login(client, "alice", "alice-password-123")
        self_private = client.get("/api/readers/alice")
        assert self_private.status_code == 200
        self_body = self_private.json()
        assert self_body["profile"]["isSelf"] is True
        assert self_body["profile"]["publicProfile"] is False
        assert {item["id"] for item in self_body["sharedSaved"]} == {
            "art-public",
            "art-snapshot",
            "art-private",
        }
        assert len(self_body["sharedHighlights"]) == 1

        patched = client.patch(
            "/api/auth/profile",
            json={
                "displayName": "Alice Reader",
                "bio": "Talks about cities.",
                "website": "https://alice.example",
                "publicProfile": True,
                "showSaved": True,
                "showHighlights": True,
            },
            headers=HEADERS,
        )
        assert patched.status_code == 200

        _logout(client)
        _login(client, "admin")
        listed = client.get("/api/readers").json()["readers"]
        assert [reader["username"] for reader in listed] == ["alice"]
        assert set(listed[0].keys()) == {"username", "displayName", "bio", "createdAt"}
        assert listed[0]["displayName"] == "Alice Reader"

        res = client.get("/api/readers/alice")
        assert res.status_code == 200
        body = res.json()
        profile = body["profile"]
        assert profile["username"] == "alice"
        assert profile["displayName"] == "Alice Reader"
        assert profile["bio"] == "Talks about cities."
        assert profile["website"] == "https://alice.example"
        assert profile["publicProfile"] is True
        assert profile["isSelf"] is False
        assert profile["isFollowing"] is False
        assert profile["createdAt"]
        assert "passwordHash" not in json.dumps(profile)

        saved_ids = {item["id"] for item in body["sharedSaved"]}
        assert saved_ids == {"art-public", "art-snapshot"}
        snapshot = next(item for item in body["sharedSaved"] if item["id"] == "art-snapshot")
        assert snapshot["snapshotOnly"] is True
        assert snapshot["title"] == "Snapshot Post Title"
        assert snapshot["heroImage"]["proxiedUrl"].startswith("/api/image?url=")
        assert snapshot["blocks"][0]["text"] == "Snapshot body."
        assert "readerHtml" not in snapshot
        assert "slides" not in snapshot
        assert "Private Alice Post" not in res.text
        assert "alice-private-feed" not in res.text
        assert "art-private" not in res.text
        for item in body["sharedSaved"]:
            assert set(item["blog"].keys()) == {
                "id",
                "title",
                "domain",
                "bio",
                "topics",
                "accentLight",
                "accentDark",
                "iconEndpoint",
            }

        assert len(body["sharedHighlights"]) == 1
        shared_highlight = body["sharedHighlights"][0]
        assert shared_highlight["quote"] == "A public quote."
        assert shared_highlight["articleTitle"] == "Public Post Title"
        assert shared_highlight["feedTitle"] == feed_public["title"]
        assert shared_highlight["feedDomain"] == feed_public["domain"]
        assert "readerHtml" not in json.dumps(shared_highlight)
        for hidden_key in ("prefix", "suffix", "blockId", "updatedAt"):
            assert hidden_key not in shared_highlight

        assert body["stats"]["sharedSavedCount"] == 2
        assert body["stats"]["sharedHighlightsCount"] == 1
        assert body["stats"]["followingBlogCount"] == 1
        assert len(body["followedBlogs"]) == 1
        blog_summary = body["followedBlogs"][0]
        assert blog_summary["id"] == feed_public["id"]
        assert set(blog_summary.keys()) == {
            "id",
            "title",
            "domain",
            "bio",
            "topics",
            "accentLight",
            "accentDark",
            "iconEndpoint",
        }
        raw_text = res.text
        assert "https://alice-private.example/feed.xml" not in raw_text
        assert "alice-private.example/feed.xml" not in raw_text
        assert "ownerUserId" not in raw_text

        # Reader follow/unfollow.
        follow = client.post("/api/readers/alice/follow", json={}, headers=HEADERS)
        assert follow.status_code == 200
        assert follow.json() == {"isFollowing": True}
        assert client.get("/api/readers/alice").json()["profile"]["isFollowing"] is True
        unfollow = client.delete("/api/readers/alice/follow", headers=HEADERS)
        assert unfollow.status_code == 200
        assert unfollow.json() == {"isFollowing": False}
        assert client.get("/api/readers/alice").json()["profile"]["isFollowing"] is False
        assert client.post("/api/readers/admin/follow", json={}, headers=HEADERS).status_code == 400
        assert client.request("DELETE", "/api/readers/admin/follow", headers=HEADERS).status_code == 400
        assert client.post("/api/readers/missing/follow", json={}, headers=HEADERS).status_code == 404
        assert client.request("DELETE", "/api/readers/missing/follow", headers=HEADERS).status_code == 404
        assert client.get("/api/readers/missing").status_code == 404

        # Per-user privacy toggles hide shelves from others but never from self.
        _logout(client)
        _login(client, "alice", "alice-password-123")
        assert client.patch(
            "/api/auth/profile",
            json={"showSaved": False, "showHighlights": False},
            headers=HEADERS,
        ).status_code == 200
        self_hidden = client.get("/api/readers/alice").json()
        assert self_hidden["profile"]["isSelf"] is True
        assert len(self_hidden["sharedSaved"]) == 3
        assert len(self_hidden["sharedHighlights"]) == 1
        assert self_hidden["stats"]["sharedSavedCount"] == 3

        _logout(client)
        _login(client, "admin")
        hidden = client.get("/api/readers/alice").json()
        assert hidden["sharedSaved"] == []
        assert hidden["sharedHighlights"] == []
        assert hidden["stats"]["sharedSavedCount"] == 0
        assert hidden["stats"]["sharedHighlightsCount"] == 0
        assert hidden["stats"]["followingBlogCount"] == 1

        _logout(client)
        _login(client, "alice", "alice-password-123")
        assert client.patch(
            "/api/auth/profile",
            json={"showFollowing": False},
            headers=HEADERS,
        ).status_code == 200
        _logout(client)
        _login(client, "admin")
        hidden_following = client.get("/api/readers/alice").json()
        assert hidden_following["followedBlogs"] == []
        assert hidden_following["stats"]["followingBlogCount"] == 0

        # New reader API requires authentication.
        _logout(client)
        assert client.get("/api/readers").status_code == 401
        assert client.get("/api/readers/alice").status_code == 401
        assert client.post("/api/readers/alice/follow", json={}, headers=HEADERS).status_code == 401


def test_packs_endpoints_with_temp_pack_json_follow_and_opml(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        _setup_admin(client)
        database = app_mod.app.state.db
        feeds = database.get_feeds()
        f0, f1, f2 = feeds[0], feeds[1], feeds[2]
        _seed_article(
            database,
            f0["id"],
            "art-pack-0",
            title="Pack Feature",
            topics=f0["topics"],
            hook_excerpt="Pack hook.",
            reader_html="<p>Hidden from summaries.</p>",
        )
        _seed_article(
            database,
            f1["id"],
            "art-pack-1",
            title="Second Pack Feature",
            topics=f1["topics"],
            hook_excerpt="Second hook.",
            published_at="2026-12-15T10:00:00Z",
        )

        # Missing pack file degrades to an empty list.
        assert client.get("/api/packs").json() == {"packs": []}
        assert packs_mod.load_packs() == []

        packs_path = _write_packs(
            tmp_path / "packs.json",
            [
                {
                    "id": "city-notes",
                    "title": "City Notes",
                    "description": "Walkable places and transit.",
                    "topics": ["urbanism"],
                    "feedIds": [f0["id"], f1["id"], "ghost-feed"],
                }
            ],
        )
        monkeypatch.setattr(app_mod.config, "SEED_PACKS_PATH", packs_path)

        listed = client.get("/api/packs").json()["packs"]
        assert listed == [
            {
                "id": "city-notes",
                "title": "City Notes",
                "description": "Walkable places and transit.",
                "topics": ["urbanism"],
                "feedCount": 3,
            }
        ]

        detail = client.get("/api/packs/city-notes").json()["pack"]
        assert detail["id"] == "city-notes"
        assert detail["feedIds"] == [f0["id"], f1["id"]]
        assert [feed["id"] for feed in detail["feeds"]] == [f0["id"], f1["id"]]
        for feed in detail["feeds"]:
            assert set(feed.keys()) == {
                "id",
                "title",
                "domain",
                "bio",
                "topics",
                "accentLight",
                "accentDark",
                "iconEndpoint",
            }
        assert len(detail["articles"]) == 2
        assert [a["feedId"] for a in detail["articles"]] == [f0["id"], f1["id"]]
        article = detail["articles"][0]
        assert article["id"] == "art-pack-0"
        assert article["feedId"] == f0["id"]
        assert article["title"] == "Pack Feature"
        assert article["hookExcerpt"] == "Pack hook."
        assert detail["articles"][1]["feedId"] == f1["id"]
        assert "readerHtml" not in article
        assert "readerHtml" not in json.dumps(article)
        assert client.get("/api/packs/missing").status_code == 404

        # Following a pack unions feeds, removes them from muted, preserves other follows.
        assert client.put(
            "/api/taste",
            json={"followedFeedIds": [f2["id"]], "mutedFeedIds": [f0["id"]]},
            headers=HEADERS,
        ).status_code == 200
        follow = client.post("/api/packs/city-notes/follow", json={}, headers=HEADERS)
        assert follow.status_code == 200
        assert follow.json()["ok"] is True
        taste = follow.json()["taste"]
        assert taste["followedFeedIds"] == [f2["id"], f0["id"], f1["id"]]
        assert taste["mutedFeedIds"] == []
        assert client.post("/api/packs/missing/follow", json={}, headers=HEADERS).status_code == 404

        opml = client.get("/api/packs/city-notes/opml")
        assert opml.status_code == 200
        assert "application/xml" in opml.headers.get("content-type", "")
        assert "attachment" in opml.headers.get("content-disposition", "")
        parsed = ranking.parse_opml(opml.text)
        assert {item["feedUrl"] for item in parsed} == {f0["feedUrl"], f1["feedUrl"]}
        assert client.get("/api/packs/missing/opml").status_code == 404

        # Loader unit checks: malformed files and duplicate/empty entries degrade safely.
        bad = tmp_path / "bad.json"
        bad.write_text("{not json", encoding="utf-8")
        assert packs_mod.load_packs(bad) == []
        partial = tmp_path / "partial.json"
        partial.write_text(
            json.dumps(
                {
                    "packs": [
                        {"id": "", "title": "Broken"},
                        {"id": "ok", "title": "Ok", "description": "D", "topics": ["t", "t"], "feedIds": ["a", "a", ""]},
                    ]
                }
            ),
            encoding="utf-8",
        )
        assert packs_mod.load_packs(partial) == [
            {"id": "ok", "title": "Ok", "description": "D", "topics": ["t"], "feedIds": ["a"]}
        ]


def test_discovery_hub_is_deterministic_algorithmic_and_pack_aware(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        _setup_admin(client)
        database = app_mod.app.state.db
        feeds = database.get_feeds()
        city_feed = next(feed for feed in feeds if "urbanism" in feed["topics"])
        tech_feed = next(
            feed
            for feed in feeds
            if "indie-tech" in feed["topics"] and feed["id"] != city_feed["id"]
        )
        _seed_article(
            database,
            city_feed["id"],
            "art-hub-city",
            title="Street Corner Report",
            topics=city_feed["topics"],
            published_at="2026-12-18T10:00:00Z",
            hook_excerpt="City hook.",
        )
        _seed_article(
            database,
            tech_feed["id"],
            "art-hub-tech",
            title="Small Web Notes",
            topics=tech_feed["topics"],
            published_at="2026-12-19T10:00:00Z",
            hook_excerpt="Tech hook.",
        )

        # Without a pack file the hub still returns a structured algorithmic story.
        missing = client.get("/api/discovery")
        assert missing.status_code == 200
        missing_body = missing.json()
        assert missing_body["packs"] == []
        assert set(missing_body["story"].keys()) == {
            "id",
            "packId",
            "title",
            "dek",
            "topics",
            "leadFeed",
            "leadArticle",
            "feeds",
        }
        assert "readerHtml" not in missing.text

        packs_path = _write_packs(
            tmp_path / "packs.json",
            [
                {
                    "id": "cities-pack",
                    "title": "City Pack",
                    "description": "Stories about streets.",
                    "topics": ["urbanism"],
                    "feedIds": [city_feed["id"]],
                },
                {
                    "id": "tech-pack",
                    "title": "Tech Pack",
                    "description": "Small web stories.",
                    "topics": ["indie-tech"],
                    "feedIds": [tech_feed["id"]],
                },
            ],
        )
        monkeypatch.setattr(app_mod.config, "SEED_PACKS_PATH", packs_path)

        assert client.put(
            "/api/taste", json={"selectedTopics": ["indie-tech"]}, headers=HEADERS
        ).status_code == 200
        first = client.get("/api/discovery")
        second = client.get("/api/discovery")
        assert first.status_code == 200
        assert first.json() == second.json()
        data = first.json()
        assert data["date"] == app_mod._utc_today()
        assert set(data.keys()) == {"date", "story", "pickOfDay", "packs"}
        story = data["story"]
        assert story["packId"] == "tech-pack"
        assert "Tech Pack" in story["title"]
        assert "Small web stories." in story["dek"]
        assert story["leadFeed"]["id"] == tech_feed["id"]
        assert story["leadArticle"]["id"] == "art-hub-tech"
        assert "readerHtml" not in story["leadArticle"]
        assert all(feed["id"] != city_feed["id"] for feed in story["feeds"])
        assert len(story["feeds"]) <= 8
        for feed in story["feeds"]:
            assert set(feed.keys()) == {
                "id",
                "title",
                "domain",
                "bio",
                "topics",
                "accentLight",
                "accentDark",
                "iconEndpoint",
            }

        pick = data["pickOfDay"]
        assert pick is not None
        assert set(pick.keys()) == {
            "id",
            "title",
            "domain",
            "bio",
            "topics",
            "accentLight",
            "accentDark",
            "iconEndpoint",
            "reasonLabel",
        }
        assert pick["reasonLabel"]
        assert "follower" not in first.text.lower()
        assert "editor" not in json.dumps(story).lower()
        assert [pack["id"] for pack in data["packs"]] == ["cities-pack", "tech-pack"]
        assert "readerHtml" not in first.text

        assert client.put(
            "/api/taste", json={"selectedTopics": ["urbanism"]}, headers=HEADERS
        ).status_code == 200
        city_data = client.get("/api/discovery").json()
        assert city_data["story"]["packId"] == "cities-pack"
        assert city_data["story"]["leadArticle"]["id"] == "art-hub-city"
        pick_before = city_data["pickOfDay"]
        assert pick_before is not None
        database.update_feed_metadata(city_feed["id"], {"status": "degraded"})
        degraded_pick = client.get("/api/discovery").json()["pickOfDay"]
        if degraded_pick is not None:
            assert degraded_pick["id"] != city_feed["id"]


def test_discovery_deck_exclusions_dismiss_undo_determinism_topics_and_latest_articles(
    tmp_path, monkeypatch
):
    with _client(tmp_path, monkeypatch) as client:
        _setup_admin(client)
        database = app_mod.app.state.db
        feeds = database.get_feeds()
        seeded_ids = [feed["id"] for feed in feeds[:5]]
        for idx, feed in enumerate(feeds[:5]):
            _seed_article(
                database,
                feed["id"],
                f"art-deck-{idx}",
                title=f"Deck Article {idx}",
                topics=feed["topics"],
                published_at=f"2026-12-1{idx}T10:00:00Z",
                hook_excerpt=f"Deck hook {idx}.",
                reader_html=f"<p>Secret reader body {idx}.</p>",
            )

        first = client.get("/api/discovery/deck")
        second = client.get("/api/discovery/deck")
        assert first.status_code == 200
        assert first.json() == second.json()
        data = first.json()
        assert data["date"] == app_mod._utc_today()
        items = data["items"]
        assert 0 < len(items) <= 12
        assert len({item["id"] for item in items}) == len(items)
        for item in items:
            assert set(item.keys()) == {
                "id",
                "title",
                "domain",
                "bio",
                "topics",
                "accentLight",
                "accentDark",
                "iconEndpoint",
                "reasonLabel",
                "latestArticle",
            }
            assert isinstance(item["reasonLabel"], str) and item["reasonLabel"]
            latest = item["latestArticle"]
            if latest is not None:
                assert set(latest.keys()) <= {
                    "id",
                    "feedId",
                    "title",
                    "hookExcerpt",
                    "estimatedReadMinutes",
                    "heroImage",
                    "publishedAt",
                    "isEvergreen",
                    "topics",
                }
                assert latest["feedId"] == item["id"]
                for required in ("id", "title", "hookExcerpt", "estimatedReadMinutes", "publishedAt", "isEvergreen", "topics"):
                    assert required in latest
                assert "readerHtml" not in json.dumps(latest)
        assert "readerHtml" not in first.text
        assert "follower" not in first.text.lower()

        # Dismiss the top deterministic item, verify exclusion, then undo.
        top_id = items[0]["id"]
        dismissed = client.post(
            "/api/discovery/deck/dismiss", json={"feedId": top_id}, headers=HEADERS
        )
        assert dismissed.status_code == 200
        assert dismissed.json() == {"ok": True}
        after_dismiss = client.get("/api/discovery/deck").json()["items"]
        assert all(item["id"] != top_id for item in after_dismiss)
        undo = client.delete(f"/api/discovery/deck/dismiss/{top_id}", headers=HEADERS)
        assert undo.status_code == 200
        assert undo.json() == {"ok": True}
        restored = client.get("/api/discovery/deck").json()["items"]
        assert [item["id"] for item in restored] == [item["id"] for item in items]
        assert client.post(
            "/api/discovery/deck/dismiss", json={"feedId": "ghost-feed"}, headers=HEADERS
        ).status_code == 404
        assert client.post(
            "/api/discovery/deck/dismiss", json={}, headers=HEADERS
        ).status_code == 400

        # Followed and muted feeds are excluded.
        follow_id = restored[0]["id"]
        mute_id = restored[1]["id"]
        assert client.put(
            "/api/taste",
            json={"followedFeedIds": [follow_id], "mutedFeedIds": [mute_id]},
            headers=HEADERS,
        ).status_code == 200
        excluded = client.get("/api/discovery/deck").json()["items"]
        excluded_ids = [item["id"] for item in excluded]
        assert follow_id not in excluded_ids
        assert mute_id not in excluded_ids

        # includeNew=0 excludes feeds with zero stored articles.
        assert client.put(
            "/api/taste",
            json={"followedFeedIds": [], "mutedFeedIds": []},
            headers=HEADERS,
        ).status_code == 200
        new_only = client.get("/api/discovery/deck?includeNew=0").json()["items"]
        assert {item["id"] for item in new_only} == set(seeded_ids)
        assert all(item["latestArticle"] is not None for item in new_only)
        assert any(
            item["latestArticle"]["title"].startswith("Deck Article")
            for item in new_only
        )

        # topicsOnly filters to feeds overlapping selected topics.
        assert client.put(
            "/api/taste",
            json={"selectedTopics": ["urbanism"]},
            headers=HEADERS,
        ).status_code == 200
        topics_only = client.get("/api/discovery/deck?topicsOnly=1").json()["items"]
        assert topics_only
        assert all("urbanism" in item["topics"] for item in topics_only)
        assert "readerHtml" not in json.dumps(topics_only)
        assert (
            client.get("/api/discovery/deck?boostIndependent=0").status_code == 200
        )


def test_new_spa_routes_serve_index(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        for path in (
            "/discover",
            "/discover/packs/small-web-selfhost",
            "/discover/deck",
            "/browse",
            "/library",
            "/library/highlights",
            "/library/liked",
            "/library/history",
            "/saved",
            "/saved/highlights",
            "/saved/continue",
            "/profile",
            "/settings",
            "/settings/reading",
            "/settings/feeds",
            "/settings/appearance",
            "/settings/profile",
            "/settings/data",
            "/settings/admin",
            "/blogs/kottke",
            "/feeds/kottke",
            "/feeds/kottke?stream=1",
            "/browse/packs/small-web-selfhost",
            "/browse/deck",
            "/u/alice",
        ):
            res = client.get(path)
            assert res.status_code == 200, path
            assert "text/html" in res.headers.get("content-type", "")
            assert 'id="app"' in res.text



def test_seed_packs_reference_valid_seed_feeds():
    seed_data = json.loads(config_mod.SEED_PATH.read_text(encoding="utf-8"))
    valid_ids = {blog["id"] for blog in seed_data["blogs"] if isinstance(blog, dict)}
    packs = packs_mod.load_packs(config_mod.SEED_PACKS_PATH)
    assert [pack["id"] for pack in packs] == [
        "small-web-selfhost",
        "quiet-cities-slow-travel",
        "field-notes-odd-histories",
    ]
    topic_ids = {topic["id"] for topic in seed_data["topics"] if isinstance(topic, dict)}
    for pack in packs:
        assert pack["title"]
        assert pack["description"]
        assert pack["topics"]
        assert set(pack["topics"]) <= topic_ids, pack["id"]
        assert 6 <= len(pack["feedIds"]) <= 12
        assert set(pack["feedIds"]) <= valid_ids, pack["id"]


def test_reader_can_unfollow_private_reader_without_enumeration(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        _setup_admin(client)
        _create_user(client, "private-reader", "private-password-123")
        _logout(client)
        _login(client, "private-reader", "private-password-123")
        assert client.patch(
            "/api/auth/profile", json={"publicProfile": True}, headers=HEADERS
        ).status_code == 200
        _logout(client)
        _login(client, "admin")
        assert client.post(
            "/api/readers/private-reader/follow", json={}, headers=HEADERS
        ).status_code == 200
        _logout(client)
        _login(client, "private-reader", "private-password-123")
        assert client.patch(
            "/api/auth/profile", json={"publicProfile": False}, headers=HEADERS
        ).status_code == 200
        _logout(client)
        _login(client, "admin")
        assert client.post(
            "/api/readers/private-reader/follow", json={}, headers=HEADERS
        ).status_code == 404
        assert client.delete(
            "/api/readers/private-reader/follow", headers=HEADERS
        ).status_code == 200
        # After cleanup, private follow/unfollow both look missing.
        assert client.delete(
            "/api/readers/private-reader/follow", headers=HEADERS
        ).status_code == 404


def test_readers_following_lists_minimal_safe_profiles_even_if_later_private(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        assert client.get("/api/readers/following").status_code == 401
        _setup_admin(client)
        _create_user(client, "alice", "alice-password-123", display_name="Alice")
        _logout(client)
        _login(client, "alice", "alice-password-123")
        assert client.patch(
            "/api/auth/profile",
            json={"publicProfile": True, "bio": "Writes about streets."},
            headers=HEADERS,
        ).status_code == 200
        _logout(client)
        _login(client, "admin")
        assert client.get("/api/readers/following").json() == {"readers": []}
        assert client.post(
            "/api/readers/alice/follow", json={}, headers=HEADERS
        ).status_code == 200
        following = client.get("/api/readers/following")
        assert following.status_code == 200
        readers = following.json()["readers"]
        assert len(readers) == 1
        assert set(readers[0].keys()) == {"username", "displayName", "bio", "createdAt"}
        assert readers[0]["username"] == "alice"
        assert readers[0]["displayName"] == "Alice"
        assert readers[0]["bio"] == "Writes about streets."
        assert "follower" not in following.text.lower()

        # A followed reader who later makes their profile private stays reachable
        # with only these minimal display fields (no follower counts/private data).
        _logout(client)
        _login(client, "alice", "alice-password-123")
        assert client.patch(
            "/api/auth/profile", json={"publicProfile": False}, headers=HEADERS
        ).status_code == 200
        _logout(client)
        _login(client, "admin")
        readers_private = client.get("/api/readers/following").json()["readers"]
        assert [r["username"] for r in readers_private] == ["alice"]
        assert set(readers_private[0].keys()) == {"username", "displayName", "bio", "createdAt"}

        assert client.delete("/api/readers/alice/follow", headers=HEADERS).status_code == 200
        assert client.get("/api/readers/following").json() == {"readers": []}


def test_discovery_deck_boost_independent_uses_small_web_pack_subset(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        _setup_admin(client)
        database = app_mod.app.state.db
        existing_ids = [feed["id"] for feed in database.get_feeds(user_id=1)]
        for feed_id, quality in (("feed-boost-a", 1.0), ("feed-boost-b", 0.7)):
            database.upsert_feed(
                {
                    "id": feed_id,
                    "title": feed_id,
                    "domain": f"{feed_id}.example",
                    "feedUrl": f"https://{feed_id}.example/feed.xml",
                    "siteUrl": f"https://{feed_id}.example",
                    "ownerUserId": 1,
                    "sourceTier": "imported",
                    "topics": ["indie-tech"],
                    "qualityScore": quality,
                    "status": "active",
                }
            )
        packs_path = _write_packs(
            tmp_path / "boost-packs.json",
            [
                {
                    "id": "small-web-selfhost",
                    "title": "Small Web & Self-hosting",
                    "description": "Small web blogs.",
                    "topics": ["indie-tech"],
                    "feedIds": ["feed-boost-b"],
                }
            ],
        )
        monkeypatch.setattr(app_mod.config, "SEED_PACKS_PATH", packs_path)
        assert client.put(
            "/api/taste",
            json={"mutedFeedIds": existing_ids, "followedFeedIds": []},
            headers=HEADERS,
        ).status_code == 200

        baseline = client.get("/api/discovery/deck?boostIndependent=0").json()["items"]
        assert [item["id"] for item in baseline] == ["feed-boost-a", "feed-boost-b"]
        boosted = client.get("/api/discovery/deck?boostIndependent=1").json()["items"]
        assert [item["id"] for item in boosted] == ["feed-boost-b", "feed-boost-a"]
        default = client.get("/api/discovery/deck").json()["items"]
        assert [item["id"] for item in default] == [item["id"] for item in boosted]
        repeat = client.get("/api/discovery/deck?boostIndependent=1").json()["items"]
        assert [item["id"] for item in repeat] == [item["id"] for item in boosted]


def test_ia_spa_routes_and_aliases_serve_index(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch) as client:
        for path in (
            "/discover",
            "/library",
            "/library/saved",
            "/library/highlights",
            "/library/liked",
            "/library/history",
            "/settings",
            "/settings/reading",
            "/settings/feeds",
            "/settings/appearance",
            "/settings/profile",
            "/settings/data",
            "/settings/admin",
            "/blogs/kottke",
            "/browse",
            "/discover/packs/small-web-selfhost",
            "/discover/deck",
            "/saved",
            "/saved/highlights",
            "/saved/continue",
            "/profile",
            "/feeds/kottke",
            "/feeds/kottke?stream=1",
        ):
            res = client.get(path)
            assert res.status_code == 200, path
            assert "text/html" in res.headers.get("content-type", "")
            assert 'id="app"' in res.text
        api = client.get("/api/discovery")
        assert api.status_code in (200, 401)
        assert api.headers.get("content-type", "").startswith("application/json")
