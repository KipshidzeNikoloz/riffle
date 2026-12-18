"""Safe RSS 2.0, Atom, and JSON Feed parser and polite async fetcher."""

from __future__ import annotations

import asyncio
import hashlib
import html
import json
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any
from urllib.parse import urljoin

import httpx
from lxml import etree

from .config import USER_AGENT, is_safe_public_url

ATOM_NS = "http://www.w3.org/2005/Atom"
CONTENT_NS = "http://purl.org/rss/1.0/modules/content/"
DC_NS = "http://purl.org/dc/elements/1.1/"
MEDIA_NS = "http://search.yahoo.com/mrss/"

MAX_FEED_BYTES = 5 * 1024 * 1024  # 5 MB safety cap
MAX_REDIRECTS = 5


def _parse_datetime_iso(raw: str | None) -> str:
    """Normalize RFC 2822 or ISO-8601 date strings to UTC ISO-8601."""
    if not raw:
        return ""
    value = raw.strip()
    if not value:
        return ""

    dt: datetime | None = None
    try:
        dt = parsedate_to_datetime(value)
    except (TypeError, ValueError):
        pass

    if dt is None:
        try:
            iso_candidate = value[:-1] + "+00:00" if value.endswith("Z") else value
            dt = datetime.fromisoformat(iso_candidate)
        except ValueError:
            return ""

    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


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
    return urljoin(feed_url, chosen) if chosen else ""


def _parse_json_feed(data: bytes, feed_url: str) -> list[dict[str, str]]:
    doc = json.loads(data.decode("utf-8-sig"))
    if not isinstance(doc, dict) or not isinstance(doc.get("items"), list):
        return []

    feed_author = ""
    if isinstance(doc.get("authors"), list) and doc["authors"]:
        feed_author = str(doc["authors"][0].get("name") or "")
    elif isinstance(doc.get("author"), dict):
        feed_author = str(doc["author"].get("name") or "")

    feed_banner = str(doc.get("banner_image") or "").strip()

    entries: list[dict[str, str]] = []
    for item in doc["items"]:
        if not isinstance(item, dict):
            continue
        raw_url = item.get("url") or item.get("external_url") or ""
        url = urljoin(feed_url, str(raw_url)) if raw_url else ""
        title = html.unescape(str(item.get("title") or "").strip())
        published_at = _parse_datetime_iso(item.get("date_published") or item.get("date_modified"))
        external_id = str(item.get("id") or url or _fallback_external_id(url, title, published_at))

        author = feed_author
        if isinstance(item.get("authors"), list) and item["authors"]:
            author = str(item["authors"][0].get("name") or feed_author)
        elif isinstance(item.get("author"), dict):
            author = str(item["author"].get("name") or feed_author)
        author = html.unescape(author.strip())

        summary_raw = str(item.get("summary") or "").strip()
        summary_html = _plain_text_to_html(summary_raw) if summary_raw and "<" not in summary_raw else summary_raw

        content_html = str(item.get("content_html") or "").strip()
        if not content_html and item.get("content_text"):
            content_html = _plain_text_to_html(str(item["content_text"]))

        raw_image = str(item.get("banner_image") or item.get("image") or "").strip()
        if not raw_image and isinstance(item.get("attachments"), list):
            for att in item["attachments"]:
                if isinstance(att, dict) and str(att.get("mime_type") or "").lower().startswith("image/"):
                    att_url = str(att.get("url") or "").strip()
                    if att_url:
                        raw_image = att_url
                        break
        if not raw_image:
            raw_image = feed_banner
        image_url = urljoin(feed_url, raw_image) if raw_image else ""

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


def _pick_atom_link(entry: etree._Element, feed_url: str) -> str:
    links = entry.findall(f"{{{ATOM_NS}}}link")
    if not links:
        links = entry.findall("link")
    chosen_href = ""
    for link in links:
        rel = (link.get("rel") or "alternate").lower()
        href = (link.get("href") or "").strip()
        if not href:
            continue
        if rel == "alternate":
            chosen_href = href
            break
        if not chosen_href:
            chosen_href = href
    return urljoin(feed_url, chosen_href) if chosen_href else ""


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
        items = [el for el in root.iter() if etree.QName(el).localname == "item"]

    entries: list[dict[str, str]] = []
    for item in items:
        raw_link = _element_text(item.find("link"))
        if not raw_link:
            for child in item:
                if etree.QName(child).localname == "link":
                    raw_link = _element_text(child) or (child.get("href") or "").strip()
                    if raw_link:
                        break
        url = urljoin(feed_url, raw_link) if raw_link else ""

        title = _element_text(item.find("title"))
        if not title:
            for child in item:
                if etree.QName(child).localname == "title":
                    title = _element_text(child)
                    break
        title = html.unescape(title).strip()

        pub_raw = (
            _element_text(item.find("pubDate"))
            or _element_text(item.find(f"{{{DC_NS}}}date"))
        )
        published_at = _parse_datetime_iso(pub_raw)

        guid = _element_text(item.find("guid"))
        external_id = guid or url or _fallback_external_id(url, title, published_at)

        author = html.unescape(
            _element_text(item.find(f"{{{DC_NS}}}creator"))
            or _element_text(item.find("author"))
        ).strip()
        summary_html = _element_text(item.find("description"))
        content_html = _element_text(item.find(f"{{{CONTENT_NS}}}encoded"))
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
        try:
            return _parse_json_feed(stripped, feed_url)
        except (UnicodeDecodeError, json.JSONDecodeError):
            return []

    parser = etree.XMLParser(resolve_entities=False, no_network=True, recover=True)
    try:
        root = etree.fromstring(data, parser=parser)
    except etree.XMLSyntaxError:
        return []

    if root is None:
        return []

    local_root = etree.QName(root).localname.lower()
    if local_root == "feed" or root.tag.startswith(f"{{{ATOM_NS}}}"):
        return _parse_atom(root, feed_url)
    return _parse_rss(root, feed_url)


def parse_feed_payload(data: bytes, feed_url: str) -> tuple[list[dict[str, str]], str | None]:
    """Strictly parse feed bytes, returning (entries, error_message)."""
    if not data or not data.strip():
        return [], "Empty feed response"
    stripped = data.lstrip(b"\xef\xbb\xbf \t\r\n")
    if stripped.startswith(b"{"):
        try:
            doc = json.loads(stripped.decode("utf-8-sig"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return [], "Invalid JSON feed"
        if not isinstance(doc, dict) or not isinstance(doc.get("items"), list):
            return [], "Invalid JSON Feed document"
        try:
            return _parse_json_feed(stripped, feed_url), None
        except (UnicodeDecodeError, json.JSONDecodeError):
            return [], "Invalid JSON feed"

    parser = etree.XMLParser(resolve_entities=False, no_network=True, recover=False)
    try:
        root = etree.fromstring(data, parser=parser)
    except etree.XMLSyntaxError:
        return [], "Invalid XML feed"
    if root is None:
        return [], "Invalid XML feed"
    local_root = etree.QName(root).localname.lower()
    if local_root == "feed" or root.tag.startswith(f"{{{ATOM_NS}}}"):
        return _parse_atom(root, feed_url), None
    if local_root in ("rss", "rdf"):
        return _parse_rss(root, feed_url), None
    return [], f"Unrecognized feed document root: {local_root}"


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
                    next_url = urljoin(current_url, location)
                    if not await asyncio.to_thread(is_safe_public_url, next_url):
                        return _feed_error("Redirect target blocked", prev_etag, prev_last_modified, status="blocked")
                    current_url = next_url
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

    entries, parse_error = parse_feed_payload(content, current_url)
    if parse_error:
        return _feed_error(parse_error, prev_etag, prev_last_modified)
    return {
        "status": "ok",
        "etag": response_headers.get("etag") or prev_etag,
        "last_modified": response_headers.get("last-modified") or prev_last_modified,
        "entries": entries,
    }
