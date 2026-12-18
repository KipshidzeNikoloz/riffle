import json
import sqlite3

from backend import db as db_mod


def test_fresh_database_applies_migrations_idempotently(tmp_path):
    db_path = tmp_path / "fresh.db"
    database = db_mod.Database(db_path)
    assert database.get_schema_version() == 0

    database.init_and_seed(tmp_path / "missing-seed.json")
    assert database.get_schema_version() == db_mod.SCHEMA_VERSION
    assert db_mod.SCHEMA_VERSION >= 2

    feed = database.upsert_feed(
        {
            "id": "feed-test",
            "title": "Test Feed",
            "domain": "example.org",
            "feedUrl": "https://example.org/feed.xml",
            "siteUrl": "https://example.org",
            "topics": ["indie-tech"],
        }
    )
    user = database.create_user("admin", "hash-value", is_admin=True)
    database.save_taste(user["id"], {"selectedTopics": ["indie-tech"], "marker": "kept"})

    # Second migration run must be a no-op and keep existing data.
    assert database.migrate() == db_mod.SCHEMA_VERSION
    assert database.get_feed(feed["id"])["title"] == "Test Feed"
    assert database.get_taste(user["id"])["marker"] == "kept"


def test_legacy_unversioned_database_migrates_and_adopts_singleton_data(tmp_path):
    db_path = tmp_path / "legacy.db"
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(db_mod._SCHEMA_SQL)
        conn.execute("PRAGMA user_version = 0")
        conn.execute(
            """
            INSERT INTO feeds (
                id, title, domain, feed_url, site_url, topics_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "feed-legacy",
                "Legacy Blog",
                "legacy.example",
                "https://legacy.example/feed.xml",
                "https://legacy.example",
                json.dumps(["weird-history"]),
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z",
            ),
        )
        conn.execute(
            """
            INSERT INTO feeds (
                id, title, domain, feed_url, site_url, source_tier, topics_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "feed-imported",
                "Imported Blog",
                "imported.example",
                "https://imported.example/feed.xml",
                "https://imported.example",
                "imported",
                json.dumps([]),
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z",
            ),
        )
        conn.execute(
            """
            INSERT INTO articles (
                id, feed_id, canonical_url, title, published_at, ingested_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                "art-legacy",
                "feed-legacy",
                "https://legacy.example/post",
                "Legacy Post",
                "2026-01-02T00:00:00Z",
                "2026-01-02T00:00:00Z",
            ),
        )
        conn.execute(
            "INSERT INTO taste_state (id, state_json, updated_at) VALUES (1, ?, ?)",
            (
                json.dumps({"selectedTopics": ["weird-history"], "custom": 42}),
                "2026-01-01T00:00:00Z",
            ),
        )
        conn.execute(
            "INSERT INTO saved_items (article_id, saved_at, snapshot_json) VALUES (?, ?, ?)",
            (
                "art-legacy",
                "2026-01-03T00:00:00Z",
                json.dumps({"title": "Legacy Post"}),
            ),
        )
        conn.commit()
    finally:
        conn.close()

    database = db_mod.Database(db_path)
    assert database.get_schema_version() == 0

    database.init_and_seed(tmp_path / "missing-seed.json")
    assert database.get_schema_version() == db_mod.SCHEMA_VERSION
    assert database.get_feed("feed-legacy")["title"] == "Legacy Blog"
    assert database.get_article("art-legacy")["title"] == "Legacy Post"

    admin = database.create_user("admin", "hash-value", is_admin=True)
    assert database.adopt_legacy_data(admin["id"]) is True
    assert database.get_taste(admin["id"])["custom"] == 42
    assert database.get_saved_ids(admin["id"]) == ["art-legacy"]
    assert database.get_feed("feed-imported")["ownerUserId"] == admin["id"]

    # Re-running migrations/adoption is idempotent and does not duplicate saved rows.
    database.init_and_seed(tmp_path / "missing-seed.json")
    assert database.get_schema_version() == db_mod.SCHEMA_VERSION
    assert database.get_saved_ids(admin["id"]) == ["art-legacy"]
    assert database.adopt_legacy_data(admin["id"]) is False
