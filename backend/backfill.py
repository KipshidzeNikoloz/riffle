"""Opt-in sitemap backfill: documented sitemap URLs only, robots-aware, capped and resumable."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import logging
import re
from typing import Any
from urllib.parse import urljoin, urlparse
from urllib.robotparser import RobotFileParser

import httpx
from lxml import etree

from . import config, extractor

logger = logging.getLogger(__name__)
MAX_SITEMAP_BYTES = 2 * 1024 * 1024
MAX_ARTICLE_BYTES = 3 * 1024 * 1024
MAX_REDIRECTS = 4
MAX_SITEMAPS = 10
BACKFILL_TIMEOUT = httpx.Timeout(12.0, connect=5.0)
_LASTMOD_RE = re.compile(r"^\d{4}-\d{2}-\d{2}(?:[T ].*)?$")


def _try_urljoin(base: str, ref: str) -> str | None:
    try:
        return urljoin(base, ref)
    except ValueError:
        return None


@dataclass
class BackfillError(Exception):
    status_code: int
    message: str

    def __str__(self) -> str:
        return self.message


def _utc_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _stable_article_id(feed_id: str, canonical_url: str) -> str:
    digest = hashlib.sha256(f"{feed_id}:{canonical_url}".encode("utf-8")).hexdigest()[:16]
    return f"art-{digest}"


def _valid_http_url(raw: Any) -> str:
    if not isinstance(raw, str):
        raise BackfillError(400, "A valid http(s) URL is required")
    trimmed = raw.strip()
    if not trimmed or any(ord(ch) < 32 for ch in trimmed):
        raise BackfillError(400, "A valid http(s) URL is required")
    try:
        parsed = urlparse(trimmed)
    except ValueError as exc:
        raise BackfillError(400, "A valid http(s) URL is required") from exc
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise BackfillError(400, "A valid http(s) URL is required")
    return trimmed


def validate_sitemap_url(feed: dict[str, Any], sitemap_url: str) -> str:
    """Enforce same-site sitemap URLs so backfill never crawls arbitrary hosts."""
    target = _valid_http_url(sitemap_url)
    base_raw = feed.get("siteUrl") or feed.get("feedUrl") or ""
    try:
        base_host = (urlparse(str(base_raw)).hostname or "").lower().removeprefix("www.")
        target_host = (urlparse(target).hostname or "").lower().removeprefix("www.")
    except ValueError as exc:
        raise BackfillError(400, "Invalid site host") from exc
    if not base_host or not target_host:
        raise BackfillError(400, "Invalid site host")
    if not (target_host == base_host or target_host.endswith("." + base_host)):
        raise BackfillError(400, "Sitemap must be on the feed site host")
    return target


async def _allowed(url: str) -> bool:
    if not isinstance(url, str) or not url.strip() or len(url.strip()) > 2048:
        return False
    try:
        parsed = urlparse(url.strip())
    except ValueError:
        return False
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        return False
    return await asyncio.to_thread(config.is_safe_public_url, url.strip())


async def _fetch(
    client: httpx.AsyncClient,
    url: str,
    max_bytes: int,
    *,
    optional: bool = False,
    feed: dict[str, Any] | None = None,
) -> bytes | None:
    def _validate_host(target: str) -> None:
        if feed is not None:
            validate_sitemap_url(feed, target)

    if not await _allowed(url):
        if optional:
            return None
        raise BackfillError(400, "URL is not allowed")
    _validate_host(url)
    current = url.strip()
    for _ in range(MAX_REDIRECTS + 1):
        async with client.stream("GET", current) as response:
            status = response.status_code
            if status in (301, 302, 303, 307, 308):
                location = response.headers.get("location")
                if not location:
                    raise BackfillError(502, "Redirect missing Location header")
                next_url = _try_urljoin(current, location)
                if next_url is None:
                    raise BackfillError(502, "Invalid redirect target")
                if not await _allowed(next_url):
                    raise BackfillError(400, "Redirect target is not allowed")
                _validate_host(next_url)
                current = next_url
                continue
            if optional and status in (401, 403, 404, 410):
                return None
            if status < 200 or status >= 300:
                raise BackfillError(502, f"Upstream returned HTTP {status}")
            declared = response.headers.get("content-length")
            if declared and declared.strip().isdigit() and int(declared.strip()) > max_bytes:
                raise BackfillError(413, "Response exceeds size limit")
            chunks: list[bytes] = []
            total = 0
            async for chunk in response.aiter_bytes():
                total += len(chunk)
                if total > max_bytes:
                    raise BackfillError(413, "Response exceeds size limit")
                chunks.append(chunk)
            return b"".join(chunks)
    raise BackfillError(502, "Too many redirects")


def parse_sitemap(data: bytes) -> tuple[str, list[tuple[str, str]]]:
    if not data:
        raise BackfillError(400, "Empty sitemap")
    parser = etree.XMLParser(resolve_entities=False, no_network=True, recover=False)
    try:
        root = etree.fromstring(data, parser=parser)
    except etree.XMLSyntaxError as exc:
        raise BackfillError(400, "Invalid sitemap XML") from exc
    if root is None or not isinstance(root.tag, str):
        raise BackfillError(400, "Invalid sitemap XML")
    kind = etree.QName(root).localname.lower()
    if kind not in ("urlset", "sitemapindex"):
        raise BackfillError(400, "Unsupported sitemap document")
    entry_tag = "url" if kind == "urlset" else "sitemap"
    entries: list[tuple[str, str]] = []
    for child in root:
        if not isinstance(child.tag, str):
            continue
        if etree.QName(child).localname.lower() != entry_tag:
            continue
        loc = ""
        lastmod = ""
        for node in child:
            if not isinstance(node.tag, str):
                continue
            name = etree.QName(node).localname.lower()
            if name == "loc":
                loc = (node.text or "").strip()
            elif name == "lastmod":
                lastmod = (node.text or "").strip()
        if loc:
            entries.append((loc, lastmod))
    return kind, entries


def _robots_allows(robots_text: str, user_agent: str, url: str) -> bool:
    if not robots_text.strip():
        return True
    parser = RobotFileParser()
    parser.parse(robots_text.splitlines())
    return parser.can_fetch(user_agent, url)


def _normalize_lastmod(raw: str) -> str:
    value = (raw or "").strip()
    if not value or not _LASTMOD_RE.match(value):
        return ""
    if "T" not in value and " " not in value:
        return f"{value}T00:00:00Z"
    if value.endswith("Z"):
        return value
    if value.endswith("+00:00"):
        return value[:-6] + "Z"
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return ""


async def run_backfill_run(
    database: Any,
    run_id: int,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
    delay_seconds: float = 1.0,
) -> dict[str, Any] | None:
    run = database.get_backfill_run(run_id)
    if run is None:
        return None
    if run["status"] in ("completed", "failed"):
        return run
    feed = database.get_feed(run["feedId"])
    if feed is None or feed.get("status") == "removed":
        return database.update_backfill_run(
            run_id, status="failed", error="Feed removed" if feed else "Feed not found", completed_at=_utc_iso()
        )
    database.update_backfill_run(run_id, status="running", error="", started_at=_utc_iso())
    client_kwargs: dict[str, Any] = {
        "headers": {"User-Agent": config.USER_AGENT},
        "timeout": BACKFILL_TIMEOUT,
        "follow_redirects": False,
    }
    if transport is not None:
        client_kwargs["transport"] = transport
    else:
        client_kwargs["transport"] = config.create_ssrf_safe_transport()

    try:
        source_url = validate_sitemap_url(feed, run["sourceUrl"])
        async with httpx.AsyncClient(**client_kwargs) as client:
            parsed_source = urlparse(source_url)
            robots_url = f"{parsed_source.scheme}://{parsed_source.netloc}/robots.txt"
            robots_text = ""
            robots_parser: RobotFileParser | None = None
            robots_bytes = await _fetch(
                client, robots_url, MAX_SITEMAP_BYTES, optional=True, feed=feed
            )
            if robots_bytes:
                robots_text = robots_bytes.decode("utf-8", errors="replace")
                robots_parser = RobotFileParser()
                robots_parser.parse(robots_text.splitlines())

            effective_delay = max(0.0, float(delay_seconds or 0.0))
            if robots_parser is not None:
                try:
                    crawl = robots_parser.crawl_delay(config.USER_AGENT)
                    if crawl is None:
                        crawl = robots_parser.crawl_delay("Riffle")
                    if crawl is not None:
                        effective_delay = max(effective_delay, min(10.0, float(crawl)))
                except Exception:
                    pass

            queue = [source_url]
            seen_sitemaps: set[str] = set()
            page_entries: list[tuple[str, str]] = []
            seen_pages: set[str] = set()
            while queue and len(seen_sitemaps) < MAX_SITEMAPS:
                sitemap_url = queue.pop(0)
                if sitemap_url in seen_sitemaps:
                    continue
                seen_sitemaps.add(sitemap_url)
                if not await _allowed(sitemap_url):
                    raise BackfillError(400, "Sitemap URL is not allowed")
                data = await _fetch(client, sitemap_url, MAX_SITEMAP_BYTES, feed=feed)
                assert data is not None
                kind, items = parse_sitemap(data)
                if kind == "sitemapindex":
                    for loc, _ in items:
                        child = _try_urljoin(sitemap_url, loc)
                        if not child:
                            continue
                        try:
                            child = validate_sitemap_url(feed, child)
                        except BackfillError:
                            continue
                        queue.append(child)
                else:
                    for loc, lastmod in items:
                        page_url = _try_urljoin(sitemap_url, loc)
                        if not page_url:
                            continue
                        try:
                            page_url = validate_sitemap_url(feed, page_url)
                        except BackfillError:
                            continue
                        if page_url in seen_pages:
                            continue
                        seen_pages.add(page_url)
                        page_entries.append((page_url, lastmod))

            cursor = run.get("cursor") or ""
            if cursor:
                for idx, (page_url, _) in enumerate(page_entries):
                    if page_url == cursor:
                        page_entries = page_entries[idx + 1 :]
                        break
            seen = int(run.get("itemsSeen") or 0)
            added = int(run.get("itemsAdded") or 0)
            max_items = int(run.get("maxItems") or 20)
            last_cursor = cursor
            for page_url, lastmod in page_entries:
                if seen >= max_items:
                    break
                current_feed = database.get_feed(feed["id"])
                if not current_feed or current_feed.get("status") == "removed":
                    raise BackfillError(400, "Feed was removed")
                seen += 1
                last_cursor = page_url
                try:
                    if not await _allowed(page_url):
                        continue
                    if robots_parser is not None and not robots_parser.can_fetch(
                        config.USER_AGENT, page_url
                    ):
                        continue
                    if database.has_full_article(feed["id"], page_url, min_words=150):
                        continue
                    article_bytes = await _fetch(
                        client, page_url, MAX_ARTICLE_BYTES, feed=feed
                    )
                    assert article_bytes is not None
                    article_html = article_bytes.decode("utf-8", errors="replace")
                    extracted = await asyncio.to_thread(
                        extractor.extract_article_from_html,
                        article_html,
                        page_url,
                        fallback_title="",
                    )
                    now_iso = _utc_iso()
                    article_id = _stable_article_id(feed["id"], page_url)
                    database.upsert_article(
                        {
                            **extracted,
                            "id": article_id,
                            "feedId": feed["id"],
                            "externalId": page_url,
                            "author": feed.get("author") or "",
                            "publishedAt": _normalize_lastmod(lastmod) or now_iso,
                            "ingestedAt": now_iso,
                            "isEvergreen": True,
                            "language": extracted.get("language") or "en",
                            "topics": feed.get("topics") or [],
                            "outboundBlogUrls": [
                                f"https://{domain}"
                                for domain in extracted.get("outboundDomains") or []
                            ],
                        }
                    )
                    added += 1
                except BackfillError as exc:
                    logger.warning("Backfill skipped %s: %s", page_url, exc)
                except Exception:
                    logger.exception("Backfill page failed: %s", page_url)
                finally:
                    database.update_backfill_run(
                        run_id, cursor=page_url, items_seen=seen, items_added=added
                    )
                    if effective_delay > 0:
                        await asyncio.sleep(effective_delay)
            return database.update_backfill_run(
                run_id,
                status="completed",
                cursor=last_cursor,
                items_seen=seen,
                items_added=added,
                completed_at=_utc_iso(),
            )
    except asyncio.CancelledError:
        try:
            database.update_backfill_run(
                run_id,
                status="failed",
                error="Backfill cancelled",
                completed_at=_utc_iso(),
            )
        except Exception:
            logger.exception("Could not record cancelled backfill %s", run_id)
        raise
    except Exception as exc:
        return database.update_backfill_run(
            run_id,
            status="failed",
            error=str(exc)[:500] or "Backfill failed",
            completed_at=_utc_iso(),
        )
