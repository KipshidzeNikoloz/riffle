"""SSRF-safe remote image proxy fetcher and bounded in-process cache."""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any
from urllib.parse import urljoin

import httpx

from . import config

MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_REDIRECTS = 4
IMAGE_TIMEOUT = httpx.Timeout(10.0, connect=5.0)
ALLOWED_IMAGE_TYPES = frozenset({
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/gif",
    "image/webp",
    "image/avif",
})


@dataclass
class ImageProxyError(Exception):
    status_code: int
    message: str

    def __str__(self) -> str:
        return self.message


class ImageCache:
    """Small bounded LRU cache for proxied image bytes."""

    def __init__(self, max_items: int = 128, max_bytes: int = 32 * 1024 * 1024) -> None:
        self.max_items = max(1, int(max_items))
        self.max_bytes = max(1, int(max_bytes))
        self._items: OrderedDict[str, tuple[bytes, str]] = OrderedDict()
        self._total_bytes = 0

    def get(self, key: str) -> tuple[bytes, str] | None:
        item = self._items.pop(key, None)
        if item is None:
            return None
        self._items[key] = item
        return item

    def set(self, key: str, data: bytes, content_type: str) -> None:
        size = len(data)
        if size > self.max_bytes:
            return
        previous = self._items.pop(key, None)
        if previous is not None:
            self._total_bytes -= len(previous[0])
        while self._items and (
            len(self._items) >= self.max_items or self._total_bytes + size > self.max_bytes
        ):
            _, evicted = self._items.popitem(last=False)
            self._total_bytes -= len(evicted[0])
        self._items[key] = (data, content_type)
        self._total_bytes += size

    def clear(self) -> None:
        self._items.clear()
        self._total_bytes = 0


async def _url_is_allowed(url: str) -> bool:
    if not isinstance(url, str):
        return False
    return await asyncio.to_thread(config.is_safe_public_url, url.strip())


def _sniff_image_type(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if len(data) >= 12 and data[4:8] == b"ftyp" and data[8:12] in (b"avif", b"avis"):
        return "image/avif"
    return None


async def fetch_image(
    url: str,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
    max_bytes: int | None = None,
) -> tuple[bytes, str]:
    """Fetch a remote raster image with SSRF-pinned transport and streaming size cap."""
    if not await _url_is_allowed(url):
        raise ImageProxyError(400, "Image URL is not allowed")
    byte_cap = MAX_IMAGE_BYTES if max_bytes is None else max(1, int(max_bytes))
    current_url = url.strip()
    headers = {
        "User-Agent": config.USER_AGENT,
        "Accept": "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5",
    }
    client_kwargs: dict[str, Any] = {
        "headers": headers,
        "timeout": IMAGE_TIMEOUT,
        "follow_redirects": False,
    }
    if transport is not None:
        client_kwargs["transport"] = transport
    else:
        client_kwargs["transport"] = config.create_ssrf_safe_transport()

    try:
        async with httpx.AsyncClient(**client_kwargs) as client:
            for _ in range(MAX_REDIRECTS + 1):
                async with client.stream("GET", current_url) as response:
                    status = response.status_code
                    if status in (301, 302, 303, 307, 308):
                        location = response.headers.get("location")
                        if not location:
                            raise ImageProxyError(502, "Image redirect missing Location header")
                        next_url = urljoin(current_url, location)
                        if not await _url_is_allowed(next_url):
                            raise ImageProxyError(400, "Image redirect target is not allowed")
                        current_url = next_url
                        continue
                    if status < 200 or status >= 300:
                        raise ImageProxyError(502, f"Upstream image returned HTTP {status}")
                    content_type = (
                        (response.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
                    )
                    flexible_type = content_type in (
                        "",
                        "application/octet-stream",
                        "binary/octet-stream",
                    )
                    if content_type not in ALLOWED_IMAGE_TYPES and not flexible_type:
                        raise ImageProxyError(415, "Unsupported image content type")
                    if content_type == "image/jpg":
                        content_type = "image/jpeg"
                    declared = response.headers.get("content-length")
                    if declared and declared.strip().isdigit() and int(declared.strip()) > byte_cap:
                        raise ImageProxyError(413, "Image exceeds size limit")
                    chunks: list[bytes] = []
                    total = 0
                    async for chunk in response.aiter_bytes():
                        total += len(chunk)
                        if total > byte_cap:
                            raise ImageProxyError(413, "Image exceeds size limit")
                        chunks.append(chunk)
                    data = b"".join(chunks)
                    if not data:
                        raise ImageProxyError(502, "Empty image response")
                    sniffed = _sniff_image_type(data)
                    if sniffed is None:
                        raise ImageProxyError(415, "Unsupported image content type")
                    if flexible_type:
                        content_type = sniffed
                    elif sniffed != content_type:
                        raise ImageProxyError(415, "Image bytes do not match declared type")
                    return data, content_type
    except ImageProxyError:
        raise
    except httpx.HTTPError as exc:
        raise ImageProxyError(502, f"Could not fetch image: {exc}") from exc
    raise ImageProxyError(502, "Too many image redirects")
