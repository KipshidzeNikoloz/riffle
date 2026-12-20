"""SQLite WAL persistence layer for Riffle."""

from __future__ import annotations

import hashlib
import html
import json
import logging
import os
import re
import secrets
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator

from . import config
from .ranking import _merge_taste, default_taste

logger = logging.getLogger(__name__)

_SYNC_RUN_RETENTION_ENV = "RIFFLE_SYNC_RUN_RETENTION"
_DEFAULT_SYNC_RUN_RETENTION = 200
_ARTICLE_RETENTION_ENV = "RIFFLE_ARTICLE_RETENTION_DAYS"

_ARTICLE_COLUMNS = """
    a.id, a.feed_id, a.external_id, a.canonical_url, a.title, a.author,
    a.published_at, a.ingested_at, a.word_count, a.estimated_read_minutes,
    a.is_evergreen, a.language, a.topics_json, a.hero_archetype,
    a.hero_image_json, a.code_preview_json, a.hook_excerpt, a.carousel_mode,
    a.quality_score, a.blocks_json, a.slides_json, a.reader_html,
    a.outbound_urls_json
"""
_ARTICLE_COLUMNS_NO_READER = """
    a.id, a.feed_id, a.external_id, a.canonical_url, a.title, a.author,
    a.published_at, a.ingested_at, a.word_count, a.estimated_read_minutes,
    a.is_evergreen, a.language, a.topics_json, a.hero_archetype,
    a.hero_image_json, a.code_preview_json, a.hook_excerpt, a.carousel_mode,
    a.quality_score, a.blocks_json, a.slides_json, a.outbound_urls_json
"""

RETIRED_FEED_IDS: tuple[str, ...] = (
    "solar-circuit",
    "quiet-streets",
    "margin-notes",
    "plain-packet",
    "salt-and-iron",
    "reel-archive",
    "odd-almanac",
    "design-grid",
    "pine-fieldnotes",
    "tiny-arcade",
)

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS feeds (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    domain TEXT NOT NULL,
    feed_url TEXT NOT NULL UNIQUE,
    site_url TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    bio TEXT NOT NULL DEFAULT '',
    accent_light TEXT NOT NULL DEFAULT '#A33E1E',
    accent_dark TEXT NOT NULL DEFAULT '#E2835F',
    typography_style TEXT NOT NULL DEFAULT 'editorial',
    topics_json TEXT NOT NULL DEFAULT '[]',
    posts_per_week_avg REAL NOT NULL DEFAULT 1.0,
    source_tier TEXT NOT NULL DEFAULT 'curated',
    quality_score REAL NOT NULL DEFAULT 0.9,
    is_full_text INTEGER NOT NULL DEFAULT 1,
    etag TEXT,
    last_modified TEXT,
    last_fetched_at TEXT,
    next_fetch_at TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS articles (
    id TEXT PRIMARY KEY,
    feed_id TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
    external_id TEXT NOT NULL DEFAULT '',
    canonical_url TEXT NOT NULL,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    published_at TEXT NOT NULL,
    ingested_at TEXT NOT NULL,
    word_count INTEGER NOT NULL DEFAULT 0,
    estimated_read_minutes INTEGER NOT NULL DEFAULT 1,
    is_evergreen INTEGER NOT NULL DEFAULT 0,
    language TEXT NOT NULL DEFAULT 'en',
    topics_json TEXT NOT NULL DEFAULT '[]',
    hero_archetype TEXT NOT NULL DEFAULT 'typographic-poster',
    hero_image_json TEXT,
    code_preview_json TEXT,
    hook_excerpt TEXT NOT NULL DEFAULT '',
    carousel_mode TEXT NOT NULL DEFAULT 'complete',
    quality_score REAL NOT NULL DEFAULT 0.85,
    blocks_json TEXT NOT NULL DEFAULT '[]',
    slides_json TEXT NOT NULL DEFAULT '[]',
    reader_html TEXT NOT NULL DEFAULT '',
    outbound_urls_json TEXT NOT NULL DEFAULT '[]',
    UNIQUE(feed_id, canonical_url)
);

CREATE INDEX IF NOT EXISTS idx_articles_feed_id ON articles(feed_id);
CREATE INDEX IF NOT EXISTS idx_articles_published_at ON articles(published_at DESC);

CREATE TABLE IF NOT EXISTS blogroll_edges (
    from_feed_id TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
    to_feed_id TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
    edge_type TEXT NOT NULL DEFAULT 'blogroll-page',
    weight INTEGER NOT NULL DEFAULT 1,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY (from_feed_id, to_feed_id, edge_type)
);

CREATE TABLE IF NOT EXISTS taste_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    state_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS saved_items (
    article_id TEXT PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
    saved_at TEXT NOT NULL,
    snapshot_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS sync_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL DEFAULT 'deck-refresh',
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    feeds_total INTEGER NOT NULL DEFAULT 0,
    feeds_succeeded INTEGER NOT NULL DEFAULT 0,
    feeds_failed INTEGER NOT NULL DEFAULT 0,
    articles_added INTEGER NOT NULL DEFAULT 0,
    notes TEXT
);
"""


_MIGRATION_2_SQL = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

CREATE TABLE IF NOT EXISTS user_taste_state (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    state_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_saved_items (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
    saved_at TEXT NOT NULL,
    snapshot_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (user_id, article_id)
);

CREATE INDEX IF NOT EXISTS idx_user_saved_user_saved_at ON user_saved_items(user_id, saved_at DESC);

CREATE TABLE IF NOT EXISTS auth_attempts (
    key TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    first_attempt_at TEXT NOT NULL,
    locked_until TEXT
);

ALTER TABLE feeds ADD COLUMN owner_user_id INTEGER;
"""

_MIGRATION_3_SQL = """
CREATE TABLE IF NOT EXISTS highlights (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
    quote TEXT NOT NULL,
    prefix TEXT NOT NULL DEFAULT '',
    suffix TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_highlights_user_created ON highlights(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_highlights_user_article ON highlights(user_id, article_id);
"""

_MIGRATION_4_SQL = """
ALTER TABLE feeds ADD COLUMN last_error TEXT NOT NULL DEFAULT '';
"""

_MIGRATION_5_SQL = """
CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
    article_id UNINDEXED,
    title,
    hook_excerpt,
    author,
    blog_title,
    blog_domain,
    topics,
    body,
    tokenize = 'unicode61'
);

CREATE TRIGGER IF NOT EXISTS articles_fts_ai AFTER INSERT ON articles BEGIN
    INSERT INTO articles_fts (
        article_id, title, hook_excerpt, author, blog_title, blog_domain, topics, body
    )
    SELECT
        NEW.id, COALESCE(NEW.title, ''), COALESCE(NEW.hook_excerpt, ''),
        COALESCE(NEW.author, ''), COALESCE(f.title, ''), COALESCE(f.domain, ''),
        COALESCE(NEW.topics_json, ''), COALESCE(NEW.reader_html, '')
    FROM feeds f WHERE f.id = NEW.feed_id;
END;

CREATE TRIGGER IF NOT EXISTS articles_fts_ad AFTER DELETE ON articles BEGIN
    DELETE FROM articles_fts WHERE article_id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS articles_fts_au
AFTER UPDATE OF title, hook_excerpt, author, topics_json, reader_html, feed_id ON articles BEGIN
    DELETE FROM articles_fts WHERE article_id = OLD.id;
    INSERT INTO articles_fts (
        article_id, title, hook_excerpt, author, blog_title, blog_domain, topics, body
    )
    SELECT
        NEW.id, COALESCE(NEW.title, ''), COALESCE(NEW.hook_excerpt, ''),
        COALESCE(NEW.author, ''), COALESCE(f.title, ''), COALESCE(f.domain, ''),
        COALESCE(NEW.topics_json, ''), COALESCE(NEW.reader_html, '')
    FROM feeds f WHERE f.id = NEW.feed_id;
END;

INSERT INTO articles_fts (
    article_id, title, hook_excerpt, author, blog_title, blog_domain, topics, body
)
SELECT
    a.id, COALESCE(a.title, ''), COALESCE(a.hook_excerpt, ''),
    COALESCE(a.author, ''), COALESCE(f.title, ''), COALESCE(f.domain, ''),
    COALESCE(a.topics_json, ''), COALESCE(a.reader_html, '')
FROM articles a
LEFT JOIN feeds f ON f.id = a.feed_id;
"""

_MIGRATION_6_SQL = """
CREATE TABLE IF NOT EXISTS backfill_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feed_id TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
    source_url TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    cursor TEXT NOT NULL DEFAULT '',
    items_seen INTEGER NOT NULL DEFAULT 0,
    items_added INTEGER NOT NULL DEFAULT 0,
    max_items INTEGER NOT NULL DEFAULT 20,
    error TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_backfill_runs_feed_id ON backfill_runs(feed_id, id DESC);
"""

_MIGRATION_7_SQL = """
ALTER TABLE highlights ADD COLUMN block_id TEXT NOT NULL DEFAULT '';
"""

_MIGRATION_8_SQL = """
DROP TRIGGER IF EXISTS articles_fts_ai;
DROP TRIGGER IF EXISTS articles_fts_au;
DROP TRIGGER IF EXISTS articles_fts_ad;
ALTER TABLE feeds RENAME TO feeds_v7;
CREATE TABLE feeds (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    domain TEXT NOT NULL,
    feed_url TEXT NOT NULL,
    site_url TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    bio TEXT NOT NULL DEFAULT '',
    accent_light TEXT NOT NULL DEFAULT '#A33E1E',
    accent_dark TEXT NOT NULL DEFAULT '#E2835F',
    typography_style TEXT NOT NULL DEFAULT 'editorial',
    topics_json TEXT NOT NULL DEFAULT '[]',
    posts_per_week_avg REAL NOT NULL DEFAULT 1.0,
    source_tier TEXT NOT NULL DEFAULT 'curated',
    quality_score REAL NOT NULL DEFAULT 0.9,
    is_full_text INTEGER NOT NULL DEFAULT 1,
    etag TEXT,
    last_modified TEXT,
    last_fetched_at TEXT,
    next_fetch_at TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    owner_user_id INTEGER
);
INSERT INTO feeds (
    id, title, domain, feed_url, site_url, author, bio,
    accent_light, accent_dark, typography_style, topics_json,
    posts_per_week_avg, source_tier, quality_score, is_full_text,
    etag, last_modified, last_fetched_at, next_fetch_at,
    consecutive_failures, last_error, status, created_at, updated_at, owner_user_id
)
SELECT
    id, title, domain, feed_url, site_url, author, bio,
    accent_light, accent_dark, typography_style, topics_json,
    posts_per_week_avg, source_tier, quality_score, is_full_text,
    etag, last_modified, last_fetched_at, next_fetch_at,
    consecutive_failures, last_error, status, created_at, updated_at, owner_user_id
FROM feeds_v7;
DROP TABLE feeds_v7;
CREATE UNIQUE INDEX idx_feeds_owner_feed_url ON feeds(COALESCE(owner_user_id, 0), feed_url);
CREATE INDEX idx_feeds_status_next_fetch ON feeds(status, next_fetch_at);
CREATE TRIGGER IF NOT EXISTS articles_fts_ai AFTER INSERT ON articles BEGIN
    INSERT INTO articles_fts (
        article_id, title, hook_excerpt, author, blog_title, blog_domain, topics, body
    )
    SELECT
        NEW.id, COALESCE(NEW.title, ''), COALESCE(NEW.hook_excerpt, ''),
        COALESCE(NEW.author, ''), COALESCE(f.title, ''), COALESCE(f.domain, ''),
        COALESCE(NEW.topics_json, ''), COALESCE(NEW.reader_html, '')
    FROM feeds f WHERE f.id = NEW.feed_id;
END;
CREATE TRIGGER IF NOT EXISTS articles_fts_ad AFTER DELETE ON articles BEGIN
    DELETE FROM articles_fts WHERE article_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS articles_fts_au
AFTER UPDATE OF title, hook_excerpt, author, topics_json, reader_html, feed_id ON articles BEGIN
    DELETE FROM articles_fts WHERE article_id = OLD.id;
    INSERT INTO articles_fts (
        article_id, title, hook_excerpt, author, blog_title, blog_domain, topics, body
    )
    SELECT
        NEW.id, COALESCE(NEW.title, ''), COALESCE(NEW.hook_excerpt, ''),
        COALESCE(NEW.author, ''), COALESCE(f.title, ''), COALESCE(f.domain, ''),
        COALESCE(NEW.topics_json, ''), COALESCE(NEW.reader_html, '')
    FROM feeds f WHERE f.id = NEW.feed_id;
END;
"""

_MIGRATION_9_SQL = """
UPDATE backfill_runs
SET status = 'failed',
    error = CASE WHEN error = '' THEN 'Interrupted by restart' ELSE error END,
    completed_at = COALESCE(completed_at, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
WHERE status IN ('queued', 'running');

CREATE UNIQUE INDEX IF NOT EXISTS idx_backfill_runs_one_active
ON backfill_runs(feed_id) WHERE status IN ('queued', 'running');
"""

_MIGRATION_11_SQL = """
CREATE TABLE IF NOT EXISTS reading_history (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
    feed_id TEXT NOT NULL,
    viewed_at TEXT NOT NULL,
    opened_at TEXT,
    PRIMARY KEY (user_id, article_id)
);

CREATE INDEX IF NOT EXISTS idx_reading_history_user_viewed
ON reading_history(user_id, viewed_at DESC, article_id DESC);
"""

_MIGRATION_10_SQL = """
DROP TRIGGER IF EXISTS articles_fts_ai;
DROP TRIGGER IF EXISTS articles_fts_au;
DROP TRIGGER IF EXISTS articles_fts_ad;
DROP TRIGGER IF EXISTS feeds_fts_au;
DROP TABLE IF EXISTS articles_fts;
ALTER TABLE articles ADD COLUMN search_text TEXT NOT NULL DEFAULT '';
UPDATE articles SET search_text = riffle_strip_html(reader_html);
CREATE VIRTUAL TABLE articles_fts USING fts5(
    title,
    hook_excerpt,
    author,
    blog_title,
    blog_domain,
    topics,
    body,
    tokenize = 'unicode61'
);
INSERT INTO articles_fts (rowid, title, hook_excerpt, author, blog_title, blog_domain, topics, body)
SELECT
    a.rowid, COALESCE(a.title, ''), COALESCE(a.hook_excerpt, ''),
    COALESCE(a.author, ''), COALESCE(f.title, ''), COALESCE(f.domain, ''),
    COALESCE(a.topics_json, ''), COALESCE(a.search_text, '')
FROM articles a LEFT JOIN feeds f ON f.id = a.feed_id;
CREATE TRIGGER articles_fts_ai AFTER INSERT ON articles BEGIN
    INSERT INTO articles_fts (
        rowid, title, hook_excerpt, author, blog_title, blog_domain, topics, body
    )
    SELECT
        NEW.rowid, COALESCE(NEW.title, ''), COALESCE(NEW.hook_excerpt, ''),
        COALESCE(NEW.author, ''), COALESCE(f.title, ''), COALESCE(f.domain, ''),
        COALESCE(NEW.topics_json, ''), COALESCE(NEW.search_text, '')
    FROM feeds f WHERE f.id = NEW.feed_id;
END;
CREATE TRIGGER articles_fts_ad AFTER DELETE ON articles BEGIN
    DELETE FROM articles_fts WHERE rowid = OLD.rowid;
END;
CREATE TRIGGER articles_fts_au
AFTER UPDATE OF title, hook_excerpt, author, topics_json, search_text, feed_id ON articles BEGIN
    DELETE FROM articles_fts WHERE rowid = OLD.rowid;
    INSERT INTO articles_fts (
        rowid, title, hook_excerpt, author, blog_title, blog_domain, topics, body
    )
    SELECT
        NEW.rowid, COALESCE(NEW.title, ''), COALESCE(NEW.hook_excerpt, ''),
        COALESCE(NEW.author, ''), COALESCE(f.title, ''), COALESCE(f.domain, ''),
        COALESCE(NEW.topics_json, ''), COALESCE(NEW.search_text, '')
    FROM feeds f WHERE f.id = NEW.feed_id;
END;
CREATE TRIGGER feeds_fts_au AFTER UPDATE OF title, domain ON feeds BEGIN
    UPDATE articles_fts
    SET blog_title = NEW.title, blog_domain = NEW.domain
    WHERE rowid IN (SELECT rowid FROM articles WHERE feed_id = NEW.id);
END;
CREATE INDEX IF NOT EXISTS idx_articles_feed_published
ON articles(feed_id, published_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_user_saved_user_saved_article
ON user_saved_items(user_id, saved_at DESC, article_id ASC);
CREATE INDEX IF NOT EXISTS idx_highlights_user_created_id
ON highlights(user_id, created_at DESC, id DESC);
"""

_MIGRATION_12_SQL = """
ALTER TABLE user_saved_items RENAME TO user_saved_items_v11;
CREATE TABLE user_saved_items (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    article_id TEXT NOT NULL,
    saved_at TEXT NOT NULL,
    snapshot_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (user_id, article_id)
);
INSERT INTO user_saved_items (user_id, article_id, saved_at, snapshot_json)
SELECT user_id, article_id, saved_at, snapshot_json FROM user_saved_items_v11;
DROP TABLE user_saved_items_v11;
CREATE INDEX IF NOT EXISTS idx_user_saved_user_saved_at
ON user_saved_items(user_id, saved_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_saved_user_saved_article
ON user_saved_items(user_id, saved_at DESC, article_id ASC);
"""

_MIGRATION_13_SQL = """
ALTER TABLE users ADD COLUMN bio TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN website TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN public_profile INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN show_saved INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN show_highlights INTEGER NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS user_follows (
    follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    followed_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (follower_id, followed_id)
);
CREATE TABLE IF NOT EXISTS discovery_dismissals (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    feed_id TEXT NOT NULL,
    dismissed_at TEXT NOT NULL,
    PRIMARY KEY (user_id, feed_id)
);
"""

_MIGRATION_14_SQL = """
ALTER TABLE users ADD COLUMN show_following INTEGER NOT NULL DEFAULT 1;
"""

_MIGRATION_15_SQL = """
ALTER TABLE feeds ADD COLUMN icon_url TEXT NOT NULL DEFAULT '';
ALTER TABLE feeds ADD COLUMN icon_fetched_at TEXT;
"""

SCHEMA_VERSION = 15

# Ordered, append-only schema migrations. Each entry runs once and bumps
# PRAGMA user_version, so existing deployed databases gain new schema safely.
_MIGRATIONS: tuple[tuple[int, str], ...] = (
    (1, _SCHEMA_SQL),
    (2, _MIGRATION_2_SQL),
    (3, _MIGRATION_3_SQL),
    (4, _MIGRATION_4_SQL),
    (5, _MIGRATION_5_SQL),
    (6, _MIGRATION_6_SQL),
    (7, _MIGRATION_7_SQL),
    (8, _MIGRATION_8_SQL),
    (9, _MIGRATION_9_SQL),
    (10, _MIGRATION_10_SQL),
    (11, _MIGRATION_11_SQL),
    (12, _MIGRATION_12_SQL),
    (13, _MIGRATION_13_SQL),
    (14, _MIGRATION_14_SQL),
    (15, _MIGRATION_15_SQL),
)


def _strip_html_for_search(raw_html: Any) -> str:
    if not isinstance(raw_html, str) or not raw_html:
        return ""
    text = re.sub(r"<(script|style)\b[^>]*>.*?</\1>", " ", raw_html, flags=re.IGNORECASE | re.DOTALL)
    text = re.sub(r"<[^>]+>", " ", text)
    return re.sub(r"\s+", " ", html.unescape(text)).strip()


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _json_loads(raw: str | None, default: Any) -> Any:
    if not raw:
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return default


def _stable_id(prefix: str, key: str) -> str:
    digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:16]
    return f"{prefix}-{digest}"


def _sync_run_retention() -> int:
    raw = os.environ.get(_SYNC_RUN_RETENTION_ENV, "").strip()
    if not raw:
        return _DEFAULT_SYNC_RUN_RETENTION
    try:
        return max(1, int(raw))
    except ValueError:
        return _DEFAULT_SYNC_RUN_RETENTION


def _article_retention_days() -> int:
    raw = os.environ.get(_ARTICLE_RETENTION_ENV, "").strip()
    if not raw:
        return 0
    try:
        return max(0, int(raw))
    except ValueError:
        return 0


class Database:
    """Thread-safe SQLite WAL repository for feeds, articles, taste, saves, and sync runs."""

    def __init__(self, db_path: str | Path | None = None) -> None:
        self.db_path = Path(db_path) if db_path is not None else config.DB_PATH
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._wal_lock = threading.Lock()
        self._wal_initialized = False

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=5.0)
        conn.row_factory = sqlite3.Row
        try:
            # busy_timeout/synchronous/foreign_keys are connection-scoped; WAL is persistent.
            conn.execute("PRAGMA busy_timeout = 5000;")
            conn.execute("PRAGMA synchronous = NORMAL;")
            conn.execute("PRAGMA foreign_keys = ON;")
            if not self._wal_initialized:
                with self._wal_lock:
                    if not self._wal_initialized:
                        conn.execute("PRAGMA journal_mode = WAL;")
                        self._wal_initialized = True
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _backup_before_migration(self, conn: sqlite3.Connection, current_version: int) -> None:
        if current_version <= 0 or current_version >= SCHEMA_VERSION:
            return
        backup_path = self.db_path.with_name(f"{self.db_path.name}.v{current_version}.bak")
        if backup_path.exists():
            return
        try:
            conn.execute("VACUUM INTO ?", (str(backup_path),))
        except sqlite3.Error:
            logger.exception("Could not create pre-migration backup at %s", backup_path)

    def _migrate(self, conn: sqlite3.Connection) -> int:
        """Apply pending schema migrations atomically and return the resulting user_version."""
        current = int(conn.execute("PRAGMA user_version").fetchone()[0] or 0)
        self._backup_before_migration(conn, current)
        for version, statement in _MIGRATIONS:
            if version <= current:
                continue
            pre_pragmas = ""
            post_pragmas = ""
            if version == 8:
                pre_pragmas = "PRAGMA foreign_keys=OFF;\nPRAGMA legacy_alter_table=ON;\n"
                post_pragmas = "\nPRAGMA legacy_alter_table=OFF;\nPRAGMA foreign_keys=ON;"
            elif version == 12:
                pre_pragmas = "PRAGMA foreign_keys=OFF;\n"
                post_pragmas = "\nPRAGMA foreign_keys=ON;"
            if version == 10:
                conn.create_function(
                    "riffle_strip_html", 1, _strip_html_for_search, deterministic=True
                )
            script = (
                f"{pre_pragmas}BEGIN IMMEDIATE;\n{statement}\n"
                f"PRAGMA user_version = {int(version)};\nCOMMIT;{post_pragmas}"
            )
            try:
                conn.executescript(script)
            except Exception as exc:
                try:
                    conn.rollback()
                except sqlite3.Error:
                    pass
                if version in (8, 12):
                    try:
                        if version == 8:
                            conn.execute("PRAGMA legacy_alter_table=OFF")
                        conn.execute("PRAGMA foreign_keys=ON")
                    except sqlite3.Error:
                        pass
                if version == 5 and isinstance(exc, sqlite3.OperationalError) and "fts5" in str(exc).lower():
                    # SQLite build lacks FTS5: skip the index; search falls back to LIKE.
                    conn.execute(f"PRAGMA user_version = {int(version)}")
                    conn.commit()
                    current = version
                    continue
                if version == 10 and isinstance(exc, sqlite3.OperationalError) and "fts5" in str(exc).lower():
                    # SQLite build lacks FTS5: apply the non-FTS parts and rely on LIKE search.
                    fallback = """
BEGIN IMMEDIATE;
DROP TRIGGER IF EXISTS articles_fts_ai;
DROP TRIGGER IF EXISTS articles_fts_au;
DROP TRIGGER IF EXISTS articles_fts_ad;
DROP TRIGGER IF EXISTS feeds_fts_au;
DROP TABLE IF EXISTS articles_fts;
ALTER TABLE articles ADD COLUMN search_text TEXT NOT NULL DEFAULT '';
UPDATE articles SET search_text = riffle_strip_html(reader_html);
CREATE INDEX IF NOT EXISTS idx_articles_feed_published
ON articles(feed_id, published_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_user_saved_user_saved_article
ON user_saved_items(user_id, saved_at DESC, article_id ASC);
CREATE INDEX IF NOT EXISTS idx_highlights_user_created_id
ON highlights(user_id, created_at DESC, id DESC);
PRAGMA user_version = 10;
COMMIT;
"""
                    conn.executescript(fallback)
                    current = version
                    continue
                raise
            current = version
        return current

    def get_schema_version(self) -> int:
        with self._connect() as conn:
            return int(conn.execute("PRAGMA user_version").fetchone()[0] or 0)

    def migrate(self) -> int:
        """Apply pending schema migrations without seeding."""
        with self._connect() as conn:
            return self._migrate(conn)

    def init_and_seed(self, seed_path: str | Path | None = None) -> None:
        """Migrate schema, retire fictional prototype feeds, and upsert real seed blogs."""
        target_seed = Path(seed_path) if seed_path is not None else config.SEED_PATH
        with self._connect() as conn:
            self._migrate(conn)
            now = _utc_now_iso()

            placeholders = ", ".join(["?"] * len(RETIRED_FEED_IDS))
            conn.execute(f"DELETE FROM feeds WHERE id IN ({placeholders})", RETIRED_FEED_IDS)

            if target_seed.exists():
                seed_data = json.loads(target_seed.read_text(encoding="utf-8"))
                blogs = seed_data.get("blogs", [])
                for blog in blogs:
                    self._upsert_feed_row(conn, blog, now, preserve_runtime=True)
                for blog in blogs:
                    self._sync_blogroll_edges(conn, blog["id"], blog.get("blogrollIds", []), now)
                for article in seed_data.get("starter_articles", []):
                    self._upsert_article_row(conn, article, now)

    def _row_to_feed(self, row: sqlite3.Row, blogroll_ids: list[str]) -> dict[str, Any]:
        icon_url = row["icon_url"] if "icon_url" in row.keys() else ""
        result = {
            "id": row["id"],
            "title": row["title"],
            "domain": row["domain"],
            "feedUrl": row["feed_url"],
            "siteUrl": row["site_url"],
            "author": row["author"],
            "bio": row["bio"],
            "accentLight": row["accent_light"],
            "accentDark": row["accent_dark"],
            "typographyStyle": row["typography_style"],
            "topics": _json_loads(row["topics_json"], []),
            "blogrollIds": blogroll_ids,
            "postsPerWeekAvg": row["posts_per_week_avg"],
            "sourceTier": row["source_tier"],
            "qualityScore": row["quality_score"],
            "isFullTextFeed": bool(row["is_full_text"]),
            "etag": row["etag"],
            "lastModified": row["last_modified"],
            "lastFetchedAt": row["last_fetched_at"],
            "nextFetchAt": row["next_fetch_at"],
            "consecutiveFailures": row["consecutive_failures"],
            "status": row["status"],
            "lastError": row["last_error"] if "last_error" in row.keys() else "",
            "ownerUserId": row["owner_user_id"] if "owner_user_id" in row.keys() else None,
            "iconUrl": icon_url,
            "iconFetchedAt": row["icon_fetched_at"] if "icon_fetched_at" in row.keys() else None,
        }
        site_url = str(row["site_url"] or "").strip()
        if icon_url or config.clean_public_http_url(site_url):
            result["iconEndpoint"] = f"/api/feeds/{row['id']}/icon"
        return result

    def _load_blogroll_map(self, conn: sqlite3.Connection) -> dict[str, list[str]]:
        edges: dict[str, list[str]] = {}
        rows = conn.execute(
            "SELECT from_feed_id, to_feed_id FROM blogroll_edges ORDER BY weight DESC, to_feed_id ASC"
        ).fetchall()
        for r in rows:
            edges.setdefault(r["from_feed_id"], []).append(r["to_feed_id"])
        return edges

    def _upsert_feed_row(
        self,
        conn: sqlite3.Connection,
        feed: dict[str, Any],
        now: str,
        *,
        preserve_runtime: bool = False,
    ) -> str:
        feed_url = feed.get("feedUrl") or feed.get("feed_url") or ""
        feed_id = feed.get("id")
        owner_user_id = feed.get("ownerUserId", feed.get("owner_user_id"))
        owner_key = int(owner_user_id) if owner_user_id is not None else None
        if not feed_id and feed_url:
            if owner_key is None:
                existing_feed = conn.execute(
                    "SELECT id FROM feeds WHERE feed_url = ? AND owner_user_id IS NULL",
                    (feed_url,),
                ).fetchone()
            else:
                existing_feed = conn.execute(
                    "SELECT id FROM feeds WHERE feed_url = ? AND owner_user_id = ?",
                    (feed_url, owner_key),
                ).fetchone()
            if existing_feed is not None:
                feed_id = existing_feed["id"]
        if not feed_id:
            feed_id = _stable_id(
                "feed",
                feed_url if owner_key is None else f"{owner_key}:{feed_url}",
            )
        else:
            existing_row = conn.execute(
                "SELECT owner_user_id FROM feeds WHERE id = ?", (feed_id,)
            ).fetchone()
            if (
                existing_row is not None
                and existing_row["owner_user_id"] is not None
                and owner_key is not None
                and int(existing_row["owner_user_id"]) != owner_key
            ):
                raise ValueError("feed_owner_conflict")
        site_url = feed.get("siteUrl") or feed.get("site_url") or feed_url
        domain = feed.get("domain") or ""
        topics = feed.get("topics", [])

        runtime_update_sql = (
            ""
            if preserve_runtime
            else """
                etag = excluded.etag,
                last_modified = excluded.last_modified,
                last_fetched_at = excluded.last_fetched_at,
                next_fetch_at = excluded.next_fetch_at,
                consecutive_failures = excluded.consecutive_failures,
                status = excluded.status,"""
        )

        feed_columns = {str(col[1]) for col in conn.execute("PRAGMA table_info(feeds)").fetchall()}
        has_icon_columns = "icon_url" in feed_columns
        icon_columns = ", icon_url, icon_fetched_at" if has_icon_columns else ""
        icon_updates = (
            ",\n                icon_url = CASE WHEN excluded.icon_url != '' THEN excluded.icon_url "
            "ELSE feeds.icon_url END,\n                icon_fetched_at = COALESCE(excluded.icon_fetched_at, "
            "feeds.icon_fetched_at)"
            if has_icon_columns
            else ""
        )
        insert_values = (
            feed_id,
            feed.get("title", domain or feed_url),
            domain,
            feed_url,
            site_url,
            feed.get("author", ""),
            feed.get("bio", ""),
            feed.get("accentLight", feed.get("accent_light", "#A33E1E")),
            feed.get("accentDark", feed.get("accent_dark", "#E2835F")),
            feed.get("typographyStyle", feed.get("typography_style", "editorial")),
            json.dumps(topics),
            float(feed.get("postsPerWeekAvg", feed.get("posts_per_week_avg", 1.0))),
            feed.get("sourceTier", feed.get("source_tier", "curated")),
            float(feed.get("qualityScore", feed.get("quality_score", 0.9))),
            1 if feed.get("isFullTextFeed", feed.get("is_full_text", True)) else 0,
            feed.get("etag"),
            feed.get("lastModified", feed.get("last_modified")),
            feed.get("lastFetchedAt", feed.get("last_fetched_at")),
            feed.get("nextFetchAt", feed.get("next_fetch_at")),
            int(feed.get("consecutiveFailures", feed.get("consecutive_failures", 0))),
            feed.get("status", "active"),
            now,
            now,
            int(owner_user_id) if owner_user_id is not None else None,
        )
        if has_icon_columns:
            insert_values = (
                *insert_values,
                feed.get("iconUrl", feed.get("icon_url", "")) or "",
                feed.get("iconFetchedAt", feed.get("icon_fetched_at")),
            )
        placeholders = ", ".join(["?"] * len(insert_values))
        conn.execute(
            f"""
            INSERT INTO feeds (
                id, title, domain, feed_url, site_url, author, bio,
                accent_light, accent_dark, typography_style, topics_json,
                posts_per_week_avg, source_tier, quality_score, is_full_text,
                etag, last_modified, last_fetched_at, next_fetch_at,
                consecutive_failures, status, created_at, updated_at, owner_user_id{icon_columns}
            ) VALUES ({placeholders})
            ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                domain = excluded.domain,
                feed_url = excluded.feed_url,
                site_url = excluded.site_url,
                author = excluded.author,
                bio = excluded.bio,
                accent_light = excluded.accent_light,
                accent_dark = excluded.accent_dark,
                typography_style = excluded.typography_style,
                topics_json = excluded.topics_json,
                posts_per_week_avg = excluded.posts_per_week_avg,
                source_tier = excluded.source_tier,
                quality_score = excluded.quality_score,
                is_full_text = excluded.is_full_text,
                owner_user_id = COALESCE(feeds.owner_user_id, excluded.owner_user_id){icon_updates},{runtime_update_sql}
                updated_at = excluded.updated_at
            """,
            insert_values,
        )
        return feed_id

    def _sync_blogroll_edges(
        self, conn: sqlite3.Connection, from_feed_id: str, blogroll_ids: list[str], now: str
    ) -> None:
        existing_ids = {
            r[0] for r in conn.execute("SELECT id FROM feeds").fetchall()
        }
        valid_targets = [
            to_id for to_id in (blogroll_ids or [])
            if to_id != from_feed_id and to_id in existing_ids
        ]
        if valid_targets:
            placeholders = ", ".join(["?"] * len(valid_targets))
            conn.execute(
                f"DELETE FROM blogroll_edges WHERE from_feed_id = ? AND edge_type = 'blogroll-page' AND to_feed_id NOT IN ({placeholders})",
                (from_feed_id, *valid_targets),
            )
        else:
            conn.execute(
                "DELETE FROM blogroll_edges WHERE from_feed_id = ? AND edge_type = 'blogroll-page'",
                (from_feed_id,),
            )
        for to_id in valid_targets:
            conn.execute(
                """
                INSERT INTO blogroll_edges (
                    from_feed_id, to_feed_id, edge_type, weight, first_seen_at, last_seen_at
                ) VALUES (?, ?, 'blogroll-page', 1, ?, ?)
                ON CONFLICT(from_feed_id, to_feed_id, edge_type) DO UPDATE SET
                    last_seen_at = excluded.last_seen_at
                """,
                (from_feed_id, to_id, now, now),
            )

    def get_feeds(self, user_id: int | None = None) -> list[dict[str, Any]]:
        """Return visible feeds ordered by title (all feeds for worker/seed callers)."""
        with self._connect() as conn:
            if user_id is None:
                rows = conn.execute(
                    "SELECT * FROM feeds WHERE status != 'removed' ORDER BY title COLLATE NOCASE ASC"
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT * FROM feeds
                    WHERE status != 'removed'
                      AND (owner_user_id IS NULL OR owner_user_id = ?)
                    ORDER BY title COLLATE NOCASE ASC
                    """,
                    (user_id,),
                ).fetchall()
            edge_map = self._load_blogroll_map(conn)
            return [self._row_to_feed(r, edge_map.get(r["id"], [])) for r in rows]

    def search_feeds(
        self,
        query: str = "",
        limit: int = 40,
        user_id: int | None = None,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        """Return visible feeds matching title, domain, bio, or topics."""
        cleaned = (query or "").strip()
        limit_val = max(1, min(500, int(limit)))
        offset_val = max(0, int(offset))
        params: list[Any] = []
        clauses: list[str] = ["f.status != 'removed'"]
        if user_id is not None:
            clauses.append("(f.owner_user_id IS NULL OR f.owner_user_id = ?)")
            params.append(int(user_id))
        if cleaned:
            pattern = (
                "%"
                + cleaned.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
                + "%"
            )
            clauses.append(
                "(f.title LIKE ? ESCAPE '\\' OR f.domain LIKE ? ESCAPE '\\' "
                "OR f.bio LIKE ? ESCAPE '\\' OR f.topics_json LIKE ? ESCAPE '\\')"
            )
            params.extend([pattern, pattern, pattern, pattern])
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with self._connect() as conn:
            rows = conn.execute(
                f"""
                SELECT f.*,
                       (SELECT COUNT(*) FROM articles a WHERE a.feed_id = f.id) AS article_count
                FROM feeds f
                {where_sql}
                ORDER BY f.title COLLATE NOCASE ASC
                LIMIT ? OFFSET ?
                """,
                (*params, limit_val, offset_val),
            ).fetchall()
            edge_map = self._load_blogroll_map(conn)
            output: list[dict[str, Any]] = []
            for row in rows:
                item = self._row_to_feed(row, edge_map.get(row["id"], []))
                item["articleCount"] = int(row["article_count"])
                output.append(item)
            return output

    def get_feed(self, feed_id: str) -> dict[str, Any] | None:
        """Return a single feed by ID, or None if not found."""
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM feeds WHERE id = ?", (feed_id,)).fetchone()
            if row is None:
                return None
            edge_rows = conn.execute(
                "SELECT to_feed_id FROM blogroll_edges WHERE from_feed_id = ? ORDER BY weight DESC",
                (feed_id,),
            ).fetchall()
            return self._row_to_feed(row, [r["to_feed_id"] for r in edge_rows])

    def _row_to_user(self, row: sqlite3.Row, *, include_hash: bool = False) -> dict[str, Any]:
        keys = row.keys()
        user: dict[str, Any] = {
            "id": int(row["id"]),
            "username": row["username"],
            "displayName": row["display_name"] or row["username"],
            "bio": row["bio"] if "bio" in keys else "",
            "website": row["website"] if "website" in keys else "",
            "publicProfile": bool(row["public_profile"]) if "public_profile" in keys else False,
            "showSaved": bool(row["show_saved"]) if "show_saved" in keys else True,
            "showHighlights": bool(row["show_highlights"]) if "show_highlights" in keys else True,
            "showFollowing": bool(row["show_following"]) if "show_following" in keys else True,
            "isAdmin": bool(row["is_admin"]),
            "createdAt": row["created_at"],
        }
        if include_hash:
            user["passwordHash"] = row["password_hash"]
        return user

    def count_users(self) -> int:
        with self._connect() as conn:
            row = conn.execute("SELECT COUNT(*) FROM users").fetchone()
            return int(row[0]) if row else 0

    def list_users(self) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM users ORDER BY id ASC").fetchall()
            return [self._row_to_user(r) for r in rows]

    def get_user(self, user_id: int) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM users WHERE id = ?", (int(user_id),)).fetchone()
            return self._row_to_user(row) if row is not None else None

    def get_user_by_username(self, username: str, *, include_hash: bool = False) -> dict[str, Any] | None:
        if not isinstance(username, str) or not username.strip():
            return None
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM users WHERE username = ? COLLATE NOCASE",
                (username.strip().lower(),),
            ).fetchone()
            return self._row_to_user(row, include_hash=include_hash) if row is not None else None

    def create_user(
        self,
        username: str,
        password_hash: str,
        *,
        display_name: str = "",
        is_admin: bool = False,
    ) -> dict[str, Any]:
        now = _utc_now_iso()
        normalized = username.strip().lower()
        shown = (display_name or "").strip() or username.strip()
        with self._connect() as conn:
            try:
                cur = conn.execute(
                    """
                    INSERT INTO users (
                        username, display_name, password_hash, is_admin, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (normalized, shown, password_hash, 1 if is_admin else 0, now, now),
                )
            except sqlite3.IntegrityError as exc:
                raise ValueError("username_taken") from exc
            row = conn.execute("SELECT * FROM users WHERE id = ?", (cur.lastrowid,)).fetchone()
            return self._row_to_user(row)

    def update_user_password(self, user_id: int, password_hash: str) -> None:
        with self._connect() as conn:
            conn.execute(
                "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
                (password_hash, _utc_now_iso(), int(user_id)),
            )

    def update_user_profile(
        self, user_id: int, updates: dict[str, Any]
    ) -> dict[str, Any] | None:
        col_map = {
            "displayName": "display_name",
            "bio": "bio",
            "website": "website",
            "publicProfile": "public_profile",
            "showSaved": "show_saved",
            "showHighlights": "show_highlights",
            "showFollowing": "show_following",
        }
        assignments: list[str] = []
        values: list[Any] = []
        for key, val in updates.items():
            col = col_map.get(key)
            if not col:
                continue
            if key in ("publicProfile", "showSaved", "showHighlights", "showFollowing"):
                val = 1 if val else 0
            assignments.append(f"{col} = ?")
            values.append(val)
        if not assignments:
            return self.get_user(user_id)
        assignments.append("updated_at = ?")
        values.append(_utc_now_iso())
        values.append(int(user_id))
        with self._connect() as conn:
            cur = conn.execute(
                f"UPDATE users SET {', '.join(assignments)} WHERE id = ?", values
            )
            if not cur.rowcount:
                return None
            row = conn.execute("SELECT * FROM users WHERE id = ?", (int(user_id),)).fetchone()
            return self._row_to_user(row) if row is not None else None

    def list_public_readers(self) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT username, display_name, bio, created_at
                FROM users
                WHERE public_profile = 1
                ORDER BY username COLLATE NOCASE ASC, id ASC
                """
            ).fetchall()
            return [
                {
                    "username": row["username"],
                    "displayName": row["display_name"] or row["username"],
                    "bio": row["bio"] or "",
                    "createdAt": row["created_at"],
                }
                for row in rows
            ]

    def list_following_readers(self, user_id: int) -> list[dict[str, Any]]:
        """Return readers the user follows with public-card-safe fields only."""
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT u.username, u.display_name, u.bio, u.created_at
                FROM user_follows f
                JOIN users u ON u.id = f.followed_id
                WHERE f.follower_id = ?
                ORDER BY f.created_at DESC, u.username COLLATE NOCASE ASC, u.id ASC
                """,
                (int(user_id),),
            ).fetchall()
            return [
                {
                    "username": row["username"],
                    "displayName": row["display_name"] or row["username"],
                    "bio": row["bio"] or "",
                    "createdAt": row["created_at"],
                }
                for row in rows
            ]

    def follow_user(self, follower_id: int, followed_id: int) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                INSERT OR IGNORE INTO user_follows (follower_id, followed_id, created_at)
                VALUES (?, ?, ?)
                """,
                (int(follower_id), int(followed_id), _utc_now_iso()),
            )

    def unfollow_user(self, follower_id: int, followed_id: int) -> None:
        with self._connect() as conn:
            conn.execute(
                "DELETE FROM user_follows WHERE follower_id = ? AND followed_id = ?",
                (int(follower_id), int(followed_id)),
            )

    def is_following(self, follower_id: int, followed_id: int) -> bool:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT 1 FROM user_follows WHERE follower_id = ? AND followed_id = ?",
                (int(follower_id), int(followed_id)),
            ).fetchone()
            return row is not None

    def dismiss_discovery_feed(self, user_id: int, feed_id: str) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO discovery_dismissals (user_id, feed_id, dismissed_at)
                VALUES (?, ?, ?)
                ON CONFLICT(user_id, feed_id) DO UPDATE SET
                    dismissed_at = excluded.dismissed_at
                """,
                (int(user_id), feed_id, _utc_now_iso()),
            )

    def undismiss_discovery_feed(self, user_id: int, feed_id: str) -> None:
        with self._connect() as conn:
            conn.execute(
                "DELETE FROM discovery_dismissals WHERE user_id = ? AND feed_id = ?",
                (int(user_id), feed_id),
            )

    def list_dismissed_feed_ids(self, user_id: int) -> list[str]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT feed_id FROM discovery_dismissals
                WHERE user_id = ?
                ORDER BY dismissed_at DESC, feed_id ASC
                """,
                (int(user_id),),
            ).fetchall()
            return [str(row["feed_id"]) for row in rows]

    def create_first_admin(
        self, username: str, password_hash: str, *, display_name: str = ""
    ) -> dict[str, Any] | None:
        """Atomically create the first admin; returns None if already initialized."""
        now = _utc_now_iso()
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            count_row = conn.execute("SELECT COUNT(*) FROM users").fetchone()
            if count_row and int(count_row[0]) > 0:
                return None
            cur = conn.execute(
                """
                INSERT INTO users (
                    username, display_name, password_hash, is_admin, created_at, updated_at
                ) VALUES (?, ?, ?, 1, ?, ?)
                """,
                (username.strip().lower(), display_name, password_hash, now, now),
            )
            row = conn.execute("SELECT * FROM users WHERE id = ?", (cur.lastrowid,)).fetchone()
            return self._row_to_user(row) if row is not None else None

    def delete_user(self, user_id: int) -> bool:
        with self._connect() as conn:
            conn.execute("DELETE FROM feeds WHERE owner_user_id = ?", (int(user_id),))
            cur = conn.execute("DELETE FROM users WHERE id = ?", (int(user_id),))
            return bool(cur.rowcount)

    def adopt_legacy_data(self, user_id: int) -> bool:
        """Assign pre-auth singleton taste/saved/imported feeds to the first admin."""
        adopted = False
        now = _utc_now_iso()
        with self._connect() as conn:
            legacy_taste = conn.execute(
                "SELECT state_json FROM taste_state WHERE id = 1"
            ).fetchone()
            if legacy_taste is not None:
                exists = conn.execute(
                    "SELECT 1 FROM user_taste_state WHERE user_id = ?", (int(user_id),)
                ).fetchone()
                if exists is None:
                    conn.execute(
                        "INSERT INTO user_taste_state (user_id, state_json, updated_at) VALUES (?, ?, ?)",
                        (int(user_id), legacy_taste["state_json"], now),
                    )
                    adopted = True
            legacy_saved = conn.execute(
                "SELECT article_id, saved_at, snapshot_json FROM saved_items"
            ).fetchall()
            for row in legacy_saved:
                cur = conn.execute(
                    """
                    INSERT OR IGNORE INTO user_saved_items (
                        user_id, article_id, saved_at, snapshot_json
                    ) VALUES (?, ?, ?, ?)
                    """,
                    (int(user_id), row["article_id"], row["saved_at"], row["snapshot_json"]),
                )
                adopted = adopted or cur.rowcount > 0
            conn.execute("DELETE FROM taste_state WHERE id = 1")
            conn.execute("DELETE FROM saved_items")
            cur = conn.execute(
                """
                UPDATE feeds SET owner_user_id = ?
                WHERE owner_user_id IS NULL AND source_tier = 'imported'
                """,
                (int(user_id),),
            )
            adopted = adopted or cur.rowcount > 0
        return adopted

    def create_session(
        self,
        user_id: int,
        token_hash: str,
        expires_at: str,
        *,
        now: str | None = None,
    ) -> None:
        now_val = now or _utc_now_iso()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (token_hash, int(user_id), now_val, expires_at, now_val),
            )

    def get_session_user(self, token_hash: str) -> dict[str, Any] | None:
        if not token_hash:
            return None
        now = _utc_now_iso()
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT u.*, s.last_seen_at AS session_last_seen_at
                FROM sessions s
                JOIN users u ON u.id = s.user_id
                WHERE s.token_hash = ? AND s.expires_at > ?
                """,
                (token_hash, now),
            ).fetchone()
            if row is None:
                conn.execute(
                    "DELETE FROM sessions WHERE token_hash = ? AND expires_at <= ?",
                    (token_hash, now),
                )
                return None
            last_seen = str(row["session_last_seen_at"] or "")
            try:
                seen_dt = datetime.fromisoformat(last_seen.replace("Z", "+00:00"))
                should_touch = (datetime.now(timezone.utc) - seen_dt).total_seconds() >= 300
            except ValueError:
                should_touch = True
            if should_touch:
                conn.execute(
                    "UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?",
                    (now, token_hash),
                )
            return self._row_to_user(row)

    def delete_session(self, token_hash: str) -> None:
        if not token_hash:
            return
        with self._connect() as conn:
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))

    def delete_user_sessions(self, user_id: int, *, keep_token_hash: str | None = None) -> None:
        with self._connect() as conn:
            if keep_token_hash:
                conn.execute(
                    "DELETE FROM sessions WHERE user_id = ? AND token_hash != ?",
                    (int(user_id), keep_token_hash),
                )
            else:
                conn.execute("DELETE FROM sessions WHERE user_id = ?", (int(user_id),))

    def cleanup_expired_sessions(self) -> None:
        with self._connect() as conn:
            conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (_utc_now_iso(),))

    def auth_lock_until(self, key: str) -> str | None:
        now_dt = datetime.now(timezone.utc)
        with self._connect() as conn:
            row = conn.execute(
                "SELECT locked_until FROM auth_attempts WHERE key = ?", (key,)
            ).fetchone()
            if row is None or not row["locked_until"]:
                return None
            try:
                locked = datetime.fromisoformat(str(row["locked_until"]).replace("Z", "+00:00"))
            except ValueError:
                return None
            if locked > now_dt:
                return str(row["locked_until"])
            return None

    def record_auth_failure(
        self,
        key: str,
        *,
        max_attempts: int = 5,
        window_seconds: int = 900,
        lock_seconds: int = 900,
    ) -> None:
        now_dt = datetime.now(timezone.utc)
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT * FROM auth_attempts WHERE key = ?", (key,)
            ).fetchone()
            attempts = 0
            first_dt = now_dt
            if row is not None:
                try:
                    first_dt = datetime.fromisoformat(
                        str(row["first_attempt_at"]).replace("Z", "+00:00")
                    )
                except ValueError:
                    first_dt = now_dt
                if (now_dt - first_dt).total_seconds() <= window_seconds:
                    attempts = int(row["attempts"] or 0)
                else:
                    first_dt = now_dt
            attempts += 1
            locked_until = None
            if attempts >= max_attempts:
                locked_until = (
                    now_dt + timedelta(seconds=lock_seconds)
                ).strftime("%Y-%m-%dT%H:%M:%SZ")
            first_iso = first_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
            conn.execute(
                """
                INSERT INTO auth_attempts (key, attempts, first_attempt_at, locked_until)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    attempts = excluded.attempts,
                    first_attempt_at = excluded.first_attempt_at,
                    locked_until = excluded.locked_until
                """,
                (key, attempts, first_iso, locked_until),
            )
            cutoff_iso = (now_dt - timedelta(seconds=86400)).strftime("%Y-%m-%dT%H:%M:%SZ")
            now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
            conn.execute(
                """
                DELETE FROM auth_attempts
                WHERE key != ?
                  AND first_attempt_at <= ?
                  AND (locked_until IS NULL OR locked_until <= ?)
                """,
                (key, cutoff_iso, now_iso),
            )

    def cleanup_auth_attempts(self, older_than_seconds: int = 86400) -> int:
        now_dt = datetime.now(timezone.utc)
        cutoff_iso = (now_dt - timedelta(seconds=max(1, int(older_than_seconds)))).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        with self._connect() as conn:
            cur = conn.execute(
                """
                DELETE FROM auth_attempts
                WHERE first_attempt_at <= ?
                  AND (locked_until IS NULL OR locked_until <= ?)
                """,
                (cutoff_iso, now_iso),
            )
            return int(cur.rowcount or 0)

    def clear_auth_attempts(self, key: str) -> None:
        with self._connect() as conn:
            conn.execute("DELETE FROM auth_attempts WHERE key = ?", (key,))

    def get_feeds_due_for_sync(
        self,
        limit: int = 30,
        now_iso: str | None = None,
        priority_topics: list[str] | None = None,
    ) -> list[dict[str, Any]]:
        """Return feeds due for sync, prioritizing never-fetched and priority-topic feeds."""
        now_val = now_iso or _utc_now_iso()
        priority_set = set(priority_topics or [])
        with self._connect() as conn:
            # Include 'dead' feeds so long-failing feeds can recover once backoff passes.
            rows = conn.execute(
                """
                SELECT * FROM feeds
                WHERE status NOT IN ('paused', 'removed')
                  AND (next_fetch_at IS NULL OR next_fetch_at <= ?)
                """,
                (now_val,),
            ).fetchall()
            edge_map = self._load_blogroll_map(conn)
            feeds = [self._row_to_feed(r, edge_map.get(r["id"], [])) for r in rows]

        feeds.sort(
            key=lambda f: (
                0 if f.get("lastFetchedAt") is None else 1,
                0 if (priority_set and any(t in priority_set for t in (f.get("topics") or []))) else 1,
                f.get("nextFetchAt") or "",
                f.get("lastFetchedAt") or "",
                f.get("id") or "",
            )
        )
        return feeds[: max(1, int(limit))]

    def update_feed_sync_state(self, feed_id: str, updates: dict[str, Any]) -> None:
        """Update runtime HTTP/sync columns for a feed without touching metadata."""
        if not updates:
            return
        col_map = {
            "etag": "etag",
            "lastModified": "last_modified",
            "last_modified": "last_modified",
            "lastFetchedAt": "last_fetched_at",
            "last_fetched_at": "last_fetched_at",
            "nextFetchAt": "next_fetch_at",
            "next_fetch_at": "next_fetch_at",
            "consecutiveFailures": "consecutive_failures",
            "consecutive_failures": "consecutive_failures",
            "status": "status",
            "lastError": "last_error",
            "last_error": "last_error",
        }
        assignments: list[str] = []
        values: list[Any] = []
        for key, val in updates.items():
            col = col_map.get(key)
            if not col:
                continue
            if col == "status":
                # A sync finishing mid-flight must not undo a pause or removal.
                assignments.append(
                    "status = CASE WHEN status IN ('paused', 'removed') THEN status ELSE ? END"
                )
            else:
                assignments.append(f"{col} = ?")
            values.append(val)
        if not assignments:
            return
        assignments.append("updated_at = ?")
        values.append(_utc_now_iso())
        values.append(feed_id)
        with self._connect() as conn:
            conn.execute(f"UPDATE feeds SET {', '.join(assignments)} WHERE id = ?", values)

    def feed_url_exists(self, feed_url: str, user_id: int | None = None) -> bool:
        if not feed_url:
            return False
        with self._connect() as conn:
            if user_id is None:
                row = conn.execute(
                    "SELECT 1 FROM feeds WHERE feed_url = ? AND status != 'removed' LIMIT 1",
                    (feed_url,),
                ).fetchone()
            else:
                row = conn.execute(
                    """
                    SELECT 1 FROM feeds
                    WHERE feed_url = ? AND status != 'removed'
                      AND (owner_user_id IS NULL OR owner_user_id = ?)
                    LIMIT 1
                    """,
                    (feed_url, int(user_id)),
                ).fetchone()
            return row is not None

    def update_feed_metadata(self, feed_id: str, updates: dict[str, Any]) -> None:
        """Update editable feed metadata without touching sync runtime fields."""
        if not feed_id or not updates:
            return
        col_map = {
            "title": "title",
            "siteUrl": "site_url",
            "site_url": "site_url",
            "bio": "bio",
            "status": "status",
            "topics": "topics_json",
            "iconUrl": "icon_url",
            "icon_url": "icon_url",
            "iconFetchedAt": "icon_fetched_at",
            "icon_fetched_at": "icon_fetched_at",
        }
        assignments: list[str] = []
        values: list[Any] = []
        for key, val in updates.items():
            col = col_map.get(key)
            if not col:
                continue
            if key == "topics":
                val = json.dumps(val or [])
            assignments.append(f"{col} = ?")
            values.append(val)
        if not assignments:
            return
        assignments.append("updated_at = ?")
        values.append(_utc_now_iso())
        values.append(feed_id)
        with self._connect() as conn:
            conn.execute(f"UPDATE feeds SET {', '.join(assignments)} WHERE id = ?", values)

    def count_degraded_feeds(self, user_id: int | None = None) -> int:
        """Return count of feeds currently marked degraded or dead, optionally scoped."""
        with self._connect() as conn:
            if user_id is None:
                row = conn.execute(
                    "SELECT COUNT(*) FROM feeds WHERE status IN ('degraded', 'dead')"
                ).fetchone()
            else:
                row = conn.execute(
                    """
                    SELECT COUNT(*) FROM feeds
                    WHERE status IN ('degraded', 'dead')
                      AND (owner_user_id IS NULL OR owner_user_id = ?)
                    """,
                    (int(user_id),),
                ).fetchone()
            return int(row[0]) if row else 0

    def _row_to_backfill_run(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": int(row["id"]),
            "feedId": row["feed_id"],
            "sourceUrl": row["source_url"],
            "status": row["status"],
            "cursor": row["cursor"],
            "itemsSeen": int(row["items_seen"]),
            "itemsAdded": int(row["items_added"]),
            "maxItems": int(row["max_items"]),
            "error": row["error"],
            "startedAt": row["started_at"],
            "updatedAt": row["updated_at"],
            "completedAt": row["completed_at"],
        }

    def create_backfill_run(self, feed_id: str, source_url: str, max_items: int = 20) -> dict[str, Any]:
        now = _utc_now_iso()
        try:
            with self._connect() as conn:
                cur = conn.execute(
                    """
                    INSERT INTO backfill_runs (
                        feed_id, source_url, status, cursor, items_seen, items_added,
                        max_items, error, started_at, updated_at, completed_at
                    ) VALUES (?, ?, 'queued', '', 0, 0, ?, '', ?, ?, NULL)
                    """,
                    (feed_id, source_url, max(1, min(50, int(max_items))), now, now),
                )
                run_id = int(cur.lastrowid)
                row = conn.execute("SELECT * FROM backfill_runs WHERE id = ?", (run_id,)).fetchone()
                return self._row_to_backfill_run(row)
        except sqlite3.IntegrityError as exc:
            if "backfill_runs" in str(exc).lower() or "idx_backfill_runs_one_active" in str(exc).lower():
                raise ValueError("active_backfill_exists") from exc
            raise

    def recover_interrupted_backfill_runs(self) -> int:
        now = _utc_now_iso()
        with self._connect() as conn:
            cur = conn.execute(
                """
                UPDATE backfill_runs
                SET status = 'failed',
                    error = CASE WHEN error = '' THEN 'Interrupted by restart' ELSE error END,
                    completed_at = COALESCE(completed_at, ?)
                WHERE status IN ('queued', 'running')
                """,
                (now,),
            )
            return int(cur.rowcount or 0)

    def get_backfill_run(self, run_id: int) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM backfill_runs WHERE id = ?", (int(run_id),)).fetchone()
            return self._row_to_backfill_run(row) if row is not None else None

    def update_backfill_run(self, run_id: int, **updates: Any) -> dict[str, Any] | None:
        col_map = {
            "status": "status",
            "cursor": "cursor",
            "items_seen": "items_seen",
            "itemsSeen": "items_seen",
            "items_added": "items_added",
            "itemsAdded": "items_added",
            "max_items": "max_items",
            "maxItems": "max_items",
            "error": "error",
            "started_at": "started_at",
            "startedAt": "started_at",
            "completed_at": "completed_at",
            "completedAt": "completed_at",
        }
        assignments: list[str] = []
        values: list[Any] = []
        for key, val in updates.items():
            col = col_map.get(key)
            if not col:
                continue
            assignments.append(f"{col} = ?")
            values.append(val)
        assignments.append("updated_at = ?")
        values.append(_utc_now_iso())
        values.append(int(run_id))
        with self._connect() as conn:
            conn.execute(
                f"UPDATE backfill_runs SET {', '.join(assignments)} WHERE id = ?", values
            )
        return self.get_backfill_run(run_id)

    def list_backfill_runs(self, feed_id: str, limit: int = 10) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM backfill_runs WHERE feed_id = ? ORDER BY id DESC LIMIT ?",
                (feed_id, max(1, min(50, int(limit)))),
            ).fetchall()
            return [self._row_to_backfill_run(r) for r in rows]

    def count_active_backfill_runs(self, feed_id: str) -> int:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT COUNT(*) FROM backfill_runs WHERE feed_id = ? AND status IN ('queued', 'running')",
                (feed_id,),
            ).fetchone()
            return int(row[0]) if row else 0

    def fail_active_backfill_runs(self, feed_id: str, error: str = "Feed removed") -> int:
        now = _utc_now_iso()
        with self._connect() as conn:
            cur = conn.execute(
                """
                UPDATE backfill_runs
                SET status = 'failed', error = ?, updated_at = ?, completed_at = ?
                WHERE feed_id = ? AND status IN ('queued', 'running')
                """,
                (error[:500], now, now, feed_id),
            )
            return int(cur.rowcount or 0)

    def count_articles(self, user_id: int | None = None) -> int:
        """Return total visible non-removed cached articles, optionally scoped to a user."""
        with self._connect() as conn:
            if user_id is None:
                row = conn.execute(
                    """
                    SELECT COUNT(*) FROM articles a
                    JOIN feeds f ON f.id = a.feed_id
                    WHERE f.status != 'removed'
                    """
                ).fetchone()
            else:
                row = conn.execute(
                    """
                    SELECT COUNT(*) FROM articles a
                    JOIN feeds f ON f.id = a.feed_id
                    WHERE f.status != 'removed'
                      AND (f.owner_user_id IS NULL OR f.owner_user_id = ?)
                    """,
                    (int(user_id),),
                ).fetchone()
            return int(row[0]) if row else 0

    def get_feed_ids_with_articles(self, user_id: int | None = None) -> set[str]:
        with self._connect() as conn:
            if user_id is None:
                rows = conn.execute(
                    """
                    SELECT DISTINCT a.feed_id FROM articles a
                    JOIN feeds f ON f.id = a.feed_id
                    WHERE f.status != 'removed'
                    """
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT DISTINCT a.feed_id FROM articles a
                    JOIN feeds f ON f.id = a.feed_id
                    WHERE f.status != 'removed'
                      AND (f.owner_user_id IS NULL OR f.owner_user_id = ?)
                    """,
                    (int(user_id),),
                ).fetchall()
            return {str(row[0]) for row in rows if row[0]}

    def has_stored_article(self, feed_id: str, canonical_url: str) -> bool:
        """Return True if any article is already stored for (feed_id, canonical_url)."""
        if not feed_id or not canonical_url:
            return False
        with self._connect() as conn:
            row = conn.execute(
                "SELECT 1 FROM articles WHERE feed_id = ? AND canonical_url = ? LIMIT 1",
                (feed_id, canonical_url),
            ).fetchone()
            return row is not None

    def has_full_article(self, feed_id: str, canonical_url: str, min_words: int = 150) -> bool:
        """Return True if an article with at least min_words is already stored for (feed_id, canonical_url)."""
        if not feed_id or not canonical_url:
            return False
        with self._connect() as conn:
            row = conn.execute(
                "SELECT 1 FROM articles WHERE feed_id = ? AND canonical_url = ? AND word_count >= ? LIMIT 1",
                (feed_id, canonical_url, int(min_words)),
            ).fetchone()
            return row is not None

    def upsert_feed(self, feed: dict[str, Any]) -> dict[str, Any]:
        """Insert or update a feed and optional blogroll edges."""
        now = _utc_now_iso()
        with self._connect() as conn:
            feed_id = self._upsert_feed_row(conn, feed, now)
            if "blogrollIds" in feed:
                self._sync_blogroll_edges(conn, feed_id, feed["blogrollIds"] or [], now)
            row = conn.execute("SELECT * FROM feeds WHERE id = ?", (feed_id,)).fetchone()
            edge_rows = conn.execute(
                "SELECT to_feed_id FROM blogroll_edges WHERE from_feed_id = ? ORDER BY weight DESC",
                (feed_id,),
            ).fetchall()
            return self._row_to_feed(row, [r["to_feed_id"] for r in edge_rows])

    def _row_to_article(
        self, row: sqlite3.Row, *, include_reader_html: bool = True
    ) -> dict[str, Any]:
        result: dict[str, Any] = {
            "id": row["id"],
            "feedId": row["feed_id"],
            "externalId": row["external_id"],
            "canonicalUrl": row["canonical_url"],
            "title": row["title"],
            "author": row["author"],
            "publishedAt": row["published_at"],
            "ingestedAt": row["ingested_at"],
            "wordCount": row["word_count"],
            "estimatedReadMinutes": row["estimated_read_minutes"],
            "isEvergreen": bool(row["is_evergreen"]),
            "language": row["language"],
            "topics": _json_loads(row["topics_json"], []),
            "heroArchetype": row["hero_archetype"],
            "hookExcerpt": row["hook_excerpt"],
            "carouselMode": row["carousel_mode"],
            "qualityScore": row["quality_score"],
            "blocks": _json_loads(row["blocks_json"], []),
            "slides": _json_loads(row["slides_json"], []),
            "outboundBlogUrls": _json_loads(row["outbound_urls_json"], []),
        }
        if include_reader_html:
            result["readerHtml"] = row["reader_html"]
        hero_img = _json_loads(row["hero_image_json"], None)
        if hero_img is not None:
            result["heroImage"] = hero_img
        code_snippet = _json_loads(row["code_preview_json"], None)
        if code_snippet is not None:
            result["codePreviewSnippet"] = code_snippet
        return result

    def _row_to_search_summary(self, row: sqlite3.Row) -> dict[str, Any]:
        result: dict[str, Any] = {
            "id": row["id"],
            "feedId": row["feed_id"],
            "canonicalUrl": row["canonical_url"],
            "title": row["title"],
            "author": row["author"],
            "publishedAt": row["published_at"],
            "estimatedReadMinutes": row["estimated_read_minutes"],
            "isEvergreen": bool(row["is_evergreen"]),
            "topics": _json_loads(row["topics_json"], []),
            "heroArchetype": row["hero_archetype"],
            "hookExcerpt": row["hook_excerpt"],
            "carouselMode": row["carousel_mode"],
        }
        hero_img = _json_loads(row["hero_image_json"], None)
        if hero_img is not None:
            result["heroImage"] = hero_img
        return result

    def _row_to_latest_article_summary(self, row: sqlite3.Row) -> dict[str, Any]:
        item: dict[str, Any] = {
            "id": row["id"],
            "feedId": row["feed_id"],
            "title": row["title"],
            "hookExcerpt": row["hook_excerpt"],
            "estimatedReadMinutes": row["estimated_read_minutes"],
            "publishedAt": row["published_at"],
            "isEvergreen": bool(row["is_evergreen"]),
            "topics": _json_loads(row["topics_json"], []),
        }
        hero_img = _json_loads(row["hero_image_json"], None)
        if hero_img is not None:
            item["heroImage"] = hero_img
        return item

    def get_latest_article_summaries(
        self, feed_ids: list[str], user_id: int | None = None
    ) -> dict[str, dict[str, Any]]:
        """Return the newest article summary per feed, scoped to visible feeds."""
        clean: list[str] = []
        seen: set[str] = set()
        for raw in feed_ids or []:
            if isinstance(raw, str) and raw and raw not in seen:
                seen.add(raw)
                clean.append(raw)
        if not clean:
            return {}
        summaries: dict[str, dict[str, Any]] = {}
        with self._connect() as conn:
            for start in range(0, len(clean), 500):
                chunk = clean[start:start + 500]
                placeholders = ", ".join(["?"] * len(chunk))
                rows = conn.execute(
                    f"""
                    SELECT a.id, a.feed_id, a.title, a.hook_excerpt,
                           a.estimated_read_minutes, a.hero_image_json,
                           a.published_at, a.is_evergreen, a.topics_json
                    FROM articles a
                    JOIN feeds f ON f.id = a.feed_id
                    WHERE a.feed_id IN ({placeholders})
                      AND f.status != 'removed'
                      AND (? IS NULL OR f.owner_user_id IS NULL OR f.owner_user_id = ?)
                      AND a.published_at = (
                          SELECT MAX(a2.published_at) FROM articles a2
                          WHERE a2.feed_id = a.feed_id
                      )
                    ORDER BY a.feed_id ASC, a.published_at DESC, a.id DESC
                    """,
                    (*chunk, user_id, user_id),
                ).fetchall()
                for row in rows:
                    fid = str(row["feed_id"])
                    if fid not in summaries:
                        summaries[fid] = self._row_to_latest_article_summary(row)
        return summaries

    def _upsert_article_row(self, conn: sqlite3.Connection, article: dict[str, Any], now: str) -> str:
        feed_id = article.get("feedId") or article.get("feed_id") or ""
        canonical_url = article.get("canonicalUrl") or article.get("canonical_url") or article.get("url") or ""
        external_id = article.get("externalId") or article.get("external_id") or canonical_url
        existing_row = conn.execute(
            "SELECT id FROM articles WHERE feed_id = ? AND canonical_url = ?",
            (feed_id, canonical_url),
        ).fetchone()
        if existing_row is not None:
            article_id = existing_row["id"]
        else:
            candidate = article.get("id") or _stable_id(
                "art", f"{feed_id}:{external_id or canonical_url}"
            )
            id_row = conn.execute(
                "SELECT feed_id FROM articles WHERE id = ?", (candidate,)
            ).fetchone()
            if id_row is not None and str(id_row["feed_id"]) != str(feed_id):
                candidate = _stable_id(
                    "art", f"{feed_id}:{canonical_url}:{external_id}"
                )
                id_row = conn.execute(
                    "SELECT feed_id FROM articles WHERE id = ?", (candidate,)
                ).fetchone()
                if id_row is not None and str(id_row["feed_id"]) != str(feed_id):
                    raise ValueError("article_id_conflict")
            article_id = candidate
        hero_image = article.get("heroImage", article.get("hero_image"))
        code_preview = article.get("codePreviewSnippet", article.get("code_preview"))
        reader_html = article.get("readerHtml", article.get("reader_html", ""))
        search_text = _strip_html_for_search(reader_html)
        sql = """
            INSERT INTO articles (
                id, feed_id, external_id, canonical_url, title, author,
                published_at, ingested_at, word_count, estimated_read_minutes,
                is_evergreen, language, topics_json, hero_archetype,
                hero_image_json, code_preview_json, hook_excerpt, carousel_mode,
                quality_score, blocks_json, slides_json, reader_html, search_text,
                outbound_urls_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                external_id = excluded.external_id,
                canonical_url = excluded.canonical_url,
                title = excluded.title,
                author = excluded.author,
                published_at = COALESCE(NULLIF(articles.published_at, ''), excluded.published_at),
                word_count = excluded.word_count,
                estimated_read_minutes = excluded.estimated_read_minutes,
                is_evergreen = excluded.is_evergreen,
                language = excluded.language,
                topics_json = excluded.topics_json,
                hero_archetype = excluded.hero_archetype,
                hero_image_json = excluded.hero_image_json,
                code_preview_json = excluded.code_preview_json,
                hook_excerpt = excluded.hook_excerpt,
                carousel_mode = excluded.carousel_mode,
                quality_score = excluded.quality_score,
                blocks_json = excluded.blocks_json,
                slides_json = excluded.slides_json,
                reader_html = excluded.reader_html,
                search_text = excluded.search_text,
                outbound_urls_json = excluded.outbound_urls_json
        """
        values = (
            article_id,
            feed_id,
            external_id,
            canonical_url,
            article.get("title", ""),
            article.get("author", ""),
            article.get("publishedAt") or article.get("published_at") or now,
            article.get("ingestedAt") or article.get("ingested_at") or now,
            int(article.get("wordCount", article.get("word_count", 0))),
            int(article.get("estimatedReadMinutes", article.get("estimated_read_minutes", 1))),
            1 if article.get("isEvergreen", article.get("is_evergreen", False)) else 0,
            article.get("language", "en"),
            json.dumps(article.get("topics", [])),
            article.get("heroArchetype", article.get("hero_archetype", "typographic-poster")),
            json.dumps(hero_image) if hero_image is not None else None,
            json.dumps(code_preview) if code_preview is not None else None,
            article.get("hookExcerpt", article.get("hook_excerpt", "")),
            article.get("carouselMode", article.get("carousel_mode", "complete")),
            float(article.get("qualityScore", article.get("quality_score", 0.85))),
            json.dumps(article.get("blocks", [])),
            json.dumps(article.get("slides", [])),
            reader_html,
            search_text,
            json.dumps(article.get("outboundBlogUrls", article.get("outbound_urls", []))),
        )
        for _ in range(2):
            try:
                conn.execute(sql, values)
                break
            except sqlite3.IntegrityError:
                existing_row = conn.execute(
                    "SELECT id FROM articles WHERE feed_id = ? AND canonical_url = ?",
                    (feed_id, canonical_url),
                ).fetchone()
                if existing_row is not None and str(existing_row["id"]) != str(article_id):
                    article_id = existing_row["id"]
                    values = (article_id, *values[1:])
                    continue
                raise
        actual_row = conn.execute(
            "SELECT id FROM articles WHERE feed_id = ? AND canonical_url = ?",
            (feed_id, canonical_url),
        ).fetchone()
        return str(actual_row["id"]) if actual_row is not None else str(article_id)

    def _search_articles_like(
        self,
        tokens: list[str],
        limit_val: int,
        offset_val: int,
        user_id: int | None,
    ) -> list[dict[str, Any]]:
        clauses = [
            "f.status != 'removed'",
            "(? IS NULL OR f.owner_user_id IS NULL OR f.owner_user_id = ?)",
        ]
        params: list[Any] = [user_id, user_id]
        for token in tokens:
            pattern = (
                "%"
                + token.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
                + "%"
            )
            clauses.append(
                "(a.title LIKE ? ESCAPE '\\' OR a.hook_excerpt LIKE ? ESCAPE '\\' "
                "OR a.author LIKE ? ESCAPE '\\' OR f.title LIKE ? ESCAPE '\\' "
                "OR f.domain LIKE ? ESCAPE '\\' OR a.topics_json LIKE ? ESCAPE '\\' "
                "OR a.search_text LIKE ? ESCAPE '\\')"
            )
            params.extend([pattern] * 7)
        params.extend([limit_val, offset_val])
        with self._connect() as conn:
            rows = conn.execute(
                f"""
                SELECT
                    a.id, a.feed_id, a.canonical_url, a.title, a.author,
                    a.published_at, a.estimated_read_minutes, a.is_evergreen,
                    a.topics_json, a.hero_archetype, a.hook_excerpt,
                    a.carousel_mode, a.hero_image_json
                FROM articles a
                JOIN feeds f ON f.id = a.feed_id
                WHERE {' AND '.join(clauses)}
                ORDER BY a.published_at DESC
                LIMIT ? OFFSET ?
                """,
                params,
            ).fetchall()
            return [self._row_to_search_summary(r) for r in rows]

    def search_articles(
        self,
        query: str,
        limit: int = 20,
        offset: int = 0,
        user_id: int | None = None,
    ) -> list[dict[str, Any]]:
        """Search visible articles by title, excerpt, author, blog, topic, or body."""
        raw_query = (query or "").strip()[:200]
        if len("".join(raw_query.split())) < 2:
            return []
        limit_val = max(1, min(100, int(limit)))
        offset_val = max(0, min(500, int(offset)))
        tokens = [
            token
            for token in re.findall(r"[^\W_]+", raw_query, flags=re.UNICODE)
            if token
        ]
        if not tokens:
            return []
        match_query = " AND ".join(
            f'"{token.replace(chr(34), "")}"*' for token in tokens[:8]
        )
        try:
            with self._connect() as conn:
                rows = conn.execute(
                    """
                    SELECT
                        a.id, a.feed_id, a.canonical_url, a.title, a.author,
                        a.published_at, a.estimated_read_minutes, a.is_evergreen,
                        a.topics_json, a.hero_archetype, a.hook_excerpt,
                        a.carousel_mode, a.hero_image_json
                    FROM articles_fts
                    JOIN articles a ON a.rowid = articles_fts.rowid
                    JOIN feeds f ON f.id = a.feed_id
                    WHERE articles_fts MATCH ?
                      AND f.status != 'removed'
                      AND (? IS NULL OR f.owner_user_id IS NULL OR f.owner_user_id = ?)
                    ORDER BY bm25(articles_fts), a.published_at DESC
                    LIMIT ? OFFSET ?
                    """,
                    (match_query, user_id, user_id, limit_val, offset_val),
                ).fetchall()
                return [self._row_to_search_summary(r) for r in rows]
        except sqlite3.OperationalError:
            return self._search_articles_like(tokens[:8], limit_val, offset_val, user_id)

    def get_articles(
        self,
        limit: int = 200,
        user_id: int | None = None,
        *,
        include_reader_html: bool = True,
    ) -> list[dict[str, Any]]:
        """Return articles ordered newest-first up to limit, scoped if user_id is set."""
        columns = _ARTICLE_COLUMNS if include_reader_html else _ARTICLE_COLUMNS_NO_READER
        with self._connect() as conn:
            rows = conn.execute(
                f"""
                SELECT {columns} FROM articles a
                JOIN feeds f ON f.id = a.feed_id
                WHERE f.status != 'removed'
                  AND (? IS NULL OR f.owner_user_id IS NULL OR f.owner_user_id = ?)
                ORDER BY a.published_at DESC
                LIMIT ?
                """,
                (user_id, user_id, max(1, int(limit))),
            ).fetchall()
            return [
                self._row_to_article(r, include_reader_html=include_reader_html)
                for r in rows
            ]

    def get_all_selected_topics(self) -> list[str]:
        """Return union of selected topics across users (with legacy fallback)."""
        topics: list[str] = []
        seen: set[str] = set()
        with self._connect() as conn:
            rows = conn.execute("SELECT state_json FROM user_taste_state").fetchall()
            if not rows:
                rows = conn.execute("SELECT state_json FROM taste_state WHERE id = 1").fetchall()
            for row in rows:
                state = _json_loads(row["state_json"], {})
                for topic in state.get("selectedTopics", []) if isinstance(state, dict) else []:
                    if isinstance(topic, str) and topic and topic not in seen:
                        seen.add(topic)
                        topics.append(topic)
        return topics

    def get_for_you_candidates(
        self,
        *,
        muted_feed_ids: list[str] | None = None,
        seen_article_ids: list[str] | None = None,
        limit: int = 400,
        min_words: int = 80,
        user_id: int | None = None,
        include_reader_html: bool = False,
    ) -> list[dict[str, Any]]:
        """Return unseen, non-muted, non-stub articles newest-first for deck ranking."""
        limit_val = max(1, int(limit))
        columns = _ARTICLE_COLUMNS if include_reader_html else _ARTICLE_COLUMNS_NO_READER
        muted = [
            fid for fid in (muted_feed_ids or [])
            if isinstance(fid, str) and fid
        ]
        seen = [
            aid for aid in (seen_article_ids or [])
            if isinstance(aid, str) and aid
        ][-1000:]
        muted_json = json.dumps(muted)
        seen_json = json.dumps(seen)
        sql = f"""
            SELECT {columns} FROM articles a
            JOIN feeds f ON f.id = a.feed_id
            WHERE f.status != 'removed'
              AND (? IS NULL OR f.owner_user_id IS NULL OR f.owner_user_id = ?)
              AND a.feed_id NOT IN (SELECT value FROM json_each(?))
              AND a.id NOT IN (SELECT value FROM json_each(?))
              AND a.word_count >= ?
            ORDER BY a.published_at DESC
            LIMIT ?
        """
        try:
            with self._connect() as conn:
                rows = conn.execute(
                    sql, (user_id, user_id, muted_json, seen_json, int(min_words), limit_val)
                ).fetchall()
                return [
                    self._row_to_article(r, include_reader_html=include_reader_html)
                    for r in rows
                ]
        except sqlite3.OperationalError:
            # Fallback for SQLite builds without JSON1.
            with self._connect() as conn:
                rows = conn.execute(
                    f"""
                    SELECT {columns} FROM articles a
                    JOIN feeds f ON f.id = a.feed_id
                    WHERE f.status != 'removed'
                      AND (? IS NULL OR f.owner_user_id IS NULL OR f.owner_user_id = ?)
                      AND a.word_count >= ?
                    ORDER BY a.published_at DESC
                    """,
                    (user_id, user_id, int(min_words)),
                ).fetchall()
                articles = [
                    self._row_to_article(r, include_reader_html=include_reader_html)
                    for r in rows
                ]
            muted_set = set(muted)
            seen_set = set(seen)
            eligible = [
                a for a in articles
                if a.get("feedId") not in muted_set and a.get("id") not in seen_set
            ]
            return eligible[:limit_val]

    def _record_history_in_conn(
        self,
        conn: sqlite3.Connection,
        user_id: int,
        article_id: str,
        feed_id: str,
        viewed_at: str,
        opened_at: str | None = None,
    ) -> None:
        conn.execute(
            """
            INSERT INTO reading_history (
                user_id, article_id, feed_id, viewed_at, opened_at
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(user_id, article_id) DO UPDATE SET
                feed_id = excluded.feed_id,
                viewed_at = CASE
                    WHEN excluded.viewed_at > reading_history.viewed_at THEN excluded.viewed_at
                    ELSE reading_history.viewed_at
                END,
                opened_at = CASE
                    WHEN excluded.opened_at IS NULL THEN reading_history.opened_at
                    WHEN reading_history.opened_at IS NULL THEN excluded.opened_at
                    WHEN excluded.opened_at > reading_history.opened_at THEN excluded.opened_at
                    ELSE reading_history.opened_at
                END
            """,
            (int(user_id), article_id, feed_id, viewed_at, opened_at),
        )

    def list_history(
        self, user_id: int, limit: int = 50, offset: int = 0
    ) -> list[dict[str, Any]]:
        limit_val = max(1, min(100, int(limit)))
        offset_val = max(0, min(1000, int(offset)))
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT
                    h.viewed_at, h.opened_at,
                    a.id, a.feed_id, a.canonical_url, a.title, a.author,
                    a.published_at, a.estimated_read_minutes, a.is_evergreen,
                    a.topics_json, a.hero_archetype, a.hook_excerpt,
                    a.carousel_mode, a.hero_image_json,
                    f.title AS feed_title, f.domain AS feed_domain
                FROM reading_history h
                JOIN articles a ON a.id = h.article_id
                JOIN feeds f ON f.id = a.feed_id
                WHERE h.user_id = ?
                  AND f.status != 'removed'
                  AND (f.owner_user_id IS NULL OR f.owner_user_id = ?)
                ORDER BY h.viewed_at DESC, h.article_id DESC
                LIMIT ? OFFSET ?
                """,
                (int(user_id), int(user_id), limit_val, offset_val),
            ).fetchall()
            items: list[dict[str, Any]] = []
            for row in rows:
                summary = self._row_to_search_summary(row)
                summary["feedTitle"] = row["feed_title"]
                summary["feedDomain"] = row["feed_domain"]
                summary["viewedAt"] = row["viewed_at"]
                summary["openedAt"] = row["opened_at"]
                items.append(summary)
            return items

    def clear_history(self, user_id: int) -> int:
        with self._connect() as conn:
            cur = conn.execute(
                "DELETE FROM reading_history WHERE user_id = ?", (int(user_id),)
            )
            return int(cur.rowcount or 0)

    def prune_old_articles(self, retention_days: int | None = None) -> int:
        """Delete old unreferenced articles; disabled unless retention_days/env is positive."""
        days = _article_retention_days() if retention_days is None else max(0, int(retention_days))
        if days <= 0:
            return 0
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )
        with self._connect() as conn:
            old_ids = [
                str(row["id"])
                for row in conn.execute(
                    "SELECT id FROM articles WHERE ingested_at < ?", (cutoff,)
                ).fetchall()
            ]
            if not old_ids:
                return 0
            referenced = {
                str(row[0])
                for table, col in (
                    ("user_saved_items", "article_id"),
                    ("highlights", "article_id"),
                    ("reading_history", "article_id"),
                    ("saved_items", "article_id"),
                )
                for row in conn.execute(f"SELECT {col} FROM {table}").fetchall()
                if row[0]
            }
            for row in conn.execute(
                "SELECT state_json FROM user_taste_state UNION ALL SELECT state_json FROM taste_state"
            ).fetchall():
                state = _json_loads(row["state_json"], {})
                if isinstance(state, dict):
                    for key in ("likedIds", "savedIds"):
                        for aid in state.get(key) or []:
                            if isinstance(aid, str) and aid:
                                referenced.add(aid)
            removable = [aid for aid in old_ids if aid not in referenced]
            removed = 0
            for start in range(0, len(removable), 500):
                chunk = removable[start:start + 500]
                placeholders = ", ".join(["?"] * len(chunk))
                cur = conn.execute(
                    f"DELETE FROM articles WHERE id IN ({placeholders})", chunk
                )
                removed += int(cur.rowcount or 0)
            return removed

    def get_articles_by_ids(
        self, ids: list[str], user_id: int | None = None
    ) -> list[dict[str, Any]]:
        """Return articles for IDs, optionally scoped to visible non-removed feeds."""
        clean: list[str] = []
        seen: set[str] = set()
        for raw in ids or []:
            if isinstance(raw, str) and raw and raw not in seen:
                seen.add(raw)
                clean.append(raw)
        if not clean:
            return []
        with self._connect() as conn:
            rows: list[sqlite3.Row] = []
            for start in range(0, len(clean), 500):
                chunk = clean[start:start + 500]
                placeholders = ", ".join(["?"] * len(chunk))
                if user_id is None:
                    rows.extend(
                        conn.execute(
                            f"SELECT * FROM articles WHERE id IN ({placeholders})",
                            chunk,
                        ).fetchall()
                    )
                else:
                    rows.extend(
                        conn.execute(
                            f"""
                            SELECT a.* FROM articles a
                            JOIN feeds f ON f.id = a.feed_id
                            WHERE a.id IN ({placeholders})
                              AND f.status != 'removed'
                              AND (f.owner_user_id IS NULL OR f.owner_user_id = ?)
                            """,
                            (*chunk, int(user_id)),
                        ).fetchall()
                    )
            rows.sort(key=lambda r: r["published_at"] or "", reverse=True)
            return [self._row_to_article(r) for r in rows]

    def get_article_event_refs(
        self, ids: list[str], user_id: int | None = None
    ) -> list[dict[str, Any]]:
        """Return lightweight article references for event ingestion."""
        clean: list[str] = []
        seen: set[str] = set()
        for raw in ids or []:
            if isinstance(raw, str) and raw and raw not in seen:
                seen.add(raw)
                clean.append(raw)
        if not clean:
            return []
        with self._connect() as conn:
            rows: list[sqlite3.Row] = []
            for start in range(0, len(clean), 500):
                chunk = clean[start:start + 500]
                placeholders = ", ".join(["?"] * len(chunk))
                if user_id is None:
                    rows.extend(
                        conn.execute(
                            f"SELECT id, feed_id, topics_json FROM articles WHERE id IN ({placeholders})",
                            chunk,
                        ).fetchall()
                    )
                else:
                    rows.extend(
                        conn.execute(
                            f"""
                            SELECT a.id, a.feed_id, a.topics_json
                            FROM articles a
                            JOIN feeds f ON f.id = a.feed_id
                            WHERE a.id IN ({placeholders})
                              AND f.status != 'removed'
                              AND (f.owner_user_id IS NULL OR f.owner_user_id = ?)
                            """,
                            (*chunk, int(user_id)),
                        ).fetchall()
                    )
            return [
                {
                    "id": row["id"],
                    "feedId": row["feed_id"],
                    "topics": _json_loads(row["topics_json"], []),
                }
                for row in rows
            ]

    def get_articles_by_feed(
        self, feed_id: str, limit: int = 200, user_id: int | None = None
    ) -> list[dict[str, Any]]:
        """Return articles scoped to a single feed, ordered newest-first."""
        if not feed_id:
            return []
        with self._connect() as conn:
            if user_id is not None:
                owner_row = conn.execute(
                    "SELECT owner_user_id, status FROM feeds WHERE id = ?", (feed_id,)
                ).fetchone()
                if owner_row is None or owner_row["status"] == "removed":
                    return []
                if owner_row["owner_user_id"] is not None and int(owner_row["owner_user_id"]) != int(user_id):
                    return []
            rows = conn.execute(
                "SELECT * FROM articles WHERE feed_id = ? ORDER BY published_at DESC LIMIT ?",
                (feed_id, max(1, int(limit))),
            ).fetchall()
            return [self._row_to_article(r) for r in rows]

    def get_articles_by_feed_page(
        self,
        feed_id: str,
        *,
        limit: int = 24,
        before_published_at: str | None = None,
        before_id: str | None = None,
        user_id: int | None = None,
        include_reader_html: bool = True,
    ) -> list[dict[str, Any]]:
        """Return chronological feed archive rows with a (published_at, id) cursor."""
        if not feed_id:
            return []
        limit_val = max(1, min(100, int(limit)))
        columns = _ARTICLE_COLUMNS if include_reader_html else _ARTICLE_COLUMNS_NO_READER
        with self._connect() as conn:
            if user_id is not None:
                owner_row = conn.execute(
                    "SELECT owner_user_id, status FROM feeds WHERE id = ?", (feed_id,)
                ).fetchone()
                if owner_row is None or owner_row["status"] == "removed":
                    return []
                if owner_row["owner_user_id"] is not None and int(owner_row["owner_user_id"]) != int(user_id):
                    return []
            if before_published_at is not None and before_id is not None:
                rows = conn.execute(
                    f"""
                    SELECT {columns} FROM articles a
                    WHERE a.feed_id = ?
                      AND (a.published_at < ? OR (a.published_at = ? AND a.id < ?))
                    ORDER BY a.published_at DESC, a.id DESC
                    LIMIT ?
                    """,
                    (feed_id, before_published_at, before_published_at, before_id, limit_val),
                ).fetchall()
            else:
                rows = conn.execute(
                    f"""
                    SELECT {columns} FROM articles a
                    WHERE a.feed_id = ?
                    ORDER BY a.published_at DESC, a.id DESC
                    LIMIT ?
                    """,
                    (feed_id, limit_val),
                ).fetchall()
            return [
                self._row_to_article(r, include_reader_html=include_reader_html)
                for r in rows
            ]

    def get_articles_by_feeds(
        self,
        feed_ids: list[str],
        limit: int = 200,
        user_id: int | None = None,
        *,
        include_reader_html: bool = True,
    ) -> list[dict[str, Any]]:
        """Return articles scoped to the given visible feed IDs, ordered newest-first."""
        clean: list[str] = []
        seen: set[str] = set()
        for raw in feed_ids or []:
            if isinstance(raw, str) and raw and raw not in seen:
                seen.add(raw)
                clean.append(raw)
        if not clean:
            return []
        limit_val = max(1, int(limit))
        columns = _ARTICLE_COLUMNS if include_reader_html else _ARTICLE_COLUMNS_NO_READER
        with self._connect() as conn:
            if user_id is not None:
                visible_ids = {
                    row["id"]
                    for row in conn.execute(
                        """
                        SELECT id FROM feeds
                        WHERE id IN ({})
                          AND status != 'removed'
                          AND (owner_user_id IS NULL OR owner_user_id = ?)
                        """.format(", ".join(["?"] * len(clean))),
                        (*clean, int(user_id)),
                    ).fetchall()
                }
                clean = [fid for fid in clean if fid in visible_ids]
            if not clean:
                return []
            rows: list[sqlite3.Row] = []
            for start in range(0, len(clean), 500):
                chunk = clean[start:start + 500]
                placeholders = ", ".join(["?"] * len(chunk))
                rows.extend(
                    conn.execute(
                        f"""
                        SELECT {columns} FROM articles a
                        WHERE a.feed_id IN ({placeholders})
                        ORDER BY a.published_at DESC
                        LIMIT ?
                        """,
                        (*chunk, limit_val),
                    ).fetchall()
                )
            rows.sort(key=lambda r: r["published_at"] or "", reverse=True)
            return [
                self._row_to_article(r, include_reader_html=include_reader_html)
                for r in rows[:limit_val]
            ]

    def get_article(self, article_id: str) -> dict[str, Any] | None:
        """Return a single article by ID, or None if not found."""
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM articles WHERE id = ?", (article_id,)).fetchone()
            return self._row_to_article(row) if row is not None else None

    def upsert_article(self, article: dict[str, Any]) -> dict[str, Any]:
        """Insert or update an article and return the stored record."""
        now = _utc_now_iso()
        with self._connect() as conn:
            article_id = self._upsert_article_row(conn, article, now)
            row = conn.execute("SELECT * FROM articles WHERE id = ?", (article_id,)).fetchone()
            return self._row_to_article(row)

    def get_taste(self, user_id: int) -> dict[str, Any]:
        """Return a user's merged taste profile dictionary."""
        defaults = default_taste()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT OR IGNORE INTO user_taste_state (user_id, state_json, updated_at)
                VALUES (?, ?, ?)
                """,
                (int(user_id), json.dumps(defaults), _utc_now_iso()),
            )
            row = conn.execute(
                "SELECT state_json FROM user_taste_state WHERE user_id = ?", (int(user_id),)
            ).fetchone()
            stored = _json_loads(row["state_json"], {}) if row is not None else {}
            return _merge_taste(stored if isinstance(stored, dict) else {})

    def mutate_taste(self, user_id: int, updater: Any) -> dict[str, Any]:
        """Read-modify-write a user's taste row under BEGIN IMMEDIATE.

        `updater(conn, stored_state)` receives the connection and stored dict and
        must return the full replacement dict. Raises on invalid return values.
        """
        now = _utc_now_iso()
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                INSERT OR IGNORE INTO user_taste_state (user_id, state_json, updated_at)
                VALUES (?, ?, ?)
                """,
                (int(user_id), json.dumps(default_taste()), now),
            )
            row = conn.execute(
                "SELECT state_json FROM user_taste_state WHERE user_id = ?", (int(user_id),)
            ).fetchone()
            stored = _json_loads(row["state_json"], {}) if row is not None else {}
            if not isinstance(stored, dict):
                stored = {}
            updated = updater(conn, stored)
            if not isinstance(updated, dict):
                raise ValueError("taste updater must return a dict")
            serialized = json.dumps(updated, allow_nan=False)
            conn.execute(
                "UPDATE user_taste_state SET state_json = ?, updated_at = ? WHERE user_id = ?",
                (serialized, now, int(user_id)),
            )
            return json.loads(serialized)

    def get_saved_rows(self, user_id: int) -> list[dict[str, Any]]:
        """Return a user's saved rows ordered by saved_at descending."""
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT article_id, saved_at, snapshot_json
                FROM user_saved_items
                WHERE user_id = ?
                ORDER BY saved_at DESC, article_id ASC
                """,
                (int(user_id),),
            ).fetchall()
            return [
                {
                    "articleId": row["article_id"],
                    "savedAt": row["saved_at"],
                    "snapshot": _json_loads(row["snapshot_json"], {}),
                }
                for row in rows
            ]

    def get_saved_ids(self, user_id: int) -> list[str]:
        """Return a user's saved article IDs ordered most-recently-saved first."""
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT article_id FROM user_saved_items
                WHERE user_id = ?
                ORDER BY saved_at DESC, article_id ASC
                """,
                (int(user_id),),
            ).fetchall()
            return [r["article_id"] for r in rows]

    def _save_article_in_conn(
        self, conn: sqlite3.Connection, user_id: int, article_id: str, now: str
    ) -> bool:
        row = conn.execute(
            """
            SELECT a.feed_id, a.title, a.canonical_url, a.estimated_read_minutes,
                   a.hook_excerpt, a.hero_image_json, a.reader_html, a.blocks_json,
                   a.slides_json, f.title AS feed_title, f.domain AS feed_domain,
                   f.owner_user_id AS feed_owner_id, f.status AS feed_status
            FROM articles a
            JOIN feeds f ON f.id = a.feed_id
            WHERE a.id = ?
            """,
            (article_id,),
        ).fetchone()
        if (
            row is None
            or row["feed_status"] == "removed"
            or (
                row["feed_owner_id"] is not None
                and int(row["feed_owner_id"]) != int(user_id)
            )
        ):
            raise ValueError(f"Article not found: {article_id}")

        snapshot = {
            "feedId": row["feed_id"],
            "title": row["title"],
            "canonicalUrl": row["canonical_url"],
            "estimatedReadMinutes": row["estimated_read_minutes"],
            "hookExcerpt": row["hook_excerpt"],
            "heroImage": _json_loads(row["hero_image_json"], None),
            "readerHtml": row["reader_html"] or "",
            "blocks": _json_loads(row["blocks_json"], []),
            "slides": _json_loads(row["slides_json"], []),
            "feedTitle": row["feed_title"],
            "feedDomain": row["feed_domain"],
        }
        conn.execute(
            """
            INSERT INTO user_saved_items (user_id, article_id, saved_at, snapshot_json)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(user_id, article_id) DO UPDATE SET
                saved_at = excluded.saved_at,
                snapshot_json = excluded.snapshot_json
            """,
            (int(user_id), article_id, now, json.dumps(snapshot)),
        )
        return True

    def _row_to_highlight(self, row: sqlite3.Row) -> dict[str, Any]:
        item = {
            "id": row["id"],
            "articleId": row["article_id"],
            "quote": row["quote"],
            "prefix": row["prefix"],
            "suffix": row["suffix"],
            "note": row["note"],
            "blockId": row["block_id"] if "block_id" in row.keys() else "",
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }
        keys = row.keys()
        if "article_title" in keys:
            item["articleTitle"] = row["article_title"]
        if "feed_title" in keys:
            item["feedTitle"] = row["feed_title"]
        if "feed_domain" in keys:
            item["feedDomain"] = row["feed_domain"]
        return item

    def create_highlight(
        self,
        user_id: int,
        article_id: str,
        quote: str,
        *,
        prefix: str = "",
        suffix: str = "",
        note: str = "",
        block_id: str = "",
    ) -> dict[str, Any]:
        """Create a highlight and transactionally auto-save its article."""
        cleaned_quote = str(quote or "").strip()
        if not cleaned_quote:
            raise ValueError("quote_required")
        cleaned_prefix = str(prefix or "")[:400]
        cleaned_suffix = str(suffix or "")[:400]
        cleaned_note = str(note or "").strip()[:1000]
        cleaned_block_id = str(block_id or "").strip()[:64]
        now = _utc_now_iso()
        with self._connect() as conn:
            article = conn.execute(
                """
                SELECT a.id FROM articles a
                JOIN feeds f ON f.id = a.feed_id
                WHERE a.id = ?
                  AND f.status != 'removed'
                  AND (f.owner_user_id IS NULL OR f.owner_user_id = ?)
                """,
                (article_id, int(user_id)),
            ).fetchone()
            if article is None:
                raise ValueError("article_not_found")
            existing = conn.execute(
                """
                SELECT * FROM highlights
                WHERE user_id = ? AND article_id = ? AND quote = ? AND prefix = ? AND suffix = ?
                ORDER BY created_at ASC LIMIT 1
                """,
                (int(user_id), article_id, cleaned_quote, cleaned_prefix, cleaned_suffix),
            ).fetchone()
            if existing is not None:
                row = existing
            else:
                highlight_id = f"hl-{secrets.token_hex(8)}"
                conn.execute(
                    """
                    INSERT INTO highlights (
                        id, user_id, article_id, quote, prefix, suffix, note, block_id,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        highlight_id,
                        int(user_id),
                        article_id,
                        cleaned_quote,
                        cleaned_prefix,
                        cleaned_suffix,
                        cleaned_note,
                        cleaned_block_id,
                        now,
                        now,
                    ),
                )
                row = conn.execute(
                    "SELECT * FROM highlights WHERE id = ?", (highlight_id,)
                ).fetchone()
            self._save_article_in_conn(conn, user_id, article_id, now)
            return self._row_to_highlight(row)

    def list_highlights(
        self, user_id: int, article_id: str | None = None
    ) -> list[dict[str, Any]]:
        with self._connect() as conn:
            params: list[Any] = [int(user_id)]
            where = "h.user_id = ?"
            if article_id:
                where += " AND h.article_id = ?"
                params.append(article_id)
            rows = conn.execute(
                f"""
                SELECT h.*, a.title AS article_title, f.title AS feed_title, f.domain AS feed_domain
                FROM highlights h
                LEFT JOIN articles a ON a.id = h.article_id
                LEFT JOIN feeds f ON f.id = a.feed_id
                WHERE {where}
                ORDER BY h.created_at DESC, h.id DESC
                """,
                params,
            ).fetchall()
            return [self._row_to_highlight(r) for r in rows]

    def update_highlight(
        self,
        user_id: int,
        highlight_id: str,
        *,
        note: str | None = None,
        block_id: str | None = None,
    ) -> dict[str, Any] | None:
        assignments: list[str] = []
        values: list[Any] = []
        if note is not None:
            assignments.append("note = ?")
            values.append(str(note).strip()[:1000])
        if block_id is not None:
            assignments.append("block_id = ?")
            values.append(str(block_id).strip()[:64])
        if not assignments:
            return None
        assignments.append("updated_at = ?")
        values.append(_utc_now_iso())
        values.extend([int(user_id), highlight_id])
        with self._connect() as conn:
            cur = conn.execute(
                f"""
                UPDATE highlights
                SET {', '.join(assignments)}
                WHERE user_id = ? AND id = ?
                """,
                values,
            )
            if not cur.rowcount:
                return None
            row = conn.execute(
                "SELECT * FROM highlights WHERE user_id = ? AND id = ?",
                (int(user_id), highlight_id),
            ).fetchone()
            return self._row_to_highlight(row) if row is not None else None

    def delete_highlight(self, user_id: int, highlight_id: str) -> bool:
        with self._connect() as conn:
            cur = conn.execute(
                "DELETE FROM highlights WHERE user_id = ? AND id = ?",
                (int(user_id), highlight_id),
            )
            return bool(cur.rowcount)

    def _row_to_sync_run(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "kind": row["kind"],
            "status": row["status"],
            "startedAt": row["started_at"],
            "completedAt": row["completed_at"],
            "feedsTotal": row["feeds_total"],
            "feedsSucceeded": row["feeds_succeeded"],
            "feedsFailed": row["feeds_failed"],
            "articlesAdded": row["articles_added"],
            "notes": row["notes"],
        }

    def record_sync_run(
        self,
        *,
        kind: str = "deck-refresh",
        status: str = "completed",
        started_at: str | None = None,
        completed_at: str | None = None,
        feeds_total: int = 0,
        feeds_succeeded: int = 0,
        feeds_failed: int = 0,
        articles_added: int = 0,
        notes: str | None = None,
        run_id: int | None = None,
    ) -> dict[str, Any]:
        """Insert or update a background sync run record."""
        now = _utc_now_iso()
        start_val = started_at or now
        end_val = completed_at if completed_at is not None else (now if status != "running" else None)

        with self._connect() as conn:
            if run_id is not None:
                conn.execute(
                    """
                    UPDATE sync_runs SET
                        kind = ?, status = ?, completed_at = ?,
                        feeds_total = ?, feeds_succeeded = ?, feeds_failed = ?,
                        articles_added = ?, notes = ?
                    WHERE id = ?
                    """,
                    (
                        kind,
                        status,
                        end_val,
                        int(feeds_total),
                        int(feeds_succeeded),
                        int(feeds_failed),
                        int(articles_added),
                        notes,
                        run_id,
                    ),
                )
                target_id = run_id
            else:
                cur = conn.execute(
                    """
                    INSERT INTO sync_runs (
                        kind, status, started_at, completed_at,
                        feeds_total, feeds_succeeded, feeds_failed, articles_added, notes
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        kind,
                        status,
                        start_val,
                        end_val,
                        int(feeds_total),
                        int(feeds_succeeded),
                        int(feeds_failed),
                        int(articles_added),
                        notes,
                    ),
                )
                target_id = cur.lastrowid

            row = conn.execute("SELECT * FROM sync_runs WHERE id = ?", (target_id,)).fetchone()
            conn.execute(
                """
                DELETE FROM sync_runs
                WHERE id NOT IN (SELECT id FROM sync_runs ORDER BY id DESC LIMIT ?)
                """,
                (_sync_run_retention(),),
            )
            return self._row_to_sync_run(row)

    def get_last_sync(self) -> dict[str, Any] | None:
        """Return the most recent sync run record, or None if none exist."""
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1").fetchone()
            return self._row_to_sync_run(row) if row is not None else None
