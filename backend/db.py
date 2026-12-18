"""SQLite WAL persistence layer for Riffle."""

from __future__ import annotations

import hashlib
import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from . import config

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

DEFAULT_TASTE_STATE: dict[str, Any] = {
    "selectedTopics": ["indie-tech", "urbanism", "personal-essays"],
    "topicWeights": {},
    "blogWeights": {},
    "mutedFeedIds": [],
    "mutedTopics": [],
    "importedFeedIds": [],
    "dials": {
        "explorationRatio": 0.25,
        "lengthPreference": "balanced",
        "readingModeDefault": "auto",
    },
    "seenArticleIds": [],
    "recentFeedAppearances": {},
}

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


SCHEMA_VERSION = 1

# Ordered, append-only schema migrations. Each entry runs once and bumps
# PRAGMA user_version, so existing deployed databases gain new schema safely.
_MIGRATIONS: tuple[tuple[int, str], ...] = (
    (1, _SCHEMA_SQL),
)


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


class Database:
    """Thread-safe SQLite WAL repository for feeds, articles, taste, saves, and sync runs."""

    def __init__(self, db_path: str | Path | None = None) -> None:
        self.db_path = Path(db_path) if db_path is not None else config.DB_PATH
        self.db_path.parent.mkdir(parents=True, exist_ok=True)

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=5.0)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA journal_mode = WAL;")
            conn.execute("PRAGMA synchronous = NORMAL;")
            conn.execute("PRAGMA busy_timeout = 5000;")
            conn.execute("PRAGMA foreign_keys = ON;")
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _migrate(self, conn: sqlite3.Connection) -> int:
        """Apply pending schema migrations and return the resulting user_version."""
        current = int(conn.execute("PRAGMA user_version").fetchone()[0] or 0)
        for version, statement in _MIGRATIONS:
            if version <= current:
                continue
            conn.executescript(statement)
            conn.execute(f"PRAGMA user_version = {int(version)}")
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

            taste_exists = conn.execute("SELECT 1 FROM taste_state WHERE id = 1").fetchone()
            if taste_exists is None:
                conn.execute(
                    "INSERT INTO taste_state (id, state_json, updated_at) VALUES (1, ?, ?)",
                    (json.dumps(DEFAULT_TASTE_STATE), now),
                )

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
        return {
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
        }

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
        if not feed_id and feed_url:
            existing_feed = conn.execute("SELECT id FROM feeds WHERE feed_url = ?", (feed_url,)).fetchone()
            if existing_feed is not None:
                feed_id = existing_feed["id"]
        if not feed_id:
            feed_id = _stable_id("feed", feed_url)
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

        conn.execute(
            f"""
            INSERT INTO feeds (
                id, title, domain, feed_url, site_url, author, bio,
                accent_light, accent_dark, typography_style, topics_json,
                posts_per_week_avg, source_tier, quality_score, is_full_text,
                etag, last_modified, last_fetched_at, next_fetch_at,
                consecutive_failures, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                is_full_text = excluded.is_full_text,{runtime_update_sql}
                updated_at = excluded.updated_at
            """,
            (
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
            ),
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

    def get_feeds(self) -> list[dict[str, Any]]:
        """Return all feeds ordered by title."""
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM feeds ORDER BY title COLLATE NOCASE ASC").fetchall()
            edge_map = self._load_blogroll_map(conn)
            return [self._row_to_feed(r, edge_map.get(r["id"], [])) for r in rows]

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
                WHERE next_fetch_at IS NULL OR next_fetch_at <= ?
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
        }
        assignments: list[str] = []
        values: list[Any] = []
        for key, val in updates.items():
            col = col_map.get(key)
            if col:
                assignments.append(f"{col} = ?")
                values.append(val)
        if not assignments:
            return
        assignments.append("updated_at = ?")
        values.append(_utc_now_iso())
        values.append(feed_id)
        with self._connect() as conn:
            conn.execute(f"UPDATE feeds SET {', '.join(assignments)} WHERE id = ?", values)

    def count_degraded_feeds(self) -> int:
        """Return count of feeds currently marked degraded or dead."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT COUNT(*) FROM feeds WHERE status IN ('degraded', 'dead')"
            ).fetchone()
            return int(row[0]) if row else 0

    def count_articles(self) -> int:
        """Return total number of cached articles."""
        with self._connect() as conn:
            row = conn.execute("SELECT COUNT(*) FROM articles").fetchone()
            return int(row[0]) if row else 0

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

    def _row_to_article(self, row: sqlite3.Row) -> dict[str, Any]:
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
            "readerHtml": row["reader_html"],
            "outboundBlogUrls": _json_loads(row["outbound_urls_json"], []),
        }
        hero_img = _json_loads(row["hero_image_json"], None)
        if hero_img is not None:
            result["heroImage"] = hero_img
        code_snippet = _json_loads(row["code_preview_json"], None)
        if code_snippet is not None:
            result["codePreviewSnippet"] = code_snippet
        return result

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
            article_id = article.get("id") or _stable_id("art", f"{feed_id}:{external_id or canonical_url}")
        hero_image = article.get("heroImage", article.get("hero_image"))
        code_preview = article.get("codePreviewSnippet", article.get("code_preview"))

        conn.execute(
            """
            INSERT INTO articles (
                id, feed_id, external_id, canonical_url, title, author,
                published_at, ingested_at, word_count, estimated_read_minutes,
                is_evergreen, language, topics_json, hero_archetype,
                hero_image_json, code_preview_json, hook_excerpt, carousel_mode,
                quality_score, blocks_json, slides_json, reader_html, outbound_urls_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                outbound_urls_json = excluded.outbound_urls_json
            """,
            (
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
                article.get("readerHtml", article.get("reader_html", "")),
                json.dumps(article.get("outboundBlogUrls", article.get("outbound_urls", []))),
            ),
        )
        return article_id

    def search_articles(self, query: str, limit: int = 20) -> list[dict[str, Any]]:
        """Return articles whose title, hook excerpt, or author matches query."""
        query = (query or "").strip()
        if len("".join(query.split())) < 2:
            return []
        limit_val = max(1, min(30, int(limit)))
        pattern = "%" + query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT * FROM articles
                WHERE title LIKE ? ESCAPE '\\'
                   OR hook_excerpt LIKE ? ESCAPE '\\'
                   OR author LIKE ? ESCAPE '\\'
                ORDER BY published_at DESC
                LIMIT ?
                """,
                (pattern, pattern, pattern, limit_val),
            ).fetchall()
            return [self._row_to_article(r) for r in rows]

    def get_articles(self, limit: int = 200) -> list[dict[str, Any]]:
        """Return articles ordered newest-first up to limit."""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM articles ORDER BY published_at DESC LIMIT ?",
                (max(1, int(limit)),),
            ).fetchall()
            return [self._row_to_article(r) for r in rows]

    def get_for_you_candidates(
        self,
        *,
        muted_feed_ids: list[str] | None = None,
        seen_article_ids: list[str] | None = None,
        limit: int = 400,
        min_words: int = 80,
    ) -> list[dict[str, Any]]:
        """Return unseen, non-muted, non-stub articles newest-first for deck ranking."""
        limit_val = max(1, int(limit))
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
        sql = """
            SELECT * FROM articles
            WHERE feed_id NOT IN (SELECT value FROM json_each(?))
              AND id NOT IN (SELECT value FROM json_each(?))
              AND word_count >= ?
            ORDER BY published_at DESC
            LIMIT ?
        """
        try:
            with self._connect() as conn:
                rows = conn.execute(sql, (muted_json, seen_json, int(min_words), limit_val)).fetchall()
                return [self._row_to_article(r) for r in rows]
        except sqlite3.OperationalError:
            # Fallback for SQLite builds without JSON1.
            with self._connect() as conn:
                rows = conn.execute(
                    "SELECT * FROM articles WHERE word_count >= ? ORDER BY published_at DESC",
                    (int(min_words),),
                ).fetchall()
                articles = [self._row_to_article(r) for r in rows]
            muted_set = set(muted)
            seen_set = set(seen)
            eligible = [
                a for a in articles
                if a.get("feedId") not in muted_set and a.get("id") not in seen_set
            ]
            return eligible[:limit_val]

    def get_articles_by_ids(self, ids: list[str]) -> list[dict[str, Any]]:
        """Return articles for the given IDs (no global newest-N cap), ordered newest-first."""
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
                rows.extend(
                    conn.execute(
                        f"SELECT * FROM articles WHERE id IN ({placeholders})",
                        chunk,
                    ).fetchall()
                )
            rows.sort(key=lambda r: r["published_at"] or "", reverse=True)
            return [self._row_to_article(r) for r in rows]

    def get_articles_by_feed(self, feed_id: str, limit: int = 200) -> list[dict[str, Any]]:
        """Return articles scoped to a single feed, ordered newest-first."""
        if not feed_id:
            return []
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM articles WHERE feed_id = ? ORDER BY published_at DESC LIMIT ?",
                (feed_id, max(1, int(limit))),
            ).fetchall()
            return [self._row_to_article(r) for r in rows]

    def get_articles_by_feeds(self, feed_ids: list[str], limit: int = 200) -> list[dict[str, Any]]:
        """Return articles scoped to the given feed IDs, ordered newest-first."""
        clean: list[str] = []
        seen: set[str] = set()
        for raw in feed_ids or []:
            if isinstance(raw, str) and raw and raw not in seen:
                seen.add(raw)
                clean.append(raw)
        if not clean:
            return []
        limit_val = max(1, int(limit))
        with self._connect() as conn:
            rows: list[sqlite3.Row] = []
            for start in range(0, len(clean), 500):
                chunk = clean[start:start + 500]
                placeholders = ", ".join(["?"] * len(chunk))
                rows.extend(
                    conn.execute(
                        f"SELECT * FROM articles WHERE feed_id IN ({placeholders}) ORDER BY published_at DESC LIMIT ?",
                        (*chunk, limit_val),
                    ).fetchall()
                )
            rows.sort(key=lambda r: r["published_at"] or "", reverse=True)
            return [self._row_to_article(r) for r in rows[:limit_val]]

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

    def get_taste(self) -> dict[str, Any]:
        """Return the singleton UserTasteProfile dictionary."""
        with self._connect() as conn:
            row = conn.execute("SELECT state_json FROM taste_state WHERE id = 1").fetchone()
            if row is None:
                now = _utc_now_iso()
                conn.execute(
                    "INSERT INTO taste_state (id, state_json, updated_at) VALUES (1, ?, ?)",
                    (json.dumps(DEFAULT_TASTE_STATE), now),
                )
                return json.loads(json.dumps(DEFAULT_TASTE_STATE))
            merged = json.loads(json.dumps(DEFAULT_TASTE_STATE))
            stored = _json_loads(row["state_json"], {})
            if isinstance(stored, dict):
                merged.update(stored)
            return merged

    def save_taste(self, taste: dict[str, Any]) -> dict[str, Any]:
        """Persist the UserTasteProfile dictionary and return it."""
        now = _utc_now_iso()
        serialized = json.dumps(taste)
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO taste_state (id, state_json, updated_at) VALUES (1, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    state_json = excluded.state_json,
                    updated_at = excluded.updated_at
                """,
                (serialized, now),
            )
        return json.loads(serialized)

    def get_saved_ids(self) -> list[str]:
        """Return saved article IDs ordered most-recently-saved first."""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT article_id FROM saved_items ORDER BY saved_at DESC"
            ).fetchall()
            return [r["article_id"] for r in rows]

    def toggle_save(self, article_id: str, saved: bool) -> bool:
        """Save or unsave an article; returns the resulting saved state."""
        now = _utc_now_iso()
        with self._connect() as conn:
            if not saved:
                conn.execute("DELETE FROM saved_items WHERE article_id = ?", (article_id,))
                return False

            row = conn.execute(
                """
                SELECT a.title, a.canonical_url, a.estimated_read_minutes, a.hook_excerpt,
                       a.hero_image_json, f.title AS feed_title, f.domain AS feed_domain
                FROM articles a
                JOIN feeds f ON f.id = a.feed_id
                WHERE a.id = ?
                """,
                (article_id,),
            ).fetchone()
            if row is None:
                raise ValueError(f"Article not found: {article_id}")

            snapshot = {
                "title": row["title"],
                "canonicalUrl": row["canonical_url"],
                "estimatedReadMinutes": row["estimated_read_minutes"],
                "hookExcerpt": row["hook_excerpt"],
                "heroImage": _json_loads(row["hero_image_json"], None),
                "feedTitle": row["feed_title"],
                "feedDomain": row["feed_domain"],
            }
            conn.execute(
                """
                INSERT INTO saved_items (article_id, saved_at, snapshot_json)
                VALUES (?, ?, ?)
                ON CONFLICT(article_id) DO UPDATE SET
                    saved_at = excluded.saved_at,
                    snapshot_json = excluded.snapshot_json
                """,
                (article_id, now, json.dumps(snapshot)),
            )
            return True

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
            return self._row_to_sync_run(row)

    def get_last_sync(self) -> dict[str, Any] | None:
        """Return the most recent sync run record, or None if none exist."""
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1").fetchone()
            return self._row_to_sync_run(row) if row is not None else None
