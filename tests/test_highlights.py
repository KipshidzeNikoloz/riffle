from starlette.testclient import TestClient

from backend import app as app_mod


def _configure(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")


def _seed_article(database):
    feed = database.get_feeds()[0]
    for idx in (1, 2):
        database.upsert_article(
            {
                "id": f"art-hl-{idx}",
                "feedId": feed["id"],
                "externalId": f"hl-{idx}",
                "canonicalUrl": f"https://example.org/hl-{idx}",
                "title": f"Highlight Test {idx}",
                "author": "Author",
                "publishedAt": "2026-12-16T10:00:00Z",
                "wordCount": 200,
                "estimatedReadMinutes": 2,
                "topics": feed["topics"],
                "isEvergreen": True,
            }
        )
    return feed


def test_highlights_create_list_duplicate_delete_and_autosave(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        assert client.get("/api/highlights").status_code == 401
        headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
        setup = client.post(
            "/api/auth/setup",
            json={"username": "admin", "password": "test-password-123"},
            headers=headers,
        )
        assert setup.status_code == 200
        _seed_article(app_mod.app.state.db)

        created = client.post(
            "/api/highlights",
            json={
                "articleId": "art-hl-1",
                "quote": "The quiet sentence that mattered.",
                "prefix": "Before it, ",
                "suffix": " After it.",
                "note": "Return to this.",
            },
            headers=headers,
        )
        assert created.status_code == 201
        highlight = created.json()["highlight"]
        assert highlight["articleId"] == "art-hl-1"
        assert highlight["quote"] == "The quiet sentence that mattered."
        assert highlight["prefix"] == "Before it, "
        assert highlight["suffix"] == " After it."
        assert highlight["note"] == "Return to this."

        # Creating a highlight atomically saves the article.
        saved = client.get("/api/saved").json()["items"]
        assert [item["id"] for item in saved] == ["art-hl-1"]

        # Duplicate quote+context returns the same highlight instead of adding one.
        duplicate = client.post(
            "/api/highlights",
            json={
                "articleId": "art-hl-1",
                "quote": "The quiet sentence that mattered.",
                "prefix": "Before it, ",
                "suffix": " After it.",
            },
            headers=headers,
        )
        assert duplicate.status_code == 201
        assert duplicate.json()["highlight"]["id"] == highlight["id"]

        second = client.post(
            "/api/highlights",
            json={"articleId": "art-hl-2", "quote": "Another marked line."},
            headers=headers,
        )
        assert second.status_code == 201
        assert second.json()["highlight"]["articleId"] == "art-hl-2"
        assert sorted(item["id"] for item in client.get("/api/saved").json()["items"]) == [
            "art-hl-1",
            "art-hl-2",
        ]

        listed = client.get("/api/highlights").json()["items"]
        assert len(listed) == 2
        assert {item["articleTitle"] for item in listed} == {
            "Highlight Test 1",
            "Highlight Test 2",
        }
        by_article = client.get("/api/highlights?articleId=art-hl-1").json()["items"]
        assert len(by_article) == 1
        assert by_article[0]["id"] == highlight["id"]

        # Validation and missing records.
        assert (
            client.post(
                "/api/highlights", json={"articleId": "art-hl-1", "quote": "  "}, headers=headers
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/highlights", json={"quote": "No article"}, headers=headers
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/highlights",
                json={"articleId": "missing", "quote": "No article"},
                headers=headers,
            ).status_code
            == 404
        )
        assert (
            client.post(
                "/api/highlights",
                json={"articleId": "art-hl-1", "quote": "x", "note": 5},
                headers=headers,
            ).status_code
            == 400
        )

        deleted = client.delete(f"/api/highlights/{highlight['id']}", headers=headers)
        assert deleted.status_code == 200
        assert client.delete(f"/api/highlights/{highlight['id']}", headers=headers).status_code == 404
        assert len(client.get("/api/highlights").json()["items"]) == 1


def test_highlights_are_isolated_per_user(tmp_path, monkeypatch):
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
        _seed_article(app_mod.app.state.db)
        admin_hl = client.post(
            "/api/highlights",
            json={"articleId": "art-hl-1", "quote": "Admin quote."},
            headers=headers,
        ).json()["highlight"]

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
        assert client.get("/api/highlights").json()["items"] == []
        assert client.get("/api/saved").json()["items"] == []
        assert client.delete(f"/api/highlights/{admin_hl['id']}", headers=headers).status_code == 404

        bob_hl = client.post(
            "/api/highlights",
            json={"articleId": "art-hl-1", "quote": "Bob quote."},
            headers=headers,
        ).json()["highlight"]
        assert bob_hl["id"] != admin_hl["id"]
        assert [item["id"] for item in client.get("/api/highlights").json()["items"]] == [
            bob_hl["id"]
        ]


def test_highlight_block_id_and_note_update_isolation(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
        assert client.post("/api/auth/setup", json={"username": "admin", "password": "test-password-123"}, headers=headers).status_code == 200
        _seed_article(app_mod.app.state.db)
        created = client.post(
            "/api/highlights",
            json={
                "articleId": "art-hl-1",
                "quote": "Block anchored quote.",
                "blockId": "blk-4-abcdef1234",
            },
            headers=headers,
        )
        assert created.status_code == 201
        highlight = created.json()["highlight"]
        assert highlight["blockId"] == "blk-4-abcdef1234"
        assert highlight["note"] == ""

        updated = client.patch(
            f"/api/highlights/{highlight['id']}",
            json={"note": "  Remember this idea.  "},
            headers=headers,
        )
        assert updated.status_code == 200
        assert updated.json()["highlight"]["note"] == "Remember this idea."
        assert updated.json()["highlight"]["blockId"] == "blk-4-abcdef1234"
        cleared = client.patch(f"/api/highlights/{highlight['id']}", json={"note": ""}, headers=headers)
        assert cleared.json()["highlight"]["note"] == ""
        assert client.patch(f"/api/highlights/{highlight['id']}", json={"note": None}, headers=headers).json()["highlight"]["note"] == ""
        assert client.patch(f"/api/highlights/{highlight['id']}", json={}, headers=headers).status_code == 400
        assert client.patch(f"/api/highlights/{highlight['id']}", json={"note": 5}, headers=headers).status_code == 400
        assert client.patch(f"/api/highlights/{highlight['id']}", json={"note": "x" * 1001}, headers=headers).status_code == 400
        assert client.post("/api/highlights", json={"articleId": "art-hl-1", "quote": "q", "blockId": 3}, headers=headers).status_code == 400

        assert client.post("/api/users", json={"username": "bob", "password": "bob-password-123"}, headers=headers).status_code == 201
        client.post("/api/auth/logout", json={}, headers=headers)
        assert client.post("/api/auth/login", json={"username": "bob", "password": "bob-password-123"}, headers=headers).status_code == 200
        assert client.patch(f"/api/highlights/{highlight['id']}", json={"note": "hacked"}, headers=headers).status_code == 404
