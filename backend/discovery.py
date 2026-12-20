"""SSRF-safe feed autodiscovery from website HTML or direct feed responses."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any
from urllib.parse import urljoin

import httpx
from bs4 import BeautifulSoup

from . import config, rss

MAX_DISCOVERY_BYTES = 1024 * 1024
MAX_DISCOVERY_REDIRECTS = 4
MAX_DISCOVERY_CANDIDATES = 20
DISCOVERY_TIMEOUT = httpx.Timeout(10.0, connect=5.0)
FEED_LINK_TYPES = frozenset({
    "application/rss+xml",
    "application/atom+xml",
    "application/rdf+xml",
    "application/feed+json",
    "application/json",
    "application/xml",
    "text/xml",
})
GENERIC_FEED_TITLES = frozenset({
    "atom",
    "atom 1.0",
    "feed",
    "feeds",
    "json feed",
    "rss",
    "rss 2.0",
    "rss2",
    "xml",
})


def _safe_urljoin(base: str, ref: str) -> str | None:
    try:
        joined = urljoin(base, ref)
    except ValueError:
        return None
    return config.clean_http_url(joined)


@dataclass
class DiscoveryError(Exception):
    status_code: int
    message: str

    def __str__(self) -> str:
        return self.message


async def _allowed(url: str) -> bool:
    if not isinstance(url, str):
        return False
    return await asyncio.to_thread(config.is_safe_public_url, url.strip())


def _looks_like_feed(content_type: str, body: bytes) -> bool:
    ctype = (content_type or "").split(";", 1)[0].strip().lower()
    if ctype in FEED_LINK_TYPES:
        return True
    if ctype in ("text/html", "application/xhtml+xml") or ctype.endswith("+xml"):
        return False
    head = body.lstrip(b"\xef\xbb\xbf \t\r\n")[:200].lower()
    return head.startswith((b"<?xml", b"<rss", b"<feed", b"{"))


def _extract_link_candidates(html: str, base_url: str) -> list[dict[str, str]]:
    soup = BeautifulSoup(html, "html.parser")
    candidates: list[dict[str, str]] = []
    seen: set[str] = set()
    for link in soup.find_all("link", limit=400):
        rel_raw = link.get("rel") or []
        rels = {str(r).lower() for r in rel_raw} if isinstance(rel_raw, list) else {str(rel_raw).lower()}
        if "alternate" not in rels:
            continue
        ctype = str(link.get("type") or "").split(";", 1)[0].strip().lower()
        # Generic application/json links are usually site APIs (e.g. wp-json), not JSON Feeds.
        if ctype not in FEED_LINK_TYPES or ctype == "application/json":
            continue
        href = str(link.get("href") or "").strip()
        if not href:
            continue
        absolute = _safe_urljoin(base_url, href)
        if not absolute or absolute in seen:
            continue
        seen.add(absolute)
        title = str(link.get("title") or "").strip()[:120]
        if title.casefold() in GENERIC_FEED_TITLES:
            title = ""
        candidates.append({"feedUrl": absolute, "title": title, "type": ctype})
        if len(candidates) >= MAX_DISCOVERY_CANDIDATES:
            break
    return candidates


def _extract_icon_url(html: str, base_url: str) -> str:
    """Best-effort site favicon/apple-touch-icon discovery from HTML <link> tags."""
    soup = BeautifulSoup(html, "html.parser")
    apple_icon = ""
    for link in soup.find_all("link", limit=400):
        rel_raw = link.get("rel") or []
        rels = (
            {str(r).lower() for r in rel_raw}
            if isinstance(rel_raw, list)
            else {str(rel_raw).lower()}
        )
        if "icon" in rels:
            href = str(link.get("href") or "").strip()
            absolute = _safe_urljoin(base_url, href) if href else None
            if absolute:
                return absolute
        elif not apple_icon and rels & {"apple-touch-icon", "apple-touch-icon-precomposed"}:
            href = str(link.get("href") or "").strip()
            absolute = _safe_urljoin(base_url, href) if href else None
            if absolute:
                apple_icon = absolute
    return apple_icon


async def discover_feeds(
    url: str,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
    max_bytes: int | None = None,
) -> dict[str, Any]:
    """Fetch a safe public URL and return direct or HTML-discovered feed candidates."""
    if not await _allowed(url):
        raise DiscoveryError(400, "Site URL is not allowed")
    byte_cap = MAX_DISCOVERY_BYTES if max_bytes is None else max(1, int(max_bytes))
    current_url = url.strip()
    headers = {
        "User-Agent": config.USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.5",
    }
    client_kwargs: dict[str, Any] = {
        "headers": headers,
        "timeout": DISCOVERY_TIMEOUT,
        "follow_redirects": False,
    }
    if transport is not None:
        client_kwargs["transport"] = transport
    else:
        client_kwargs["transport"] = config.create_ssrf_safe_transport()

    try:
        async with httpx.AsyncClient(**client_kwargs) as client:
            for _ in range(MAX_DISCOVERY_REDIRECTS + 1):
                async with client.stream("GET", current_url) as response:
                    status = response.status_code
                    if status in (301, 302, 303, 307, 308):
                        location = response.headers.get("location")
                        if not location:
                            raise DiscoveryError(502, "Redirect missing Location header")
                        next_url = _safe_urljoin(current_url, location)
                        if not next_url:
                            raise DiscoveryError(502, "Invalid redirect target")
                        if not await _allowed(next_url):
                            raise DiscoveryError(400, "Redirect target is not allowed")
                        current_url = next_url
                        continue
                    if status < 200 or status >= 300:
                        raise DiscoveryError(502, f"Site returned HTTP {status}")
                    content_type = (response.headers.get("content-type") or "").lower()
                    declared = response.headers.get("content-length")
                    if declared and declared.strip().isdigit() and int(declared.strip()) > byte_cap:
                        raise DiscoveryError(413, "Site response exceeds size limit")
                    chunks: list[bytes] = []
                    total = 0
                    async for chunk in response.aiter_bytes():
                        total += len(chunk)
                        if total > byte_cap:
                            raise DiscoveryError(413, "Site response exceeds size limit")
                        chunks.append(chunk)
                    body = b"".join(chunks)
                    break
            else:
                raise DiscoveryError(502, "Too many redirects")

            if not body:
                raise DiscoveryError(502, "Empty site response")

            if _looks_like_feed(content_type, body):
                ctype = (
                    (content_type.split(";", 1)[0].strip().lower())
                    if content_type.strip()
                    else "application/xml"
                )
                icon_url = ""
                try:
                    _, icon_url, _ = await asyncio.to_thread(
                        rss._parse_feed_document, body, current_url
                    )
                except Exception:
                    icon_url = ""
                return {
                    "url": current_url,
                    "candidates": [{"feedUrl": current_url, "title": "", "type": ctype}],
                    "iconUrl": icon_url,
                }

            html = await asyncio.to_thread(body.decode, "utf-8", "replace")
            raw_candidates = await asyncio.to_thread(
                _extract_link_candidates, html, current_url
            )
            icon_url = await asyncio.to_thread(_extract_icon_url, html, current_url)
            candidates = []
            for candidate in raw_candidates[:MAX_DISCOVERY_CANDIDATES]:
                if await _allowed(candidate["feedUrl"]):
                    candidates.append(candidate)
            return {"url": current_url, "candidates": candidates, "iconUrl": icon_url}
    except DiscoveryError:
        raise
    except httpx.HTTPError as exc:
        raise DiscoveryError(502, f"Could not fetch site: {exc}") from exc
