"""SSRF-safe remote image/icon proxy fetcher and bounded in-process cache."""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Callable
from urllib.parse import urljoin, urlparse

import httpx

from . import config

MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_ICON_BYTES = 256 * 1024
MAX_REDIRECTS = 4
IMAGE_TIMEOUT = httpx.Timeout(10.0, connect=5.0)
IMAGE_DEADLINE_SECONDS = 15.0
ALLOWED_IMAGE_TYPES = frozenset({
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/gif",
    "image/webp",
    "image/avif",
})
ALLOWED_ICON_TYPES = frozenset({
    *ALLOWED_IMAGE_TYPES,
    "image/x-icon",
    "image/vnd.microsoft.icon",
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


AVIF_BRANDS = frozenset({b"avif", b"avis"})
HEIC_BRANDS = frozenset({b"heic", b"heix", b"hevc", b"hevx"})
AVIF_COMPATIBLE_BRANDS = AVIF_BRANDS | frozenset({b"mif1", b"msf1"})


def _is_avif_ftyp(data: bytes) -> bool:
    if len(data) < 12 or data[4:8] != b"ftyp":
        return False
    brands = [data[8:12]]
    box_size = int.from_bytes(data[:4], "big")
    end = min(len(data), box_size if 8 <= box_size <= 4096 else len(data))
    for pos in range(16, end - 3, 4):
        brands.append(data[pos:pos + 4])
    if any(brand in AVIF_BRANDS for brand in brands):
        return True
    if any(brand in HEIC_BRANDS for brand in brands):
        return False
    return any(brand in AVIF_COMPATIBLE_BRANDS for brand in brands)


def _sniff_image_type(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if _is_avif_ftyp(data):
        return "image/avif"
    return None


def _sniff_icon_type(data: bytes) -> str | None:
    if data.startswith(b"\x00\x00\x01\x00"):
        return "image/x-icon"
    return _sniff_image_type(data)


def _normalize_image_type(content_type: str) -> str:
    if content_type == "image/jpg":
        return "image/jpeg"
    if content_type == "image/vnd.microsoft.icon":
        return "image/x-icon"
    return content_type


async def _fetch_image_like(
    url: str,
    *,
    accepted_types: frozenset[str],
    sniff: Callable[[bytes], str | None],
    max_bytes: int,
    accept_header: str,
    transport: httpx.AsyncBaseTransport | None = None,
    deadline_seconds: float | None = None,
) -> tuple[bytes, str]:
    if not await _url_is_allowed(url):
        raise ImageProxyError(400, "Image URL is not allowed")
    deadline = IMAGE_DEADLINE_SECONDS if deadline_seconds is None else float(deadline_seconds)
    deadline = max(0.01, deadline)
    headers = {
        "User-Agent": config.USER_AGENT,
        "Accept": accept_header,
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
        async with asyncio.timeout(deadline):
            async with httpx.AsyncClient(**client_kwargs) as client:
                current_url = url.strip()
                for _ in range(MAX_REDIRECTS + 1):
                    async with client.stream("GET", current_url) as response:
                        status = response.status_code
                        if status in (301, 302, 303, 307, 308):
                            location = response.headers.get("location")
                            if not location:
                                raise ImageProxyError(502, "Image redirect missing Location header")
                            try:
                                next_url = urljoin(current_url, location)
                                current_scheme = urlparse(current_url).scheme.lower()
                                next_scheme = urlparse(next_url).scheme.lower()
                            except ValueError as exc:
                                raise ImageProxyError(
                                    400, "Image redirect target is not allowed"
                                ) from exc
                            if current_scheme == "https" and next_scheme != "https":
                                raise ImageProxyError(400, "Image redirect downgrade blocked")
                            if not await _url_is_allowed(next_url):
                                raise ImageProxyError(400, "Image redirect target is not allowed")
                            current_url = next_url
                            continue
                        if status < 200 or status >= 300:
                            raise ImageProxyError(502, f"Upstream image returned HTTP {status}")
                        content_type = (
                            (response.headers.get("content-type") or "")
                            .split(";", 1)[0]
                            .strip()
                            .lower()
                        )
                        flexible_type = content_type in (
                            "",
                            "application/octet-stream",
                            "binary/octet-stream",
                        )
                        if content_type not in accepted_types and not flexible_type:
                            raise ImageProxyError(415, "Unsupported image content type")
                        normalized_declared = _normalize_image_type(content_type)
                        declared = response.headers.get("content-length")
                        if declared and declared.strip().isdigit() and int(declared.strip()) > max_bytes:
                            raise ImageProxyError(413, "Image exceeds size limit")
                        chunks: list[bytes] = []
                        total = 0
                        async for chunk in response.aiter_bytes():
                            total += len(chunk)
                            if total > max_bytes:
                                raise ImageProxyError(413, "Image exceeds size limit")
                            chunks.append(chunk)
                        data = b"".join(chunks)
                        if not data:
                            raise ImageProxyError(502, "Empty image response")
                        sniffed = sniff(data)
                        if sniffed is None:
                            raise ImageProxyError(415, "Unsupported image content type")
                        if flexible_type:
                            content_type = sniffed
                        elif _normalize_image_type(sniffed) != normalized_declared:
                            raise ImageProxyError(415, "Image bytes do not match declared type")
                        else:
                            content_type = _normalize_image_type(sniffed)
                        return data, content_type
    except ImageProxyError:
        raise
    except TimeoutError as exc:
        raise ImageProxyError(504, "Image fetch timed out") from exc
    except httpx.TimeoutException as exc:
        raise ImageProxyError(504, "Image fetch timed out") from exc
    except httpx.HTTPError as exc:
        raise ImageProxyError(502, f"Could not fetch image: {exc}") from exc
    raise ImageProxyError(502, "Too many image redirects")


async def fetch_image(
    url: str,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
    max_bytes: int | None = None,
    deadline_seconds: float | None = None,
) -> tuple[bytes, str]:
    """Fetch a remote raster image with SSRF-pinned transport and streaming size/deadline caps."""
    byte_cap = MAX_IMAGE_BYTES if max_bytes is None else max(1, int(max_bytes))
    return await _fetch_image_like(
        url,
        accepted_types=ALLOWED_IMAGE_TYPES,
        sniff=_sniff_image_type,
        max_bytes=byte_cap,
        accept_header="image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5",
        transport=transport,
        deadline_seconds=deadline_seconds,
    )


async def fetch_icon(
    url: str,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
    max_bytes: int | None = None,
    deadline_seconds: float | None = None,
) -> tuple[bytes, str]:
    """Fetch a remote favicon (ICO/PNG/JPEG/GIF/WebP) capped at 256 KB."""
    byte_cap = MAX_ICON_BYTES if max_bytes is None else max(1, int(max_bytes))
    byte_cap = min(MAX_ICON_BYTES, byte_cap)
    return await _fetch_image_like(
        url,
        accepted_types=ALLOWED_ICON_TYPES,
        sniff=_sniff_icon_type,
        max_bytes=byte_cap,
        accept_header="image/x-icon,image/vnd.microsoft.icon,image/png,image/webp,image/gif,image/jpeg,image/*;q=0.8,*/*;q=0.5",
        transport=transport,
        deadline_seconds=deadline_seconds,
    )
