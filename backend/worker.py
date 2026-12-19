"""Background feed sync manager and CLI worker for Riffle."""

from __future__ import annotations

import argparse
import asyncio
from datetime import datetime, timedelta, timezone
import hashlib
import inspect
import json
import logging
from pathlib import Path
import re
import sqlite3
import sys
from typing import Any, Callable
from urllib.parse import urljoin, urlparse

import httpx

try:
    from backend import config
    from backend.extractor import extract_article_from_html
except ImportError:
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from backend import config
    from backend.extractor import extract_article_from_html

logger = logging.getLogger(__name__)

USER_AGENT = config.USER_AGENT
MAX_ARTICLE_BYTES = 3 * 1024 * 1024  # 3 MB safety cap
MAX_REDIRECTS = 5
MAX_ENTRIES_PER_FEED_SYNC = 50
TRUNCATION_MARKER_RE = re.compile(
    r"(?:\[\s*(?:\.\.\.|…|&#8230;|&hellip;)\s*\]|continue\s+reading|read\s+more(?:\s*(?:→|&rarr;|»))?|read\s+the\s+rest|keep\s+reading|appeared\s+first\s+on)",
    re.IGNORECASE,
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _utc_iso(dt: datetime | None = None) -> str:
    return (dt or _utc_now()).isoformat().replace("+00:00", "Z")


def _stable_article_id(feed_id: str, canonical_url: str) -> str:
    digest = hashlib.sha256(f"{feed_id}:{canonical_url}".encode("utf-8")).hexdigest()[:16]
    return f"art-{digest}"


def _word_estimate(html_or_text: str) -> int:
    clean = re.sub(r"<[^>]+>", " ", html_or_text or "")
    return len(re.findall(r"\S+", clean))


def _is_full_body_html(html: str) -> bool:
    if not html or not html.strip():
        return False
    wc = _word_estimate(html)
    if wc < 150:
        return False
    if wc < 400 and TRUNCATION_MARKER_RE.search(html):
        return False
    return True


def _safe_http_url(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if not trimmed or any(ord(ch) < 32 for ch in trimmed):
        return None
    try:
        parsed = urlparse(trimmed)
    except ValueError:
        return None
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        return None
    if "@" in parsed.netloc or parsed.username or parsed.password:
        return None
    try:
        hostname = parsed.hostname
    except ValueError:
        return None
    if not hostname or "%" in hostname:
        return None
    return trimmed


def _safe_urljoin(base: str, ref: Any) -> str | None:
    if not isinstance(ref, str) or not ref.strip():
        return None
    try:
        joined = urljoin(base, ref.strip())
    except ValueError:
        return None
    return _safe_http_url(joined)


async def _maybe_await(result: Any) -> Any:
    if inspect.isawaitable(result):
        return await result
    return result


def _get_sqlite_conn(db: Any) -> tuple[sqlite3.Connection | None, bool]:
    """Return (conn, should_close) if db is a SQLite connection, wrapper, or path."""
    if isinstance(db, sqlite3.Connection):
        return db, False
    if isinstance(db, (str, Path)):
        conn = sqlite3.connect(str(db))
        conn.row_factory = sqlite3.Row
        return conn, True
    for attr in ("conn", "_conn", "connection"):
        candidate = getattr(db, attr, None)
        if isinstance(candidate, sqlite3.Connection):
            return candidate, False
    db_path = getattr(db, "db_path", None) or getattr(db, "path", None)
    if isinstance(db_path, (str, Path)):
        conn = sqlite3.connect(str(db_path))
        conn.row_factory = sqlite3.Row
        return conn, True
    return None, False


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    return {row[1] if isinstance(row, tuple) else row["name"] for row in rows}


def _row_to_feed_dict(row: Any) -> dict[str, Any]:
    if isinstance(row, dict):
        d = dict(row)
    else:
        d = dict(row)
    topics = d.get("topics") or d.get("topics_json") or []
    if isinstance(topics, str):
        try:
            topics = json.loads(topics)
        except ValueError:
            topics = [t.strip() for t in topics.split(",") if t.strip()]
    return {
        "id": d.get("id") or "",
        "feedUrl": d.get("feedUrl") or d.get("feed_url") or "",
        "siteUrl": d.get("siteUrl") or d.get("site_url") or "",
        "title": d.get("title") or "Untitled Feed",
        "author": d.get("author") or "",
        "bio": d.get("bio") or "",
        "topics": topics if isinstance(topics, list) else [],
        "etag": d.get("etag"),
        "lastModified": d.get("lastModified") or d.get("last_modified"),
        "lastFetchedAt": d.get("lastFetchedAt") or d.get("last_fetched_at"),
        "nextFetchAt": d.get("nextFetchAt") or d.get("next_fetch_at"),
        "consecutiveFailures": int(d.get("consecutiveFailures") or d.get("consecutive_failures") or 0),
        "postsPerWeekAvg": float(d.get("postsPerWeekAvg") or d.get("posts_per_week_avg") or 1.0),
        "status": d.get("status") or "active",
        "lastError": d.get("lastError") or d.get("last_error") or "",
    }


async def _load_feeds(db: Any, limit: int) -> list[dict[str, Any]]:
    priority_topics: list[str] = []
    get_topics_fn = getattr(db, "get_all_selected_topics", None)
    try:
        if callable(get_topics_fn):
            topics = await _maybe_await(get_topics_fn())
            if isinstance(topics, list):
                priority_topics = [str(t) for t in topics if isinstance(t, str)]
        elif callable(getattr(db, "get_taste", None)):
            # Legacy test doubles may still implement only get_taste().
            taste = await _maybe_await(db.get_taste())
            if isinstance(taste, dict) and isinstance(taste.get("selectedTopics"), list):
                priority_topics = [str(t) for t in taste["selectedTopics"] if isinstance(t, str)]
    except Exception:
        priority_topics = []

    for method_name in ("get_feeds_due_for_sync", "list_feeds_for_sync", "get_feeds", "list_feeds"):
        fn = getattr(db, method_name, None)
        if callable(fn):
            sig = inspect.signature(fn)
            kwargs: dict[str, Any] = {}
            if "limit" in sig.parameters:
                kwargs["limit"] = limit
            if "priority_topics" in sig.parameters and priority_topics:
                kwargs["priority_topics"] = priority_topics
            rows = await _maybe_await(fn(**kwargs))
            feeds = [_row_to_feed_dict(r) for r in (rows or [])]
            return feeds[:limit]

    conn, should_close = _get_sqlite_conn(db)
    if conn is None:
        return []
    prev_factory = conn.row_factory
    try:
        conn.row_factory = sqlite3.Row
        cols = _table_columns(conn, "feeds")
        if not cols:
            return []
        order_col = "last_fetched_at" if "last_fetched_at" in cols else ("lastFetchedAt" if "lastFetchedAt" in cols else "id")
        rows = conn.execute(f"SELECT * FROM feeds ORDER BY COALESCE({order_col}, '') ASC LIMIT ?", (limit,)).fetchall()
        return [_row_to_feed_dict(r) for r in rows]
    finally:
        conn.row_factory = prev_factory
        if should_close:
            conn.close()


async def _count_degraded_feeds(db: Any) -> int:
    fn = getattr(db, "count_degraded_feeds", None)
    if callable(fn):
        return int(await _maybe_await(fn()))
    get_feeds_fn = getattr(db, "get_feeds", None)
    if callable(get_feeds_fn):
        feeds = await _maybe_await(get_feeds_fn())
        return sum(1 for f in (feeds or []) if f.get("status") in ("degraded", "dead"))
    conn, should_close = _get_sqlite_conn(db)
    if conn is None:
        return 0
    try:
        cols = _table_columns(conn, "feeds")
        if "status" not in cols:
            return 0
        row = conn.execute("SELECT COUNT(*) FROM feeds WHERE status IN ('degraded', 'dead')").fetchone()
        return int(row[0]) if row else 0
    finally:
        if should_close:
            conn.close()


def _serialize_field_candidates(article: dict[str, Any]) -> dict[str, Any]:
    topics_json = json.dumps(article.get("topics") or [])
    hero_image_json = json.dumps(article.get("heroImage")) if article.get("heroImage") is not None else None
    code_json = json.dumps(article.get("codePreviewSnippet")) if article.get("codePreviewSnippet") is not None else None
    blocks_json = json.dumps(article.get("blocks") or [])
    slides_json = json.dumps(article.get("slides") or [])
    outbound_json = json.dumps(article.get("outboundDomains") or [])

    return {
        "id": article["id"],
        "feed_id": article["feedId"],
        "feedId": article["feedId"],
        "canonical_url": article["canonicalUrl"],
        "canonicalUrl": article["canonicalUrl"],
        "title": article["title"],
        "author": article.get("author") or "",
        "published_at": article["publishedAt"],
        "publishedAt": article["publishedAt"],
        "ingested_at": article["ingestedAt"],
        "ingestedAt": article["ingestedAt"],
        "word_count": article["wordCount"],
        "wordCount": article["wordCount"],
        "estimated_read_minutes": article["estimatedReadMinutes"],
        "estimatedReadMinutes": article["estimatedReadMinutes"],
        "is_evergreen": 1 if article.get("isEvergreen") else 0,
        "isEvergreen": 1 if article.get("isEvergreen") else 0,
        "language": article.get("language") or "en",
        "topics": topics_json,
        "topics_json": topics_json,
        "hero_archetype": article["heroArchetype"],
        "heroArchetype": article["heroArchetype"],
        "hero_image": hero_image_json,
        "heroImage": hero_image_json,
        "hero_image_json": hero_image_json,
        "hook_excerpt": article["hookExcerpt"],
        "hookExcerpt": article["hookExcerpt"],
        "code_preview_snippet": code_json,
        "codePreviewSnippet": code_json,
        "code_preview_json": code_json,
        "carousel_mode": article["carouselMode"],
        "carouselMode": article["carouselMode"],
        "total_carousel_slides": article.get("totalCarouselSlides", 1),
        "totalCarouselSlides": article.get("totalCarouselSlides", 1),
        "blocks": blocks_json,
        "blocks_json": blocks_json,
        "slides": slides_json,
        "slides_json": slides_json,
        "reader_html": article["readerHtml"],
        "readerHtml": article["readerHtml"],
        "outbound_domains": outbound_json,
        "outboundDomains": outbound_json,
        "outbound_domains_json": outbound_json,
        "quality_score": article["qualityScore"],
        "qualityScore": article["qualityScore"],
    }


async def _upsert_article(db: Any, article: dict[str, Any]) -> None:
    fn = getattr(db, "upsert_article", None)
    if callable(fn):
        await _maybe_await(fn(article))
        return

    conn, should_close = _get_sqlite_conn(db)
    if conn is None:
        return
    try:
        cols = _table_columns(conn, "articles")
        if not cols:
            return
        candidates = _serialize_field_candidates(article)
        insert_cols = [c for c in candidates if c in cols]
        if "id" not in insert_cols:
            return
        placeholders = ", ".join(["?"] * len(insert_cols))
        col_list = ", ".join(insert_cols)
        update_cols = [c for c in insert_cols if c != "id"]
        update_clause = ", ".join(
            f"{c} = COALESCE(NULLIF(articles.{c}, ''), excluded.{c})"
            if c in ("published_at", "publishedAt")
            else f"{c} = excluded.{c}"
            for c in update_cols
        )
        values = [candidates[c] for c in insert_cols]
        sql = f"INSERT INTO articles ({col_list}) VALUES ({placeholders}) ON CONFLICT(id) DO UPDATE SET {update_clause}"
        conn.execute(sql, values)
        conn.commit()
    finally:
        if should_close:
            conn.close()


async def _update_feed_sync_state(db: Any, feed: dict[str, Any], updates: dict[str, Any]) -> None:
    feed_id = feed["id"]
    for method_name in ("update_feed_sync_state", "update_feed_sync", "update_feed"):
        fn = getattr(db, method_name, None)
        if callable(fn):
            await _maybe_await(fn(feed_id, updates))
            return

    upsert_feed_fn = getattr(db, "upsert_feed", None)
    if callable(upsert_feed_fn):
        await _maybe_await(upsert_feed_fn({**feed, **updates}))
        return

    conn, should_close = _get_sqlite_conn(db)
    if conn is None:
        return
    try:
        cols = _table_columns(conn, "feeds")
        if not cols:
            return
        key_map = {
            "etag": ["etag"],
            "lastModified": ["last_modified", "lastModified"],
            "lastFetchedAt": ["last_fetched_at", "lastFetchedAt"],
            "nextFetchAt": ["next_fetch_at", "nextFetchAt"],
            "consecutiveFailures": ["consecutive_failures", "consecutiveFailures"],
            "status": ["status"],
            "lastError": ["last_error", "lastError"],
        }
        assignments: list[str] = []
        values: list[Any] = []
        for key, val in updates.items():
            for col in key_map.get(key, [key]):
                if col in cols:
                    assignments.append(f"{col} = ?")
                    values.append(val)
                    break
        if assignments:
            values.append(feed_id)
            conn.execute(f"UPDATE feeds SET {', '.join(assignments)} WHERE id = ?", values)
            conn.commit()
    finally:
        if should_close:
            conn.close()


async def _invoke_feed_fetcher(
    fetcher: Callable[..., Any],
    client: httpx.AsyncClient,
    feed: dict[str, Any],
) -> Any:
    sig = inspect.signature(fetcher)
    params = list(sig.parameters.keys())
    if len(params) >= 2 and params[0] in ("client", "http_client"):
        return await _maybe_await(fetcher(client, feed))
    if params and params[0] == "feed" and "etag" not in params:
        return await _maybe_await(fetcher(feed))
    kwargs: dict[str, Any] = {}
    if "etag" in params:
        kwargs["etag"] = feed.get("etag")
    if "last_modified" in params:
        kwargs["last_modified"] = feed.get("lastModified")
    return await _maybe_await(fetcher(feed["feedUrl"], **kwargs))


def _normalize_fetch_result(raw_result: Any) -> tuple[bool, bool, dict[str, Any], list[dict[str, Any]]]:
    """Normalize feed_fetcher return value into (not_modified, is_error, meta, entries)."""
    if isinstance(raw_result, tuple) and len(raw_result) == 2:
        entries, meta = raw_result
        meta_dict = meta if isinstance(meta, dict) else {}
        status = meta_dict.get("status")
        not_mod = bool(meta_dict.get("not_modified") or status in (304, "not_modified"))
        is_err = status in ("error", "blocked")
        return not_mod, is_err, meta_dict, list(entries or [])

    if isinstance(raw_result, dict):
        status = raw_result.get("status")
        not_mod = bool(raw_result.get("not_modified") or status in (304, "not_modified"))
        is_err = status in ("error", "blocked")
        entries = raw_result.get("entries") or raw_result.get("items") or []
        return not_mod, is_err, raw_result, list(entries)

    if isinstance(raw_result, list):
        return False, False, {}, raw_result

    return False, False, {}, []


def _count_articles_sync(db: Any) -> int | None:
    fn = getattr(db, "count_articles", None)
    if callable(fn) and not inspect.iscoroutinefunction(fn):
        try:
            return int(fn())
        except Exception:
            return None
    conn, should_close = _get_sqlite_conn(db)
    if conn is None:
        return None
    try:
        cols = _table_columns(conn, "articles")
        if not cols:
            return None
        row = conn.execute("SELECT COUNT(*) FROM articles").fetchone()
        return int(row[0]) if row else 0
    except Exception:
        return None
    finally:
        if should_close:
            conn.close()


async def _has_stored_article(db: Any, feed_id: str, canonical_url: str) -> bool:
    fn = getattr(db, "has_stored_article", None)
    if callable(fn):
        return bool(await _maybe_await(fn(feed_id, canonical_url)))
    conn, should_close = _get_sqlite_conn(db)
    if conn is None:
        return False
    try:
        cols = _table_columns(conn, "articles")
        feed_col = "feed_id" if "feed_id" in cols else ("feedId" if "feedId" in cols else None)
        url_col = "canonical_url" if "canonical_url" in cols else ("canonicalUrl" if "canonicalUrl" in cols else None)
        if not (feed_col and url_col):
            return False
        row = conn.execute(
            f"SELECT 1 FROM articles WHERE {feed_col} = ? AND {url_col} = ? LIMIT 1",
            (feed_id, canonical_url),
        ).fetchone()
        return row is not None
    finally:
        if should_close:
            conn.close()


async def _has_full_article(db: Any, feed_id: str, canonical_url: str) -> bool:
    fn = getattr(db, "has_full_article", None)
    if callable(fn):
        return bool(await _maybe_await(fn(feed_id, canonical_url, min_words=150)))
    conn, should_close = _get_sqlite_conn(db)
    if conn is None:
        return False
    try:
        cols = _table_columns(conn, "articles")
        feed_col = "feed_id" if "feed_id" in cols else ("feedId" if "feedId" in cols else None)
        url_col = "canonical_url" if "canonical_url" in cols else ("canonicalUrl" if "canonicalUrl" in cols else None)
        wc_col = "word_count" if "word_count" in cols else ("wordCount" if "wordCount" in cols else None)
        if not (feed_col and url_col and wc_col):
            return False
        row = conn.execute(
            f"SELECT 1 FROM articles WHERE {feed_col} = ? AND {url_col} = ? AND {wc_col} >= 150 LIMIT 1",
            (feed_id, canonical_url),
        ).fetchone()
        return row is not None
    finally:
        if should_close:
            conn.close()


async def _fetch_article_html(
    client: httpx.AsyncClient,
    url: str,
    host_locks: dict[str, asyncio.Lock] | None = None,
) -> str:
    if not await asyncio.to_thread(config.is_safe_public_url, url):
        return ""

    locks = host_locks if host_locks is not None else {}
    current_url = url

    for _ in range(MAX_REDIRECTS + 1):
        host = (urlparse(current_url).hostname or "").lower()
        lock = locks.setdefault(host, asyncio.Lock())
        async with lock:
            if hasattr(client, "stream"):
                async with client.stream("GET", current_url, follow_redirects=False) as resp:
                    if resp.status_code in (301, 302, 303, 307, 308):
                        location = resp.headers.get("location")
                        if not location:
                            return ""
                        next_url = _safe_urljoin(current_url, location)
                        if not next_url:
                            return ""
                        if (
                            urlparse(current_url).scheme.lower() == "https"
                            and urlparse(next_url).scheme.lower() != "https"
                        ):
                            return ""
                        if not await asyncio.to_thread(config.is_safe_public_url, next_url):
                            return ""
                        current_url = next_url
                        continue
                    resp.raise_for_status()
                    content_type = resp.headers.get("content-type", "").lower()
                    if content_type and "html" not in content_type and "xml" not in content_type and "text" not in content_type:
                        return ""
                    content_length = resp.headers.get("content-length")
                    if content_length and content_length.isdigit() and int(content_length) > MAX_ARTICLE_BYTES:
                        return ""
                    chunks: list[bytes] = []
                    total = 0
                    async for chunk in resp.aiter_bytes():
                        total += len(chunk)
                        if total > MAX_ARTICLE_BYTES:
                            return ""
                        chunks.append(chunk)
                    raw_bytes = b"".join(chunks)
                    encoding = resp.encoding or "utf-8"
                    return raw_bytes.decode(encoding, errors="replace")
            else:
                resp = await client.get(current_url)
                resp.raise_for_status()
                content_type = resp.headers.get("content-type", "").lower()
                if content_type and "html" not in content_type and "xml" not in content_type and "text" not in content_type:
                    return ""
                if len(resp.content) > MAX_ARTICLE_BYTES:
                    return ""
                return resp.text
    return ""


class SyncManager:
    """Tracks live background feed synchronization state safely for UI status endpoints."""

    def __init__(self, db: Any) -> None:
        self.db = db
        self.status: str = "idle"
        self.completedCount: int = 0
        self.totalCount: int = 0
        self.articlesAdded: int = 0
        self.cachedArticleCount: int = _count_articles_sync(db) or 0
        self.startedAt: str | None = None
        self.lastCompletedAt: str | None = None
        self.degradedFeedCount: int = 0
        get_last_sync = getattr(db, "get_last_sync", None)
        if callable(get_last_sync) and not inspect.iscoroutinefunction(get_last_sync):
            try:
                last_sync = get_last_sync()
                if isinstance(last_sync, dict):
                    self.lastCompletedAt = last_sync.get("completedAt")
            except Exception:
                pass
        count_degraded = getattr(db, "count_degraded_feeds", None)
        if callable(count_degraded) and not inspect.iscoroutinefunction(count_degraded):
            try:
                self.degradedFeedCount = int(count_degraded())
            except Exception:
                pass
        self._lock = asyncio.Lock()

    def get_status(self) -> dict[str, Any]:
        live_cached = _count_articles_sync(self.db)
        if live_cached is not None:
            self.cachedArticleCount = live_cached
        active_job = (
            {
                "kind": "deck-refresh",
                "startedAt": self.startedAt,
                "completedCount": self.completedCount,
                "totalCount": self.totalCount,
                "articlesAdded": self.articlesAdded,
            }
            if self.status == "syncing"
            else None
        )
        return {
            "status": self.status,
            "completedCount": self.completedCount,
            "totalCount": self.totalCount,
            "articlesAdded": self.articlesAdded,
            "cachedArticleCount": self.cachedArticleCount,
            "cachedDeckCount": self.cachedArticleCount,
            "startedAt": self.startedAt,
            "lastCompletedAt": self.lastCompletedAt,
            "degradedFeedCount": self.degradedFeedCount,
            "activeJob": active_job,
        }

    async def sync_once(
        self,
        limit: int = 30,
        feed_fetcher: Callable[..., Any] | None = None,
    ) -> dict[str, Any]:
        if self._lock.locked():
            return self.get_status()
        async with self._lock:
            return await _run_sync(self, self.db, limit=limit, feed_fetcher=feed_fetcher)


async def _run_sync(
    manager: SyncManager,
    db: Any,
    limit: int = 30,
    feed_fetcher: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    if feed_fetcher is None:
        from backend.rss import fetch_feed as default_fetcher
        fetcher = default_fetcher
        is_custom_fetcher = False
    else:
        fetcher = feed_fetcher
        is_custom_fetcher = True

    feeds = await _load_feeds(db, max(1, int(limit)))
    manager.status = "syncing"
    manager.startedAt = _utc_iso()
    manager.completedCount = 0
    manager.totalCount = len(feeds)
    manager.articlesAdded = 0

    articles_upserted = 0
    feeds_succeeded = 0
    feeds_failed = 0
    degraded_in_run = 0

    feed_sem = asyncio.Semaphore(6)
    article_sem = asyncio.Semaphore(6)
    extraction_sem = asyncio.Semaphore(4)
    host_locks: dict[str, asyncio.Lock] = {}
    db_lock = asyncio.Lock()

    async def process_entry(
        client: httpx.AsyncClient,
        feed: dict[str, Any],
        entry: dict[str, Any],
        now: datetime,
    ) -> bool:
        feed_id = feed["id"]
        entry_url = _safe_http_url(
            entry.get("canonicalUrl") or entry.get("url") or entry.get("link")
        )
        if not entry_url or not config.is_public_http_url_syntax(entry_url):
            return False

        async with db_lock:
            already_cached = await _has_full_article(db, feed_id, entry_url)
        if already_cached:
            return False

        entry_title = (entry.get("title") or "").strip()
        entry_html = (
            entry.get("raw_html")
            or entry.get("content_html")
            or entry.get("content")
            or entry.get("html")
            or entry.get("summary_html")
            or entry.get("summary")
            or ""
        )

        async with article_sem:
            raw_page_html = entry_html
            if not _is_full_body_html(entry_html) and not (is_custom_fetcher and entry_html.strip()):
                try:
                    fetched = await _fetch_article_html(client, entry_url, host_locks)
                    if fetched.strip():
                        raw_page_html = fetched
                except (httpx.HTTPError, OSError):
                    raw_page_html = entry_html

            async with extraction_sem:
                extracted = await asyncio.to_thread(
                    extract_article_from_html,
                    raw_page_html,
                    url=entry_url,
                    fallback_title=entry_title,
                    fallback_html=entry_html,
                    fallback_hero_image=entry.get("image_url") or entry.get("imageUrl"),
                )

        now_iso = _utc_iso(now)
        ext_id = entry.get("externalId") or entry.get("external_id") or entry_url
        article_id = entry.get("id") or _stable_article_id(feed_id, ext_id)
        published_at = (
            entry.get("publishedAt")
            or entry.get("published_at")
            or entry.get("published")
            or now_iso
        )
        article_record = {
            **extracted,
            "id": article_id,
            "feedId": feed_id,
            "externalId": ext_id,
            "author": entry.get("author") or feed.get("author") or "",
            "publishedAt": published_at,
            "ingestedAt": now_iso,
            "isEvergreen": bool(entry.get("isEvergreen", False)),
            "language": entry.get("language") or extracted.get("language") or "en",
            "topics": entry.get("topics") or feed.get("topics") or [],
            "outboundBlogUrls": [
                f"https://{dom}" for dom in extracted.get("outboundDomains") or []
            ],
        }
        async with db_lock:
            get_feed = getattr(db, "get_feed", None)
            if callable(get_feed):
                current_feed = await _maybe_await(get_feed(feed_id))
                if not current_feed or current_feed.get("status") == "removed":
                    return False
            if await _has_full_article(db, feed_id, entry_url):
                return False
            await _upsert_article(db, article_record)
        return True

    async def process_feed(client: httpx.AsyncClient, feed: dict[str, Any]) -> None:
        nonlocal articles_upserted, feeds_succeeded, feeds_failed, degraded_in_run
        feed_id = feed["id"]
        feed_url = _safe_http_url(feed.get("feedUrl"))
        now = _utc_now()
        if not feed_id or not feed_url:
            async with db_lock:
                manager.completedCount += 1
            return

        try:
            async with feed_sem:
                if is_custom_fetcher:
                    raw_res = await _invoke_feed_fetcher(fetcher, client, feed)
                else:
                    feed_host = (urlparse(feed_url).hostname or "").lower()
                    h_lock = host_locks.setdefault(feed_host, asyncio.Lock())
                    async with h_lock:
                        raw_res = await _invoke_feed_fetcher(fetcher, client, feed)

            not_modified, is_error, meta, entries = _normalize_fetch_result(raw_res)
            if is_error:
                raise RuntimeError(meta.get("error") or f"Feed status: {meta.get('status')}")

            if not not_modified and entries:
                candidates: list[dict[str, Any]] = []
                async with db_lock:
                    for entry in entries:
                        entry_url = _safe_http_url(
                            entry.get("canonicalUrl")
                            or entry.get("url")
                            or entry.get("link")
                        )
                        if not entry_url:
                            continue
                        if await _has_full_article(db, feed_id, entry_url):
                            continue
                        candidates.append(entry)
                        if len(candidates) >= MAX_ENTRIES_PER_FEED_SYNC:
                            break
                batch = candidates
                entry_results = await asyncio.gather(
                    *(process_entry(client, feed, entry, now) for entry in batch),
                    return_exceptions=True,
                )
                entry_failures = [r for r in entry_results if isinstance(r, BaseException)]
                for failure in entry_failures:
                    logger.warning("Feed %s entry processing failed: %s", feed_id, failure)
                added_for_feed = sum(1 for r in entry_results if r is True)
                if added_for_feed:
                    async with db_lock:
                        articles_upserted += added_for_feed
                        manager.articlesAdded = articles_upserted
                if entry_results and len(entry_failures) == len(entry_results):
                    raise RuntimeError(
                        f"All {len(entry_results)} entries failed for feed {feed_id}"
                    )

            # Adaptive polling interval: 2h for active feeds, 12h for quiet blogs
            posts_per_week = float(feed.get("postsPerWeekAvg") or 1.0)
            hours = 2 if posts_per_week >= 3.0 else 12
            async with db_lock:
                await _update_feed_sync_state(
                    db,
                    feed,
                    {
                        "etag": meta.get("etag") or feed.get("etag"),
                        "lastModified": meta.get("last_modified") or meta.get("lastModified") or feed.get("lastModified"),
                        "lastFetchedAt": _utc_iso(now),
                        "nextFetchAt": _utc_iso(now + timedelta(hours=hours)),
                        "consecutiveFailures": 0,
                        "status": "active",
                        "lastError": "",
                    },
                )
                feeds_succeeded += 1
        except Exception as exc:
            failures = int(feed.get("consecutiveFailures") or 0) + 1
            # Keep long-failing feeds recoverable with capped backoff instead of a permanent "dead" lock.
            status = "degraded"
            backoff_hours = min(48, 2 ** min(failures, 6))
            error_message = str(exc).strip()[:500] or "Feed sync failed"
            async with db_lock:
                degraded_in_run += 1
                feeds_failed += 1
                await _update_feed_sync_state(
                    db,
                    feed,
                    {
                        "lastFetchedAt": _utc_iso(now),
                        "nextFetchAt": _utc_iso(now + timedelta(hours=backoff_hours)),
                        "consecutiveFailures": failures,
                        "status": status,
                        "lastError": error_message,
                    },
                )
        finally:
            async with db_lock:
                manager.completedCount += 1

    run_error: Exception | None = None
    try:
        async with httpx.AsyncClient(
            headers={"User-Agent": USER_AGENT},
            timeout=httpx.Timeout(10.0, connect=5.0),
            follow_redirects=False,
            transport=config.create_ssrf_safe_transport(),
        ) as client:
            await asyncio.gather(*(process_feed(client, feed) for feed in feeds))

        db_degraded = await _count_degraded_feeds(db)
        manager.degradedFeedCount = max(degraded_in_run, db_degraded)
        live_cached = _count_articles_sync(db)
        if live_cached is not None:
            manager.cachedArticleCount = live_cached
    except Exception as exc:
        run_error = exc
        logger.exception("Sync run failed")
    finally:
        manager.status = "idle"
        manager.lastCompletedAt = _utc_iso()
        record_fn = getattr(db, "record_sync_run", None)
        if callable(record_fn):
            try:
                await _maybe_await(
                    record_fn(
                        kind="deck-refresh",
                        status="failed" if run_error is not None else "completed",
                        started_at=manager.startedAt,
                        completed_at=manager.lastCompletedAt,
                        feeds_total=manager.totalCount,
                        feeds_succeeded=feeds_succeeded,
                        feeds_failed=feeds_failed,
                        articles_added=articles_upserted,
                        notes=str(run_error)[:500] if run_error is not None else None,
                    )
                )
            except Exception:
                logger.exception("Could not record sync run")
    if run_error is not None:
        raise run_error

    return {
        **manager.get_status(),
        "feedsProcessed": manager.completedCount,
        "articlesUpserted": articles_upserted,
    }


async def sync_once(
    db: Any,
    limit: int = 30,
    feed_fetcher: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """Run a single polite feed sync pass and upsert extracted articles into SQLite."""
    manager = SyncManager(db)
    return await manager.sync_once(limit=limit, feed_fetcher=feed_fetcher)


def _build_cli_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Riffle background feed sync worker")
    parser.add_argument("--sync-once", action="store_true", help="Run a single feed sync cycle and exit")
    parser.add_argument("--limit", type=int, default=30, help="Maximum number of feeds to poll in this run")
    parser.add_argument("--db", type=str, default=None, help="Path to SQLite database file")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_cli_parser()
    args = parser.parse_args(argv)
    if not args.sync_once:
        parser.print_help()
        return 1

    db_target: Any = args.db
    try:
        from backend import db as db_module
        if hasattr(db_module, "Database"):
            db_target = db_module.Database(args.db)
            if hasattr(db_target, "init_and_seed"):
                db_target.init_and_seed()
        elif db_target is None and hasattr(db_module, "get_db"):
            db_target = db_module.get_db()
    except ImportError:
        if db_target is None:
            db_target = "riffle.db"

    result = asyncio.run(sync_once(db_target, limit=args.limit))
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
