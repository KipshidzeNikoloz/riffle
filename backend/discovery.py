"""SSRF-safe feed autodiscovery from website HTML or direct feed responses."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any
from urllib.parse import urljoin, urlparse

import httpx
from bs4 import BeautifulSoup

from . import config

MAX_DISCOVERY_BYTES = 1024 * 1024
MAX_DISCOVERY_REDIRECTS = 4
DISCOVERY_TIMEOUT = httpx.Timeout(10.0, connect=5.0)
FEED_LINK_TYPES = frozenset({
    "application/rss+xml",
    "application/atom+xml",
    "application/feed+json",
    "application/json",
    "application/xml",
    "text/xml",
})


@dataclass
class DiscoveryError(Exception):
    status_code: int
    message: str

    def __str__(self) -> str:
        return self.message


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


def _looks_like_feed(content_type: str, body: bytes) -> bool:
    ctype = (content_type or "").lower()
    if any(token in ctype for token in ("rss", "atom", "feed+json", "application/json", "xml")):
        return True
    head = body.lstrip(b"\xef\xbb\xbf \t\r\n")[:200].lower()
    return head.startswith((b"<?xml", b"<rss", b"<feed", b"{"))


def _extract_link_candidates(html: str, base_url: str) -> list[dict[str, str]]:
    soup = BeautifulSoup(html, "html.parser")
    candidates: list[dict[str, str]] = []
    seen: set[str] = set()
    for link in soup.find_all("link"):
        rel_raw = link.get("rel") or []
        rels = {str(r).lower() for r in rel_raw} if isinstance(rel_raw, list) else {str(rel_raw).lower()}
        if "alternate" not in rels:
            continue
        ctype = str(link.get("type") or "").split(";", 1)[0].strip().lower()
        if ctype not in FEED_LINK_TYPES:
            continue
        href = str(link.get("href") or "").strip()
        if not href:
            continue
        absolute = urljoin(base_url, href)
        if absolute in seen:
            continue
        seen.add(absolute)
        title = str(link.get("title") or "").strip()[:120]
        candidates.append({"feedUrl": absolute, "title": title, "type": ctype})
    return candidates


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
                        next_url = urljoin(current_url, location)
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
                return {
                    "url": current_url,
                    "candidates": [{"feedUrl": current_url, "title": "", "type": ctype}],
                }

            html = body.decode("utf-8", errors="replace")
            raw_candidates = _extract_link_candidates(html, current_url)
            candidates = []
            for candidate in raw_candidates:
                if await _allowed(candidate["feedUrl"]):
                    candidates.append(candidate)
            return {"url": current_url, "candidates": candidates}
    except DiscoveryError:
        raise
    except httpx.HTTPError as exc:
        raise DiscoveryError(502, f"Could not fetch site: {exc}") from exc
