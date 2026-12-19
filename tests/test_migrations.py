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
