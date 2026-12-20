import json
import sqlite3

import pytest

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
    database.mutate_taste(user["id"], lambda _conn, _stored: {"selectedTopics": ["indie-tech"], "marker": "kept"})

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


def test_failed_migration_rolls_back_and_retries_with_backup(tmp_path, monkeypatch):
    db_path = tmp_path / "rollback.db"
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(db_mod._SCHEMA_SQL)
        conn.execute("PRAGMA user_version = 1")
        conn.execute(
            """
            INSERT INTO feeds (
                id, title, domain, feed_url, site_url, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "feed-rollback",
                "Rollback Blog",
                "rollback.example",
                "https://rollback.example/feed.xml",
                "https://rollback.example",
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z",
            ),
        )
        conn.commit()
    finally:
        conn.close()

    real_migrations = db_mod._MIGRATIONS
    broken = (
        (1, db_mod._SCHEMA_SQL),
        (
            2,
            db_mod._MIGRATION_2_SQL
            + "\nALTER TABLE feeds ADD COLUMN owner_user_id INTEGER;",
        ),
    )
    monkeypatch.setattr(db_mod, "_MIGRATIONS", broken)
    database = db_mod.Database(db_path)
    with pytest.raises(sqlite3.OperationalError):
        database.migrate()
    assert database.get_schema_version() == 1
    with sqlite3.connect(db_path) as check:
        assert check.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'"
        ).fetchone() is None
    backup_path = tmp_path / "rollback.db.v1.bak"
    assert backup_path.exists()
    with sqlite3.connect(backup_path) as backup:
        assert backup.execute("PRAGMA user_version").fetchone()[0] == 1
        assert backup.execute("SELECT title FROM feeds WHERE id='feed-rollback'").fetchone()[0] == "Rollback Blog"

    monkeypatch.setattr(db_mod, "_MIGRATIONS", real_migrations)
    assert database.migrate() == db_mod.SCHEMA_VERSION
    assert database.get_feed("feed-rollback")["title"] == "Rollback Blog"


def test_migration_9_recovers_active_backfill_rows(tmp_path, monkeypatch):
    db_path = tmp_path / "backfill-migration.db"
    database = db_mod.Database(db_path)
    real_migrations = db_mod._MIGRATIONS
    monkeypatch.setattr(db_mod, "_MIGRATIONS", real_migrations[:8])
    database.init_and_seed(tmp_path / "missing-seed.json")
    feed = database.upsert_feed(
        {
            "id": "feed-bf-mig",
            "title": "Backfill",
            "domain": "bf.example",
            "feedUrl": "https://bf.example/feed.xml",
            "siteUrl": "https://bf.example",
            "topics": ["indie-tech"],
        }
    )
    with database._connect() as conn:
        conn.execute(
            """
            INSERT INTO backfill_runs (
                feed_id, source_url, status, cursor, items_seen, items_added,
                max_items, error, started_at, updated_at, completed_at
            ) VALUES (?, ?, 'running', '', 0, 0, 20, '', ?, ?, NULL)
            """,
            (feed["id"], "https://bf.example/sitemap.xml", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"),
        )
    assert database.get_schema_version() == 8
    monkeypatch.setattr(db_mod, "_MIGRATIONS", real_migrations)
    database.init_and_seed(tmp_path / "missing-seed.json")
    assert database.get_schema_version() == db_mod.SCHEMA_VERSION
    runs = database.list_backfill_runs(feed["id"])
    assert runs[0]["status"] == "failed"
    assert runs[0]["completedAt"]
    assert "Interrupted by restart" in runs[0]["error"]
    # The partial unique index allows a new active run after recovery.
    active = database.create_backfill_run(feed["id"], "https://bf.example/sitemap.xml", 5)
    with pytest.raises(ValueError):
        database.create_backfill_run(feed["id"], "https://bf.example/sitemap.xml", 5)
    database.update_backfill_run(active["id"], status="completed")
    database.create_backfill_run(feed["id"], "https://bf.example/sitemap.xml", 5)


def test_migrations_fall_back_when_sqlite_lacks_fts5(tmp_path, monkeypatch):
    real_connect = sqlite3.connect

    class NoFts5Connection(sqlite3.Connection):
        def executescript(self, script):
            if "using fts5" in script.lower():
                raise sqlite3.OperationalError("no such module: fts5")
            return super().executescript(script)

    def connect_no_fts5(*args, **kwargs):
        return real_connect(*args, factory=NoFts5Connection, **kwargs)

    monkeypatch.setattr(db_mod.sqlite3, "connect", connect_no_fts5)
    database = db_mod.Database(tmp_path / "no-fts5.db")
    database.init_and_seed(tmp_path / "missing-seed.json")
    assert database.get_schema_version() == db_mod.SCHEMA_VERSION
    with database._connect() as conn:
        fts = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='articles_fts'"
        ).fetchone()
        column = conn.execute("PRAGMA table_info(articles)").fetchall()
    assert fts is None
    assert "search_text" in {row[1] for row in column}

    feed = database.upsert_feed(
        {
            "id": "feed-nofts",
            "title": "No FTS",
            "domain": "nofts.example",
            "feedUrl": "https://nofts.example/feed.xml",
            "siteUrl": "https://nofts.example",
            "topics": ["indie-tech"],
        }
    )
    database.upsert_article(
        {
            "id": "art-nofts",
            "feedId": feed["id"],
            "externalId": "nofts-1",
            "canonicalUrl": "https://nofts.example/post",
            "title": "Plain Title",
            "publishedAt": "2026-01-01T00:00:00Z",
            "ingestedAt": "2026-01-01T00:00:00Z",
            "readerHtml": "<p>Unindexed green marmalade text.</p>",
        }
    )
    assert [item["id"] for item in database.search_articles("marmalade")] == ["art-nofts"]


def test_migration_12_keeps_existing_saved_rows_and_drops_article_cascade(tmp_path, monkeypatch):
    db_path = tmp_path / "saved-migration.db"
    database = db_mod.Database(db_path)
    real_migrations = db_mod._MIGRATIONS
    monkeypatch.setattr(db_mod, "_MIGRATIONS", real_migrations[:11])
    database.init_and_seed(tmp_path / "missing-seed.json")
    assert database.get_schema_version() == 11
    user = database.create_user("admin", "hash-value", is_admin=True)
    feed = database.upsert_feed(
        {
            "id": "feed-saved-migration",
            "title": "Saved Feed",
            "domain": "saved.example",
            "feedUrl": "https://saved.example/feed.xml",
            "siteUrl": "https://saved.example",
            "topics": ["indie-tech"],
        }
    )
    database.upsert_article(
        {
            "id": "art-saved-migration",
            "feedId": feed["id"],
            "externalId": "saved-migration",
            "canonicalUrl": "https://saved.example/post",
            "title": "Kept Snapshot",
            "publishedAt": "2026-01-01T00:00:00Z",
            "ingestedAt": "2026-01-01T00:00:00Z",
            "blocks": [{"type": "paragraph", "text": "Kept body."}],
            "readerHtml": "<p>Kept body.</p>",
        }
    )
    with database._connect() as conn:
        database._save_article_in_conn(conn, user["id"], "art-saved-migration", "2026-01-02T00:00:00Z")

    monkeypatch.setattr(db_mod, "_MIGRATIONS", real_migrations)
    assert database.migrate() == db_mod.SCHEMA_VERSION
    rows = database.get_saved_rows(user["id"])
    assert [row["articleId"] for row in rows] == ["art-saved-migration"]
    assert rows[0]["snapshot"]["title"] == "Kept Snapshot"
    with database._connect() as conn:
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("DELETE FROM articles WHERE id = 'art-saved-migration'")
    assert [row["articleId"] for row in database.get_saved_rows(user["id"])] == [
        "art-saved-migration"
    ]


def test_migration_13_adds_profile_social_and_discovery_schema_with_legacy_defaults(tmp_path, monkeypatch):
    db_path = tmp_path / "social-migration.db"
    database = db_mod.Database(db_path)
    real_migrations = db_mod._MIGRATIONS
    monkeypatch.setattr(db_mod, "_MIGRATIONS", real_migrations[:12])
    database.init_and_seed(tmp_path / "missing-seed.json")
    assert database.get_schema_version() == 12
    legacy = database.create_user("legacy", "hash-value")
    with database._connect() as conn:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(users)")}
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        }
    assert "bio" not in columns
    assert "user_follows" not in tables
    assert "discovery_dismissals" not in tables

    monkeypatch.setattr(db_mod, "_MIGRATIONS", real_migrations)
    assert database.migrate() == db_mod.SCHEMA_VERSION == 15
    migrated = database.get_user(legacy["id"])
    assert migrated["bio"] == ""
    assert migrated["website"] == ""
    assert migrated["publicProfile"] is False
    assert migrated["showSaved"] is True
    assert migrated["showHighlights"] is True
    assert migrated["showFollowing"] is True
    assert migrated["createdAt"]
    assert "passwordHash" not in migrated
    assert "password" not in str(migrated).lower()

    other = database.create_user("other", "hash-value-2")
    database.follow_user(migrated["id"], other["id"])
    assert database.is_following(migrated["id"], other["id"]) is True
    database.dismiss_discovery_feed(migrated["id"], "feed-example")
    assert database.list_dismissed_feed_ids(migrated["id"]) == ["feed-example"]
    assert database.list_public_readers() == []
    database.update_user_profile(migrated["id"], {"publicProfile": True})
    assert [r["username"] for r in database.list_public_readers()] == ["legacy"]
    database.delete_user(other["id"])
    assert database.is_following(migrated["id"], other["id"]) is False
    database.delete_user(migrated["id"])
    assert database.list_dismissed_feed_ids(migrated["id"]) == []
