"""Background feed sync manager and CLI worker for Riffle."""

from __future__ import annotations

import argparse
import asyncio
from datetime import datetime, timedelta, timezone
import hashlib
import json
import logging
from pathlib import Path
import re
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
    return config.clean_public_http_url(raw)


def _safe_urljoin(base: str, ref: Any) -> str | None:
    if not isinstance(ref, str) or not ref.strip():
        return None
    try:
        joined = urljoin(base, ref.strip())
    except ValueError:
        return None
    return _safe_http_url(joined)


async def _safe_redirect_target(current_url: str, location: str | None) -> str | None:
    if not location:
        return None
    next_url = _safe_urljoin(current_url, location)
    if not next_url:
        return None
    if (
        urlparse(current_url).scheme.lower() == "https"
        and urlparse(next_url).scheme.lower() != "https"
    ):
        return None
    if not await asyncio.to_thread(config.is_safe_public_url, next_url):
        return None
    return next_url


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
                        next_url = await _safe_redirect_target(
                            current_url, resp.headers.get("location")
                        )
                        if not next_url:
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
                if resp.status_code in (301, 302, 303, 307, 308):
                    next_url = await _safe_redirect_target(
                        current_url, resp.headers.get("location")
                    )
                    if not next_url:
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
                # Fallback clients without streaming support are capped after load.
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
        self.cachedArticleCount: int = int(db.count_articles())
        self.startedAt: str | None = None
        self.lastCompletedAt: str | None = None
        last_sync = db.get_last_sync()
        self.lastCompletedAt = last_sync.get("completedAt") if isinstance(last_sync, dict) else None
        self.degradedFeedCount: int = int(db.count_degraded_feeds())
        self._lock = asyncio.Lock()

    def get_status(self) -> dict[str, Any]:
        self.cachedArticleCount = int(self.db.count_articles())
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

    feeds = db.get_feeds_due_for_sync(
        limit=max(1, int(limit)),
        priority_topics=db.get_all_selected_topics(),
    )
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
        if not entry_url:
            return False

        async with db_lock:
            already_cached = db.has_full_article(feed_id, entry_url, min_words=150)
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
            current_feed = db.get_feed(feed_id)
            if not current_feed or current_feed.get("status") == "removed":
                return False
            if db.has_full_article(feed_id, entry_url, min_words=150):
                return False
            db.upsert_article(article_record)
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
                    raw_res = await fetcher(client, feed)
                else:
                    feed_host = (urlparse(feed_url).hostname or "").lower()
                    h_lock = host_locks.setdefault(feed_host, asyncio.Lock())
                    async with h_lock:
                        raw_res = await fetcher(client, feed)

            if not isinstance(raw_res, dict):
                raise RuntimeError("Feed fetcher returned an invalid response")
            meta = raw_res
            status = meta.get("status")
            if status in ("error", "blocked"):
                raise RuntimeError(meta.get("error") or f"Feed status: {status}")
            not_modified = bool(meta.get("not_modified") or status in (304, "not_modified"))
            entries = list(meta.get("entries") or [])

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
                        if db.has_full_article(feed_id, entry_url, min_words=150):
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
            icon_raw = meta.get("icon_url") or meta.get("iconUrl") or ""
            icon_url = config.clean_public_http_url(icon_raw) if icon_raw else None
            async with db_lock:
                if icon_url:
                    db.update_feed_metadata(
                        feed_id,
                        {"iconUrl": icon_url, "iconFetchedAt": _utc_iso(now)},
                    )
                db.update_feed_sync_state(
                    feed_id,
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
                db.update_feed_sync_state(
                    feed_id,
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
    cancelled = False
    try:
        async with httpx.AsyncClient(
            headers={"User-Agent": USER_AGENT},
            timeout=httpx.Timeout(10.0, connect=5.0),
            follow_redirects=False,
            transport=config.create_ssrf_safe_transport(),
        ) as client:
            await asyncio.gather(*(process_feed(client, feed) for feed in feeds))

        manager.degradedFeedCount = max(degraded_in_run, int(db.count_degraded_feeds()))
        manager.cachedArticleCount = int(db.count_articles())
    except asyncio.CancelledError:
        cancelled = True
        raise
    except Exception as exc:
        run_error = exc
        logger.exception("Sync run failed")
    finally:
        manager.status = "idle"
        manager.lastCompletedAt = _utc_iso()
        try:
            db.record_sync_run(
                kind="deck-refresh",
                status=(
                    "cancelled"
                    if cancelled
                    else ("failed" if run_error is not None else "completed")
                ),
                started_at=manager.startedAt,
                completed_at=manager.lastCompletedAt,
                feeds_total=manager.totalCount,
                feeds_succeeded=feeds_succeeded,
                feeds_failed=feeds_failed,
                articles_added=articles_upserted,
                notes=(
                    "Cancelled"
                    if cancelled
                    else (str(run_error)[:500] if run_error is not None else None)
                ),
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

    from backend import db as db_module

    db_target = db_module.Database(args.db)
    db_target.init_and_seed()
    result = asyncio.run(sync_once(db_target, limit=args.limit))
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
