"""Safe RSS 2.0, Atom, and JSON Feed parser and polite async fetcher."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import html
import json
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any
from urllib.parse import urljoin, urlparse

import httpx
from lxml import etree

from .config import USER_AGENT, is_safe_public_url

ATOM_NS = "http://www.w3.org/2005/Atom"
CONTENT_NS = "http://purl.org/rss/1.0/modules/content/"
DC_NS = "http://purl.org/dc/elements/1.1/"
MEDIA_NS = "http://search.yahoo.com/mrss/"

MAX_FEED_BYTES = 5 * 1024 * 1024  # 5 MB safety cap
MAX_REDIRECTS = 5


def _safe_urljoin(base: str, ref: Any) -> str:
    if not isinstance(ref, str):
        return ""
    value = ref.strip()
    if not value or any(ord(ch) < 32 for ch in value):
        return ""
    low = value.lower()
    if low.startswith(("javascript:", "data:", "vbscript:", "file:")):
        return ""
    try:
        joined = urljoin(base, value)
        parsed = urlparse(joined)
    except ValueError:
        return ""
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        return ""
    return joined


def _localname(el: Any) -> str:
    try:
        tag = el.tag
    except Exception:
        return ""
    if not isinstance(tag, str):
        return ""
    try:
        return etree.QName(tag).localname.lower()
    except ValueError:
        return ""


def _child_by_local(el: etree._Element, *names: str) -> etree._Element | None:
    targets = {name.lower() for name in names}
    for child in el:
        if _localname(child) in targets:
            return child
    return None


def _child_text_by_local(el: etree._Element, *names: str) -> str:
    child = _child_by_local(el, *names)
    return _element_text(child) if child is not None else ""


def _parse_datetime_iso(raw: Any) -> str:
    """Normalize RFC 2822 or ISO-8601 date strings to UTC ISO-8601."""
    if not isinstance(raw, str):
        return ""
    value = raw.strip()
    if not value:
        return ""

    dt: datetime | None = None
    try:
        dt = parsedate_to_datetime(value)
    except (TypeError, ValueError, OverflowError, OSError):
        pass

    if dt is None:
        try:
            iso_candidate = value[:-1] + "+00:00" if value.endswith("Z") else value
            dt = datetime.fromisoformat(iso_candidate)
        except (TypeError, ValueError, OverflowError):
            return ""

    try:
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (ValueError, OverflowError, OSError):
        return ""


def _fallback_external_id(url: str, title: str, published_at: str) -> str:
    key = f"{url}|{title}|{published_at}"
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]


def _element_text(el: etree._Element | None) -> str:
    if el is None:
        return ""
    return "".join(el.itertext()).strip()


def _atom_content(el: etree._Element | None) -> str:
    if el is None:
        return ""
    mode = (el.get("mode") or "").strip().lower()
    ctype = (el.get("type") or "").strip().lower()
    if mode == "base64":
        raw = "".join(el.itertext()).strip()
        if not raw:
            return ""
        try:
            decoded = base64.b64decode(raw, validate=True).decode("utf-8", errors="replace").strip()
        except Exception:
            return ""
        if ctype in ("text", "text/plain"):
            return _plain_text_to_html(decoded)
        return decoded
    if ctype in ("text", "text/plain"):
        return _plain_text_to_html("".join(el.itertext()))
    if len(el) > 0:
        parts = [el.text or ""]
        for child in el:
            parts.append(etree.tostring(child, encoding="unicode"))
        return "".join(parts).strip()
    return "".join(el.itertext()).strip()


def _plain_text_to_html(text: str) -> str:
    cleaned = text.strip()
    if not cleaned:
        return ""
    paragraphs = [p.strip() for p in cleaned.split("\n\n") if p.strip()]
    return "".join(f"<p>{html.escape(p)}</p>" for p in paragraphs)


def _extract_xml_entry_image(el: etree._Element, feed_url: str) -> str:
    """Extract cover image URL from media:content, enclosure, or media:thumbnail."""
    media_content_url = ""
    enclosure_url = ""
    thumbnail_url = ""

    for node in el.iter():
        if not isinstance(node.tag, str):
            continue
        qname = etree.QName(node.tag)
        local = qname.localname.lower()
        ns_uri = (qname.namespace or "").lower()

        if local == "content" and ("mrss" in ns_uri or ns_uri == MEDIA_NS.lower()):
            raw = (node.get("url") or "").strip()
            if not raw:
                continue
            medium = (node.get("medium") or "").strip().lower()
            ctype = (node.get("type") or "").strip().lower()
            if medium == "image" or ctype.startswith("image/") or (not medium and not ctype):
                if not media_content_url:
                    media_content_url = raw
        elif local == "thumbnail" and ("mrss" in ns_uri or ns_uri == MEDIA_NS.lower()):
            raw = (node.get("url") or "").strip()
            if raw and not thumbnail_url:
                thumbnail_url = raw
        elif local == "enclosure":
            ctype = (node.get("type") or "").strip().lower()
            raw = (node.get("url") or "").strip()
            if raw and ctype.startswith("image/") and not enclosure_url:
                enclosure_url = raw
        elif local == "link":
            rels = (node.get("rel") or "").strip().lower().split()
            ctype = (node.get("type") or "").strip().lower()
            raw = (node.get("href") or "").strip()
            if raw and "enclosure" in rels and ctype.startswith("image/") and not enclosure_url:
                enclosure_url = raw

    chosen = media_content_url or enclosure_url or thumbnail_url
    return _safe_urljoin(feed_url, chosen) if chosen else ""


def _parse_json_items(doc: dict[str, Any], feed_url: str) -> list[dict[str, str]]:
    feed_author = ""
    authors = doc.get("authors")
    if isinstance(authors, list) and authors and isinstance(authors[0], dict):
        feed_author = str(authors[0].get("name") or "")
    elif isinstance(doc.get("author"), dict):
        feed_author = str(doc["author"].get("name") or "")

    feed_banner_raw = doc.get("banner_image")
    feed_banner = feed_banner_raw.strip() if isinstance(feed_banner_raw, str) else ""
    items = doc.get("items")
    if not isinstance(items, list):
        return []

    entries: list[dict[str, str]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        raw_url = item.get("url") or item.get("external_url") or ""
        url = _safe_urljoin(feed_url, raw_url) if isinstance(raw_url, str) and raw_url else ""
        title = html.unescape(str(item.get("title") or "").strip())
        published_at = _parse_datetime_iso(
            item.get("date_published") if item.get("date_published") is not None else item.get("date_modified")
        )
        external_id = str(item.get("id") or url or _fallback_external_id(url, title, published_at))

        author = feed_author
        item_authors = item.get("authors")
        if isinstance(item_authors, list) and item_authors and isinstance(item_authors[0], dict):
            author = str(item_authors[0].get("name") or feed_author)
        elif isinstance(item.get("author"), dict):
            author = str(item["author"].get("name") or feed_author)
        author = html.unescape(author.strip())

        summary_raw = str(item.get("summary") or "").strip()
        summary_html = _plain_text_to_html(summary_raw) if summary_raw and "<" not in summary_raw else summary_raw

        content_html = str(item.get("content_html") or "").strip()
        if not content_html and item.get("content_text"):
            content_html = _plain_text_to_html(str(item["content_text"]))

        raw_image_val = item.get("banner_image") or item.get("image") or ""
        raw_image = raw_image_val.strip() if isinstance(raw_image_val, str) else ""
        if not raw_image and isinstance(item.get("attachments"), list):
            for att in item["attachments"]:
                if isinstance(att, dict) and str(att.get("mime_type") or "").lower().startswith("image/"):
                    att_url = att.get("url")
                    if isinstance(att_url, str) and att_url.strip():
                        raw_image = att_url.strip()
                        break
        if not raw_image:
            raw_image = feed_banner
        image_url = _safe_urljoin(feed_url, raw_image) if raw_image else ""

        entries.append({
            "external_id": external_id,
            "url": url,
            "title": title,
            "author": author,
            "published_at": published_at,
            "summary_html": summary_html,
            "content_html": content_html,
            "image_url": image_url,
        })
    return entries


def _parse_json_feed(data: bytes, feed_url: str) -> list[dict[str, str]]:
    try:
        doc = json.loads(data.decode("utf-8-sig"))
    except (UnicodeDecodeError, UnicodeError, json.JSONDecodeError, ValueError, RecursionError):
        return []
    if not isinstance(doc, dict):
        return []
    return _parse_json_items(doc, feed_url)


def _pick_atom_link(entry: etree._Element, feed_url: str) -> str:
    links = entry.findall(f"{{{ATOM_NS}}}link")
    if not links:
        links = entry.findall("link")
    chosen_href = ""
    for link in links:
        if not isinstance(link.tag, str):
            continue
        rel = (link.get("rel") or "alternate").lower()
        href = (link.get("href") or "").strip()
        if not href:
            continue
        if rel == "alternate":
            chosen_href = href
            break
        if not chosen_href:
            chosen_href = href
    return _safe_urljoin(feed_url, chosen_href) if chosen_href else ""


def _parse_atom(root: etree._Element, feed_url: str) -> list[dict[str, str]]:
    ns = f"{{{ATOM_NS}}}" if root.tag.startswith(f"{{{ATOM_NS}}}") else ""
    feed_author = _element_text(root.find(f"{ns}author/{ns}name"))

    entries: list[dict[str, str]] = []
    for entry in root.findall(f"{ns}entry"):
        url = _pick_atom_link(entry, feed_url)
        title = html.unescape(_element_text(entry.find(f"{ns}title"))).strip()
        published_at = _parse_datetime_iso(
            _element_text(entry.find(f"{ns}published")) or _element_text(entry.find(f"{ns}updated"))
        )
        external_id = _element_text(entry.find(f"{ns}id")) or url or _fallback_external_id(url, title, published_at)
        author = html.unescape(_element_text(entry.find(f"{ns}author/{ns}name")) or feed_author).strip()
        summary_html = _atom_content(entry.find(f"{ns}summary"))
        content_html = _atom_content(entry.find(f"{ns}content"))
        image_url = _extract_xml_entry_image(entry, feed_url)

        entries.append({
            "external_id": external_id,
            "url": url,
            "title": title,
            "author": author,
            "published_at": published_at,
            "summary_html": summary_html,
            "content_html": content_html,
            "image_url": image_url,
        })
    return entries


def _parse_rss(root: etree._Element, feed_url: str) -> list[dict[str, str]]:
    channel = root.find("channel")
    items = channel.findall("item") if channel is not None else root.findall(".//item")
    if not items:
        # Handle RSS 1.0 (RDF) where items live under the default RSS 1.0 namespace
        items = [el for el in root.iter() if _localname(el) == "item"]

    entries: list[dict[str, str]] = []
    for item in items:
        if not isinstance(item.tag, str):
            continue
        raw_link = _element_text(item.find("link"))
        if not raw_link:
            link_el = _child_by_local(item, "link")
            if link_el is not None:
                raw_link = _element_text(link_el) or (link_el.get("href") or "").strip()
        url = _safe_urljoin(feed_url, raw_link) if raw_link else ""

        title = _element_text(item.find("title"))
        if not title:
            title = _child_text_by_local(item, "title")
        title = html.unescape(title).strip()

        pub_raw = (
            _element_text(item.find("pubDate"))
            or _element_text(item.find(f"{{{DC_NS}}}date"))
            or _child_text_by_local(item, "pubdate", "date")
        )
        published_at = _parse_datetime_iso(pub_raw)

        guid = _element_text(item.find("guid")) or _child_text_by_local(item, "guid")
        external_id = guid or url or _fallback_external_id(url, title, published_at)

        author = html.unescape(
            _element_text(item.find(f"{{{DC_NS}}}creator"))
            or _element_text(item.find("author"))
            or _child_text_by_local(item, "creator", "author")
        ).strip()
        summary_html = _element_text(item.find("description")) or _child_text_by_local(item, "description")
        content_html = _element_text(item.find(f"{{{CONTENT_NS}}}encoded")) or _child_text_by_local(item, "encoded")
        image_url = _extract_xml_entry_image(item, feed_url)

        entries.append({
            "external_id": external_id,
            "url": url,
            "title": title,
            "author": author,
            "published_at": published_at,
            "summary_html": summary_html,
            "content_html": content_html,
            "image_url": image_url,
        })
    return entries


def parse_feed_bytes(data: bytes, feed_url: str) -> list[dict[str, str]]:
    """Parse RSS 2.0, Atom, or JSON Feed bytes into normalized raw entry dicts."""
    if not data:
        return []

    stripped = data.lstrip(b"\xef\xbb\xbf \t\r\n")
    if stripped.startswith(b"{"):
        return _parse_json_feed(stripped, feed_url)

    parser = etree.XMLParser(resolve_entities=False, no_network=True, recover=True)
    try:
        root = etree.fromstring(data, parser=parser)
    except (etree.XMLSyntaxError, ValueError):
        return []

    if root is None or not isinstance(root.tag, str):
        return []

    local_root = etree.QName(root).localname.lower()
    if local_root == "feed" or root.tag.startswith(f"{{{ATOM_NS}}}"):
        return _parse_atom(root, feed_url)
    return _parse_rss(root, feed_url)


def _resolve_icon_url(feed_url: str, raw: Any) -> str:
    if not isinstance(raw, str) or not raw.strip():
        return ""
    return _safe_urljoin(feed_url, raw.strip())


def _extract_feed_icon(root: etree._Element, feed_url: str, local_root: str) -> str:
    if local_root == "feed" or root.tag.startswith(f"{{{ATOM_NS}}}"):
        icon_el = _child_by_local(root, "icon")
        if icon_el is None:
            icon_el = _child_by_local(root, "logo")
        raw = _element_text(icon_el) if icon_el is not None else ""
        return _resolve_icon_url(feed_url, raw)

    channel = root.find("channel")
    scope = channel if channel is not None else root
    image_el = scope.find("image")
    if image_el is not None:
        url_el = image_el.find("url")
        if url_el is None:
            url_el = _child_by_local(image_el, "url")
        resolved = _resolve_icon_url(feed_url, _element_text(url_el))
        if resolved:
            return resolved
    for node in scope.iter():
        if not isinstance(node.tag, str):
            continue
        if _localname(node) == "image":
            resolved = _resolve_icon_url(feed_url, node.get("href"))
            if resolved:
                return resolved
    return ""


def _parse_feed_document(
    data: bytes, feed_url: str
) -> tuple[list[dict[str, str]], str, str | None]:
    if not data or not data.strip():
        return [], "", "Empty feed response"
    stripped = data.lstrip(b"\xef\xbb\xbf \t\r\n")
    if stripped.startswith(b"{"):
        try:
            doc = json.loads(stripped.decode("utf-8-sig"))
        except (UnicodeDecodeError, UnicodeError, json.JSONDecodeError, ValueError, RecursionError):
            return [], "", "Invalid JSON feed"
        if not isinstance(doc, dict) or not isinstance(doc.get("items"), list):
            return [], "", "Invalid JSON Feed document"
        icon_raw = doc.get("icon") or doc.get("favicon") or ""
        icon_url = _resolve_icon_url(feed_url, icon_raw)
        return _parse_json_items(doc, feed_url), icon_url, None

    parser = etree.XMLParser(resolve_entities=False, no_network=True, recover=False)
    try:
        root = etree.fromstring(data, parser=parser)
    except (etree.XMLSyntaxError, ValueError):
        return [], "", "Invalid XML feed"
    if root is None or not isinstance(root.tag, str):
        return [], "", "Invalid XML feed"
    local_root = etree.QName(root).localname.lower()
    icon_url = _extract_feed_icon(root, feed_url, local_root)
    if local_root == "feed" or root.tag.startswith(f"{{{ATOM_NS}}}"):
        return _parse_atom(root, feed_url), icon_url, None
    if local_root in ("rss", "rdf"):
        return _parse_rss(root, feed_url), icon_url, None
    return [], "", f"Unrecognized feed document root: {local_root}"


def parse_feed_payload(data: bytes, feed_url: str) -> tuple[list[dict[str, str]], str | None]:
    """Strictly parse feed bytes, returning (entries, error_message)."""
    entries, _, error = _parse_feed_document(data, feed_url)
    return entries, error


def _looks_like_html_document(content: bytes) -> bool:
    """Detect HTML documents even behind whitespace, BOM, XML declarations, or comments."""
    head = content[:2048].lstrip(b"\xef\xbb\xbf \t\r\n").lower()
    while True:
        head = head.lstrip()
        if head.startswith(b"<?"):
            end = head.find(b"?>")
            if end == -1:
                return False
            head = head[end + 2:]
            continue
        if head.startswith(b"<!--"):
            end = head.find(b"-->")
            if end == -1:
                return False
            head = head[end + 3:]
            continue
        break
    if head.startswith(b"<!doctype"):
        rest = head[len(b"<!doctype"):].lstrip(b" \t\r\n")
        return rest.startswith(b"html")
    if head.startswith(b"<html"):
        nxt = head[5:6]
        return not nxt or not nxt.isalnum()
    return False


def _feed_error(
    message: str,
    prev_etag: Any,
    prev_last_modified: Any,
    *,
    status: str = "error",
) -> dict[str, Any]:
    return {
        "status": status,
        "error": message,
        "etag": prev_etag,
        "last_modified": prev_last_modified,
        "entries": [],
    }


async def fetch_feed(client: httpx.AsyncClient, feed: dict[str, Any]) -> dict[str, Any]:
    """Politely fetch and parse a feed with SSRF protection and ETag/Last-Modified support."""
    feed_url = str(feed.get("feedUrl") or feed.get("feed_url") or "").strip()
    prev_etag = feed.get("etag")
    prev_last_modified = feed.get("lastModified") or feed.get("last_modified")

    if not await asyncio.to_thread(is_safe_public_url, feed_url):
        return _feed_error("Feed URL blocked", prev_etag, prev_last_modified, status="blocked")

    headers: dict[str, str] = {"User-Agent": USER_AGENT}
    if prev_etag:
        headers["If-None-Match"] = str(prev_etag)
    if prev_last_modified:
        headers["If-Modified-Since"] = str(prev_last_modified)

    current_url = feed_url
    try:
        original_netloc = urlparse(current_url).netloc.lower()
        current_parsed = urlparse(current_url)
    except ValueError:
        return _feed_error("Invalid feed URL", prev_etag, prev_last_modified, status="blocked")
    response_headers: httpx.Headers | None = None
    content = b""

    try:
        for _ in range(MAX_REDIRECTS + 1):
            async with client.stream("GET", current_url, headers=headers, follow_redirects=False) as response:
                status_code = response.status_code
                if status_code in (301, 302, 303, 307, 308):
                    location = response.headers.get("location")
                    if not location:
                        return _feed_error("Redirect response missing Location header", prev_etag, prev_last_modified)
                    next_url = _safe_urljoin(current_url, location)
                    if not next_url:
                        return _feed_error("Invalid redirect target", prev_etag, prev_last_modified)
                    try:
                        next_parsed = urlparse(next_url)
                    except ValueError:
                        return _feed_error("Invalid redirect target", prev_etag, prev_last_modified)
                    if current_parsed.scheme.lower() == "https" and next_parsed.scheme.lower() != "https":
                        return _feed_error("Redirect downgrade blocked", prev_etag, prev_last_modified, status="blocked")
                    if not await asyncio.to_thread(is_safe_public_url, next_url):
                        return _feed_error("Redirect target blocked", prev_etag, prev_last_modified, status="blocked")
                    if next_parsed.netloc.lower() != original_netloc:
                        headers.pop("If-None-Match", None)
                        headers.pop("If-Modified-Since", None)
                    current_url = next_url
                    current_parsed = next_parsed
                    continue

                if status_code == 304:
                    return {
                        "status": "not_modified",
                        "etag": response.headers.get("etag") or prev_etag,
                        "last_modified": response.headers.get("last-modified") or prev_last_modified,
                        "entries": [],
                    }

                if status_code < 200 or status_code >= 300:
                    return _feed_error(f"HTTP {status_code}", prev_etag, prev_last_modified)

                content_type = (response.headers.get("content-type") or "").lower()
                if "text/html" in content_type or "application/xhtml+xml" in content_type:
                    return _feed_error("Feed URL returned an HTML page", prev_etag, prev_last_modified)

                content_length = response.headers.get("content-length")
                if (
                    content_length
                    and content_length.strip().isdigit()
                    and int(content_length.strip()) > MAX_FEED_BYTES
                ):
                    return _feed_error("Feed payload exceeds maximum allowed size", prev_etag, prev_last_modified)

                chunks: list[bytes] = []
                total = 0
                async for chunk in response.aiter_bytes():
                    total += len(chunk)
                    if total > MAX_FEED_BYTES:
                        return _feed_error("Feed payload exceeds maximum allowed size", prev_etag, prev_last_modified)
                    chunks.append(chunk)
                content = b"".join(chunks)
                response_headers = response.headers
                break
        else:
            return _feed_error("Too many redirects", prev_etag, prev_last_modified)
    except httpx.HTTPError as exc:
        return _feed_error(str(exc), prev_etag, prev_last_modified)

    if response_headers is None:
        return _feed_error("Feed request failed", prev_etag, prev_last_modified)

    if _looks_like_html_document(content):
        return _feed_error("Feed URL returned an HTML page", prev_etag, prev_last_modified)

    try:
        entries, icon_url, parse_error = await asyncio.to_thread(
            _parse_feed_document, content, current_url
        )
    except Exception:
        entries, icon_url, parse_error = [], "", "Feed parse failed"
    if parse_error:
        return _feed_error(parse_error, prev_etag, prev_last_modified)
    return {
        "status": "ok",
        "etag": response_headers.get("etag") or prev_etag,
        "last_modified": response_headers.get("last-modified") or prev_last_modified,
        "icon_url": icon_url,
        "entries": entries,
    }
