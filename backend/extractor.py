"""HTML sanitization, normalized Block AST extraction, and hero classification."""

from __future__ import annotations

import hashlib
import html
import ipaddress
import re
import socket
from typing import Any
from urllib.parse import urljoin, urlparse

from bs4 import BeautifulSoup, Comment, NavigableString, Tag
import trafilatura

from . import config as _config

MAX_RASTER_DATA_URI_CHARS = 512 * 1024
MAX_BLOCKS = 500
MAX_TABLE_CELLS = 160
MAX_WALK_DEPTH = 64
SURROGATE_RE = re.compile(r"[\ud800-\udfff]")
LANG_ATTR_RE = re.compile(r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$")

FORBIDDEN_TAGS = frozenset({
    "script", "style", "iframe", "object", "embed", "form", "svg",
    "noscript", "template", "audio", "video", "canvas", "link", "meta",
    "base", "input", "button", "textarea", "select", "option",
})

ALLOWED_TAGS = frozenset({
    "p", "div", "section", "article", "main", "header", "footer", "aside",
    "figure", "figcaption", "blockquote", "pre", "code",
    "h1", "h2", "h3", "h4", "h5", "h6",
    "ul", "ol", "li", "dl", "dt", "dd", "hr", "br",
    "a", "em", "i", "strong", "b", "u", "s", "del", "ins", "mark",
    "small", "sub", "sup", "q", "cite", "abbr", "time", "kbd", "samp", "var",
    "span", "bdi", "img", "picture",
    "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td",
})

BLOCK_CONTAINER_TAGS = frozenset({
    "div", "section", "article", "main", "header", "footer", "aside",
    "body", "dl", "table", "caption", "thead", "tbody", "tfoot", "tr", "td", "th",
})

LAYOUT_TABLE_BLOCK_TAGS = (
    "p", "div", "section", "article", "header", "footer", "aside",
    "figure", "figcaption", "blockquote", "pre", "ul", "ol", "dl", "table",
    "h1", "h2", "h3", "h4", "h5", "h6",
)

SOCIAL_GIANT_DOMAINS = frozenset({
    "x.com", "twitter.com", "mobile.twitter.com",
    "youtube.com", "youtu.be", "m.youtube.com",
    "wikipedia.org", "en.wikipedia.org",
    "amazon.com", "amzn.to",
    "facebook.com", "fb.com", "instagram.com", "linkedin.com",
    "reddit.com", "old.reddit.com", "tiktok.com", "threads.net", "pinterest.com",
})

META_OPENER_RE = re.compile(
    r"^\s*(?:"
    r"(?:hi|hello|hey)\s+(?:everyone|folks|friends|all|there)\b|"
    r"sorry\s+(?:i\s+haven['’]?t\s+posted|for\s+the\s+(?:long\s+)?(?:delay|silence|absence))|"
    r"it['’]?s\s+been\s+(?:a\s+while|a\s+long\s+time|months)\s+since|"
    r"welcome\s+back\b|"
    r"(?:quick|brief)\s+(?:housekeeping|update|announcement|note)\b|"
    r"(?:author['’]?s?|editor['’]?s?)\s+note\b\s*(?:[:—–-]|\s+-)?|"
    r"note\s+from\s+(?:the\s+)?author\b\s*(?:[:—–-])?|"
    r"(?:update|updated|disclosure|correction)\s*[:—–-]|"
    r"in\s+this\s+(?:post|article|essay)\s+i(?:'ll|\s+will|\s+want\s+to)\s+(?:discuss|talk|share|cover)|"
    r"before\s+we\s+(?:begin|start|dive\s+in)|"
    r"(?:cross[- ]?posted|originally\s+published)\s+(?:from|at|on)\b|"
    r"(?:subscribe|support\s+me)\s+(?:to|on)\s+(?:my\s+)?(?:newsletter|patreon|substack)"
    r")",
    re.IGNORECASE,
)

GENERIC_HEADING_RE = re.compile(
    r"^\s*(?:conclusion|references|footnotes|notes|links|bibliography|acknowledg?ments?|about|comments)\s*:?\s*$",
    re.IGNORECASE,
)

BAD_IMAGE_HINT_RE = re.compile(
    r"(?:1x1|pixel|spacer|tracking|beacon|favicon|emoji|badge|button|share[-_]?icon|wp\.com/b\.gif|s\.w\.org/images/core/emoji|twemoji|feedburner|doubleclick|analytics)",
    re.IGNORECASE,
)

HERO_JUNK_URL_RE = re.compile(
    r"(?:"
    r"(?<![a-z0-9])(?:logos?|favicon|sprites?|spritesheet|avatars?|gravatar|icons?|badges?|buttons?|pixels?)(?![a-z0-9])"
    r"|1x1"
    r"|placeholder"
    r"|share[-_]?cards?"
    r"|default[-_]?share"
    r"|share[-_]?default"
    r"|default[-_]?(?:og|open[-_]?graph|social)"
    r"|/acbj(?:[/_.-]|$)"
    r")",
    re.IGNORECASE,
)

YOAST_FOOTER_RE = re.compile(
    r"\s*(?:The|This)\s+post\b.{0,260}?\bappeared\s+first\s+on\b.{0,180}$",
    re.IGNORECASE,
)

BOILERPLATE_LINE_RE = re.compile(
    r"^\s*(?:"
    r"(?:share|post|pin|email)\s+this(?:\s+post|\s+article)?\s*[:!]?$|"
    r"(?:subscribe|sign\s+up|join)\s+(?:to|for)\s+(?:get\s+)?(?:my|our|the|free|new)?\s*"
    r"(?:newsletter|updates?|blog|latest\s+posts?).{0,80}$|"
    r"(?:thanks?\s+for\s+reading|thank\s+you\s+for\s+reading).{0,120}(?:subscribe|share|comment|support).{0,80}$|"
    r"(?:this\s+post\s+is\s+public\s+so\s+feel\s+free\s+to\s+share\s+it\.?$)|"
    r"(?:read\s+more|continue\s+reading)\s*[→›»]?$|"
    r"(?:powered\s+by\s+(?:ghost|wordpress|substack))|"
    r"(?:this\s+site\s+is\s+protected\s+by\s+recaptcha.{0,120}$)|"
    r"(?:leave\s+a\s+reply\s*$)|"
    r"(?:you\s+might\s+also\s+like.{0,80}$)"
    r")",
    re.IGNORECASE,
)

BOILERPLATE_BLOCK_RE = re.compile(
    r"^\s*(?:"
    r"(?:thanks?\s+for\s+reading\b.{0,120}\b(?:subscribe|newsletter))|"
    r"(?:subscribe\s+(?:now|for\s+free|to\s+(?:my|our|this)\s+(?:newsletter|blog|substack|updates)))|"
    r"(?:sign\s+up\s+(?:for|to)\s+(?:my|our|the)\s+newsletter)|"
    r"(?:if\s+you\s+enjoyed\s+this.{0,80}\bsubscribe)|"
    r"(?:(?:share|like)\s+this\s*:?\s*$)|"
    r"(?:leave\s+a\s+comment\s*:?\s*$)|"
    r"(?:no\s+comments(?:\s+yet)?\.?\s*$)|"
    r"(?:comments\s+are\s+closed\.?\s*$)|"
    r"(?:advertisement\s*$)|"
    r"(?:(?:subscribe|sign\s+in|log\s+in)\b.{0,40}\b(?:skip|remove)\s+ad\w*.*$)|"
    r"(?:(?:filed\s+under|tagged\s+with)\s*:)"
    r")",
    re.IGNORECASE,
)

BOILERPLATE_CTA_RE = re.compile(
    r"^\s*(?:"
    r"(?:listen|hear)\s+to\s+(?:this|the)\s+(?:essay|article|story|post|podcast|episode)"
    r"(?:\s*(?:[·•|—–-]|\()\s*.{0,40}\)?|\s+on\s+.{1,40})?\s*[.!]?|"
    r"(?:get\s+rid\s+of|remove|hide|turn\s+off)\s+(?:the\s+)?ads?"
    r"(?:\s+on\s+(?:aeon|this\s+site))?\s*!?|"
    r"(?:support|donate\s+to|give\s+to|fund)\s+"
    r"(?:aeon|our\s+work|our\s+journalism|independent\s+(?:writing|journalism)|"
    r"this\s+(?:site|publication)|us)(?:\s+today)?\s*!?|"
    r"(?:become\s+a\s+(?:member|supporter|patron|subscriber)|"
    r"join\s+(?:today\s+)?(?:our|the)\s+(?:community|newsletter|subscriber))\s*!?|"
    r"(?:make\s+a\s+)?donat(?:e|ion)\s+now\s*!?|"
    r"(?:download|get)\s+(?:the|our)\s+app(?:\s+now)?\s*!?|"
    r"(?:follow|join)\s+us\s+on\s+.{1,30}|"
    r"(?:share|email)\s+this\s+(?:article|essay|post|story)\s*!?|"
    r"(?:read|view)\s+(?:the\s+)?transcript\s*[→›»]?|"
    r"(?:click|tap)\s+here\s+to\s+(?:listen|read|subscribe|support).{0,30}|"
    r"subscribe\s+(?:now|today)\s*!?|"
    r"(?:sign\s+up|subscribe)\s+for\s+(?:our|the)\s+newsletter.{0,30}"
    r")\s*$",
    re.IGNORECASE,
)

HIGHLIGHT_CTA_RE = re.compile(
    r"\b(?:donate|donation|support\s+(?:us|our\s+work|our\s+journalism|aeon|independent|journalism)|"
    r"reader[- ]supported|readers\s+like\s+you|help\s+us\s+(?:keep|continue)|"
    r"keep\s+(?:our|this)\s+(?:journalism|writing|site)|your\s+support|"
    r"become\s+a\s+(?:member|supporter|patron|subscriber)|fund(?:ing)?\s+(?:our|the|independent)|"
    r"tip\s+jar|patron|contribut(?:e|ion)|give\s+now|subscribe|newsletter|"
    r"patreon|buy\s+me\s+a\s+coffee|get\s+rid\s+of\s+(?:the\s+)?ads|ad[- ]free|remove\s+ads|"
    r"listen\s+to\s+this\s+(?:essay|article|story|podcast)|advertisement|sponsored)\b",
    re.IGNORECASE,
)

_BYLINE_NAME_TOKEN = r"(?:[A-Z][\w.'’\-]*|[A-Z]\.)"
_BYLINE_PARTICLE = r"(?:de|del|della|der|den|di|da|du|la|le|van|von|bin|ibn|al|y|e)"
_BYLINE_NAME = (
    rf"(?:{_BYLINE_NAME_TOKEN}|{_BYLINE_PARTICLE})"
    rf"(?:\s+(?:{_BYLINE_NAME_TOKEN}|{_BYLINE_PARTICLE})){{0,2}}"
)
BYLINE_BOILERPLATE_RE = re.compile(
    r"^\s*(?:(?i:by|written\s+by|posted\s+by))\s+"
    rf"{_BYLINE_NAME}"
    rf"(?:\s*(?:&|and)\s*{_BYLINE_NAME})?"
    r"(?:\s*(?:\||•|·|—|–|-|,)\s*.{3,40}|\s+(?i:on|at)\s+.{3,40})?\s*$"
)

DANGLING_COLON_STUB_RE = re.compile(
    r"^\s*[A-Za-z0-9][\w'’\-]*(?:\s+[\w'’\-]+){0,5}\s*:\s*$"
)

STYLE_DIM_RE = {
    "width": re.compile(r"(?:^|;)\s*width\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*(?:px)?\s*(?:;|$)", re.IGNORECASE),
    "height": re.compile(r"(?:^|;)\s*height\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*(?:px)?\s*(?:;|$)", re.IGNORECASE),
}

GRAVATAR_SIZE_RE = re.compile(r"[?&](?:s|size)=([0-9]+)\b", re.IGNORECASE)

LANG_CLASS_RE = re.compile(r"^(?:lang|language)-([a-z0-9_+-]+)$", re.IGNORECASE)
RASTER_DATA_URI_RE = re.compile(
    r"^data:image/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$",
    re.IGNORECASE,
)
WS_RE = re.compile(r"\s+")
SENTENCE_END_RE = re.compile(r"[.!?][\"'”’)\]]*(?=\s|$)")
NUMERIC_HOST_PART_RE = re.compile(r"(?:0x[0-9a-f]+|[0-9]+)", re.IGNORECASE)


XML_DECL_RE = re.compile(r"^\s*<\?xml\b[^>]*\?>", re.IGNORECASE)


def _parse_html(markup: str) -> BeautifulSoup:
    if isinstance(markup, str) and markup.lstrip().startswith("<?xml"):
        markup = XML_DECL_RE.sub("", markup, count=1)
    return BeautifulSoup(markup, "lxml")


def _content_root(soup: BeautifulSoup) -> BeautifulSoup | Tag:
    return soup.body if soup.body else soup


def _serialize_fragment(soup: BeautifulSoup) -> str:
    return _content_root(soup).decode_contents()


def _smooth_soup(soup: BeautifulSoup) -> None:
    """Iteratively merge adjacent NavigableStrings (iterative Tag.smooth)."""
    stack = [soup]
    while stack:
        node = stack.pop()
        if not isinstance(node, Tag):
            continue
        for child in list(node.contents):
            if isinstance(child, Tag):
                stack.append(child)
        contents = node.contents
        marked = [
            i
            for i in range(len(contents) - 1)
            if type(contents[i]) is NavigableString and type(contents[i + 1]) is NavigableString
        ]
        for i in reversed(marked):
            a = node.contents[i]
            b = node.contents[i + 1]
            b.extract()
            a.replace_with(NavigableString(a + b))


def _scrub_text(text: Any) -> str:
    if not isinstance(text, str):
        return ""
    return SURROGATE_RE.sub("\ufffd", text)


def _safe_urljoin(base: str, ref: Any) -> str:
    if not isinstance(ref, str):
        return ""
    try:
        return urljoin(base, ref.strip())
    except ValueError:
        return ""


def _normalize_ws(text: str) -> str:
    return WS_RE.sub(" ", text or "").strip()


def _word_count(text: str) -> int:
    if not text:
        return 0
    return len(re.findall(r"\S+", text))


def _is_safe_raster_data_uri(uri: str) -> bool:
    if not isinstance(uri, str) or len(uri) > MAX_RASTER_DATA_URI_CHARS:
        return False
    return bool(RASTER_DATA_URI_RE.fullmatch(uri))


def _is_safe_svg_data_uri(uri: str) -> bool:
    """SVG data URIs are never accepted; retained so callers cannot re-enable them."""
    return False


def _looks_numeric_host(host: str) -> bool:
    parts = host.split(".")
    return bool(parts) and all(NUMERIC_HOST_PART_RE.fullmatch(part) for part in parts)


def _parse_ip_literal(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        pass
    if _looks_numeric_host(host):
        try:
            return ipaddress.IPv4Address(socket.inet_aton(host))
        except OSError:
            return None
    return None


def _is_private_host(hostname: str) -> bool:
    host = (hostname or "").strip().strip("[]").lower().rstrip(".")
    if not host or "%" in host:
        return True
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal", ".arpa", ".localdomain")):
        return True
    ip = _parse_ip_literal(host)
    if ip is not None:
        return not _config._is_public_ip(ip)
    if ":" in host or _looks_numeric_host(host):
        return True
    return "." not in host


def _validate_url(
    raw_url: str | None,
    *,
    allow_raster_data: bool = False,
    allow_svg_data: bool = False,
) -> str | None:
    if not isinstance(raw_url, str):
        return None
    cleaned = raw_url.strip()
    if not cleaned or any(ord(ch) < 32 for ch in cleaned):
        return None
    lower = cleaned.lower()
    if lower.startswith("data:"):
        if allow_raster_data or allow_svg_data:
            return cleaned if _is_safe_raster_data_uri(cleaned) else None
        return None
    try:
        parsed = urlparse(cleaned)
    except ValueError:
        return None
    if "@" in parsed.netloc or parsed.username or parsed.password:
        return None
    if parsed.scheme.lower() in ("http", "https") and parsed.netloc:
        try:
            hostname = parsed.hostname
        except ValueError:
            return None
        if not hostname or _is_private_host(hostname):
            return None
        return cleaned
    return None


def _parse_px_dimension(val: Any) -> int | None:
    if val is None:
        return None
    s = str(val).strip().lower()
    if not s or "%" in s or "auto" in s or "em" in s or "rem" in s or "vw" in s or "vh" in s:
        return None
    m = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)\s*(?:px)?", s)
    if not m:
        return None
    return int(float(m.group(1)))


def _extract_dim_pair(
    width: Any = None,
    height: Any = None,
    style: Any = None,
) -> tuple[int | None, int | None]:
    w = _parse_px_dimension(width)
    h = _parse_px_dimension(height)
    if isinstance(style, str) and style.strip():
        if w is None:
            mw = STYLE_DIM_RE["width"].search(style)
            if mw:
                w = int(float(mw.group(1)))
        if h is None:
            mh = STYLE_DIM_RE["height"].search(style)
            if mh:
                h = int(float(mh.group(1)))
    return w, h


def _is_junk_image(
    url: str,
    width: Any = None,
    height: Any = None,
    style: Any = None,
) -> bool:
    if not isinstance(url, str) or not url.strip():
        return True
    lower = url.strip().lower()
    if lower.startswith("data:image/gif"):
        return True
    if lower.startswith("data:") and not _is_safe_raster_data_uri(url):
        return True
    if BAD_IMAGE_HINT_RE.search(lower):
        return True

    w, h = _extract_dim_pair(width, height, style)
    if (w is not None and w < 32) or (h is not None and h < 32):
        return True

    if "gravatar" in lower:
        m = GRAVATAR_SIZE_RE.search(lower)
        g_size = int(m.group(1)) if m else None
        if g_size is not None and g_size < 100:
            return True
        if g_size is None and ((w is None and h is None) or (w is not None and w < 100) or (h is not None and h < 100)):
            return True

    return False


def _first_srcset_url(srcset: Any) -> str | None:
    if not isinstance(srcset, str) or not srcset.strip():
        return None
    first_item = srcset.split(",")[0].strip()
    if not first_item:
        return None
    url_part = first_item.split()[0].strip()
    return url_part or None


def _is_placeholder_src(src: Any, has_lazy_candidate: bool) -> bool:
    if not isinstance(src, str) or not src.strip():
        return True
    low = src.strip().lower()
    if low.startswith("data:image/gif"):
        return True
    if has_lazy_candidate and low.startswith("data:"):
        return True
    if has_lazy_candidate and any(tok in low for tok in ("placeholder", "blank.gif", "spacer", "1x1", "loading.gif")):
        return True
    return False


def _promote_and_resolve_images(soup: BeautifulSoup, base_url: str = "") -> None:
    can_resolve = bool(_validate_url(base_url))

    for img in soup.find_all("img"):
        lazy_candidates: list[str] = []
        for attr in ("data-src", "data-lazy-src", "data-original"):
            val = img.get(attr)
            if isinstance(val, str) and val.strip():
                lazy_candidates.append(val.strip())

        parent = img.parent
        if isinstance(parent, Tag) and parent.name and parent.name.lower() == "picture":
            for source in parent.find_all("source"):
                for s_attr in ("srcset", "data-srcset"):
                    s_url = _first_srcset_url(source.get(s_attr))
                    if s_url:
                        lazy_candidates.append(s_url)

        for s_attr in ("srcset", "data-srcset"):
            s_url = _first_srcset_url(img.get(s_attr))
            if s_url:
                lazy_candidates.append(s_url)

        cur_src = img.get("src")
        chosen: str | None = None
        if not _is_placeholder_src(cur_src, bool(lazy_candidates)):
            chosen = str(cur_src).strip()
        elif lazy_candidates:
            chosen = lazy_candidates[0]

        if chosen:
            low = chosen.lower()
            if can_resolve and not low.startswith(("http://", "https://", "data:", "javascript:", "vbscript:", "mailto:")):
                chosen = _safe_urljoin(base_url, chosen)
            if chosen:
                img["src"] = chosen


def _resolve_relative_urls_in_soup(soup: BeautifulSoup, base_url: str) -> None:
    _promote_and_resolve_images(soup, base_url)
    if not _validate_url(base_url):
        return
    for tag in soup.find_all("a"):
        val = tag.get("href")
        if not isinstance(val, str):
            continue
        stripped = val.strip()
        if not stripped or stripped.startswith("#"):
            continue
        low = stripped.lower()
        if low.startswith(("http://", "https://", "data:", "javascript:", "vbscript:", "mailto:")):
            continue
        joined = _safe_urljoin(base_url, stripped)
        if joined:
            tag["href"] = joined


def _resolve_relative_urls(raw_html: str, base_url: str) -> str:
    """Resolve relative href/src URLs and promote lazy-loaded image attributes."""
    if not raw_html:
        return raw_html
    soup = _parse_html(raw_html)
    _resolve_relative_urls_in_soup(soup, base_url)
    return _serialize_fragment(soup)


def _extract_language(tag: Tag) -> str:
    for candidate in (tag, tag.find("code") if tag.name == "pre" else None):
        if not isinstance(candidate, Tag):
            continue
        data_lang = candidate.get("data-language") or candidate.get("data-lang")
        if isinstance(data_lang, str) and re.fullmatch(r"[a-zA-Z0-9_+-]{1,24}", data_lang.strip()):
            return data_lang.strip().lower()
        classes = candidate.get("class") or []
        if isinstance(classes, str):
            classes = classes.split()
        for cls in classes:
            m = LANG_CLASS_RE.match(str(cls).strip())
            if m:
                return m.group(1).lower()
    return ""


def _sanitize_soup(soup: BeautifulSoup) -> None:
    for comment in soup.find_all(string=lambda s: isinstance(s, Comment)):
        comment.extract()

    for tag in list(soup.find_all(list(FORBIDDEN_TAGS))):
        tag.decompose()

    _promote_and_resolve_images(soup, "")

    # Collapse redundant nested <pre><pre>...</pre></pre> often produced by extractors.
    for pre in list(soup.find_all("pre")):
        if pre.parent is None:
            continue
        children = [c for c in pre.contents if not (isinstance(c, NavigableString) and not str(c).strip())]
        if len(children) == 1 and isinstance(children[0], Tag) and children[0].name == "pre":
            children[0].unwrap()

    # Unwrap structural wrappers (html/body) and disallowed non-dangerous tags.
    for tag in list(soup.find_all(True)):
        if tag.parent is None:
            continue
        name = tag.name.lower()
        if name in ("html", "body", "head"):
            continue
        if name not in ALLOWED_TAGS:
            tag.unwrap()

    for tag in list(soup.find_all(True)):
        if tag.parent is None:
            continue
        name = tag.name.lower()
        if name in ("html", "body", "head"):
            continue

        orig_attrs = dict(tag.attrs)
        new_attrs: dict[str, Any] = {}

        if orig_attrs.get("data-resume-anchor") == "true":
            new_attrs["data-resume-anchor"] = "true"

        raw_lang = orig_attrs.get("lang")
        if isinstance(raw_lang, str) and re.match(
            r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$", raw_lang.strip()
        ):
            new_attrs["lang"] = raw_lang.strip()[:35]
        raw_dir = orig_attrs.get("dir")
        if isinstance(raw_dir, str) and raw_dir.strip().lower() in ("ltr", "rtl", "auto"):
            new_attrs["dir"] = raw_dir.strip().lower()

        if name == "a":
            safe_href = _validate_url(orig_attrs.get("href"), allow_raster_data=False)
            if not safe_href:
                tag.unwrap()
                continue
            new_attrs["href"] = safe_href
            if isinstance(orig_attrs.get("title"), str) and orig_attrs["title"].strip():
                new_attrs["title"] = orig_attrs["title"].strip()[:200]
            new_attrs["rel"] = "noopener noreferrer"

        elif name == "img":
            safe_src = _validate_url(orig_attrs.get("src"), allow_raster_data=True)
            if not safe_src or _is_junk_image(
                safe_src,
                orig_attrs.get("width"),
                orig_attrs.get("height"),
                orig_attrs.get("style"),
            ):
                tag.decompose()
                continue
            new_attrs["src"] = safe_src
            for attr in ("alt", "title", "width", "height"):
                val = orig_attrs.get(attr)
                if isinstance(val, str) and val.strip():
                    new_attrs[attr] = val.strip()[:300]
            if orig_attrs.get("loading") in ("lazy", "eager"):
                new_attrs["loading"] = orig_attrs["loading"]

        elif name in ("pre", "code"):
            lang = _extract_language(tag)
            if lang:
                new_attrs["class"] = [f"language-{lang}"]

        elif name in ("th", "td"):
            for span_attr in ("colspan", "rowspan"):
                val = orig_attrs.get(span_attr)
                if isinstance(val, str) and val.strip().isdigit():
                    clamped = max(1, min(100, int(val.strip())))
                    new_attrs[span_attr] = str(clamped)

        elif name == "ol":
            val = orig_attrs.get("start")
            if isinstance(val, str) and val.strip().isdigit():
                new_attrs["start"] = str(max(1, min(999999, int(val.strip()))))

        elif name == "time":
            val = orig_attrs.get("datetime")
            if isinstance(val, str) and val.strip():
                new_attrs["datetime"] = val.strip()[:64]

        tag.attrs = new_attrs


def sanitize_html(raw_html: str) -> str:
    """Strict allowlist HTML sanitizer preserving semantic reading markup and resume anchors."""
    raw_html = _scrub_text(raw_html)
    if not raw_html.strip():
        return ""
    soup = _parse_html(raw_html)
    _sanitize_soup(soup)
    return _serialize_fragment(soup).strip()


def _is_meta_opener(text: str) -> bool:
    return bool(META_OPENER_RE.search(text or ""))


def _is_highlight_substantive(block: dict[str, Any]) -> bool:
    if not isinstance(block, dict):
        return False
    if block.get("type") not in ("paragraph", "blockquote"):
        return False
    text = str(block.get("text") or "").strip()
    if not text or _is_meta_opener(text):
        return False
    words = _word_count(text)
    if int(block.get("wordCount") or words) < 8:
        return False
    if HIGHLIGHT_CTA_RE.search(text):
        return False
    cleaned = _strip_boilerplate_text(text)
    return bool(cleaned) and cleaned == text


def _hero_preview_indices(blocks: list[dict[str, Any]]) -> set[int]:
    indices: set[int] = set()
    for i, block in enumerate(blocks):
        if block.get("type") not in ("paragraph", "blockquote"):
            continue
        text = str(block.get("text") or "").strip()
        if not text or _is_meta_opener(text) or _word_count(text) < 4:
            continue
        indices.add(i)
        if len(indices) >= 2:
            break
    return indices


def _score_block(block: dict[str, Any], index: int, total: int, first_substantive_idx: int | None) -> float:
    btype = block["type"]
    wc = block.get("wordCount", 0)
    pos = index / max(1, total - 1)

    if btype in ("paragraph", "blockquote") and _is_meta_opener(block.get("text", "")):
        return 0.05

    if btype == "blockquote":
        score = 0.88 if wc >= 6 else 0.55
        if 0.15 <= pos <= 0.80:
            score += 0.06
        return round(max(0.0, min(1.0, score)), 4)

    if btype == "heading":
        text = block.get("text", "")
        if GENERIC_HEADING_RE.match(text):
            return 0.22
        if block.get("level") == 2:
            score = 0.76 + (0.06 if 0.20 <= pos <= 0.75 else 0.0)
            return round(max(0.0, min(1.0, score)), 4)
        return 0.52

    if btype == "paragraph":
        text = block.get("text", "")
        if wc < 10:
            return 0.18
        score = 0.44
        if 22 <= wc <= 85:
            score += 0.16
        elif wc > 85:
            score += 0.08
        # Bell curve peaking in the central essay body
        centrality = max(0.0, 1.0 - abs(pos - 0.48) * 1.8)
        score += 0.20 * centrality
        if index == first_substantive_idx:
            score += 0.14
        if any(ch in text for ch in ("—", "?", ":")):
            score += 0.05
        return round(max(0.0, min(1.0, score)), 4)

    if btype == "image":
        return 0.55 if block.get("caption") else 0.35

    if btype == "code":
        lines = (block.get("code") or "").splitlines()
        return 0.52 if 1 < len(lines) <= 10 else 0.32

    if btype == "list":
        return 0.44 if block.get("items") else 0.15

    return 0.25


def _select_deep_dive_anchor_index(blocks: list[dict[str, Any]]) -> int | None:
    """Pick 3 verbatim highlight beats and return the index right after beat 3."""
    n = len(blocks)
    if n < 4:
        return None

    # Beat 1: earliest substantive opening paragraph or blockquote
    beat1 = None
    early_limit = max(2, int(n * 0.45))
    for i in range(min(early_limit, n - 3)):
        b = blocks[i]
        if b["type"] in ("paragraph", "blockquote") and b["highlightScore"] >= 0.30 and not _is_meta_opener(b.get("text", "")):
            beat1 = i
            break
    if beat1 is None:
        for i in range(n - 3):
            if (
                blocks[i]["type"] in ("paragraph", "blockquote")
                and blocks[i]["wordCount"] >= 8
                and not _is_meta_opener(blocks[i].get("text", ""))
            ):
                beat1 = i
                break
    if beat1 is None:
        beat1 = 0

    # Beat 2: highest-scoring blockquote or substantive paragraph in (beat1, n - 2)
    beat2_candidates = [
        i for i in range(beat1 + 1, n - 2)
        if blocks[i]["type"] in ("blockquote", "paragraph")
        and blocks[i]["wordCount"] >= 6
        and not _is_meta_opener(blocks[i].get("text", ""))
    ]
    if beat2_candidates:
        beat2 = max(
            beat2_candidates,
            key=lambda i: (blocks[i]["highlightScore"] + (0.12 if blocks[i]["type"] == "blockquote" else 0.0), -i),
        )
    else:
        beat2 = beat1 + 1

    # Beat 3: key <h2> section opener or substantive turning-point block in (beat2, n - 1)
    beat3_candidates = [
        i for i in range(beat2 + 1, n - 1)
        if (blocks[i]["type"] == "heading" and blocks[i].get("level") == 2 and not _is_meta_opener(blocks[i].get("text", "")))
        or (
            blocks[i]["type"] in ("paragraph", "blockquote")
            and blocks[i]["wordCount"] >= 10
            and not _is_meta_opener(blocks[i].get("text", ""))
        )
    ]
    if beat3_candidates:
        beat3 = max(
            beat3_candidates,
            key=lambda i: (
                blocks[i]["highlightScore"] + (0.12 if blocks[i]["type"] == "heading" else 0.0),
                -i,
            ),
        )
    else:
        beat3 = min(n - 2, beat2 + 1)

    anchor_idx = beat3 + 1
    return anchor_idx if 0 <= anchor_idx < n else None


def _strip_yoast_footer(text: str) -> str:
    source = text or ""
    tail_start = max(0, len(source) - 900)
    tail = source[tail_start:]
    match = YOAST_FOOTER_RE.search(tail)
    if not match:
        return source.strip()
    return source[: tail_start + match.start()].strip()


def _extract_inline_text(node: Tag | NavigableString) -> str:
    """Extract text preserving inline punctuation spacing while breaking on <br>/<td>/<th>."""
    if isinstance(node, NavigableString):
        return _normalize_ws(str(node))

    parts: list[str] = []
    block_sep_tags = {"p", "div", "li", "tr", "dt", "dd", "blockquote", "figcaption", "h1", "h2", "h3", "h4", "h5", "h6"}
    sep_sentinel = object()

    stack: list[Any] = [(node, True)]
    while stack:
        item = stack.pop()
        if item is sep_sentinel:
            parts.append(" ")
            continue
        el, is_root = item
        if isinstance(el, Comment):
            continue
        if isinstance(el, NavigableString):
            parts.append(str(el))
            continue
        if not isinstance(el, Tag):
            continue
        lname = (el.name or "").lower()
        if lname == "br":
            parts.append(" ")
            continue
        children = list(el.children)
        if lname in ("td", "th") or (not is_root and lname in block_sep_tags):
            parts.append(" ")
            stack.append(sep_sentinel)
            for ch in reversed(children):
                stack.append((ch, False))
            continue
        for ch in reversed(children):
            stack.append((ch, False))
    return _normalize_ws("".join(parts))


def _strip_boilerplate_text(text: str) -> str:
    cleaned = _strip_yoast_footer(text)
    if not cleaned:
        return ""
    if BOILERPLATE_BLOCK_RE.search(cleaned):
        return ""
    if DANGLING_COLON_STUB_RE.match(cleaned):
        return ""
    words = _word_count(cleaned)
    if words <= 18 and (
        BOILERPLATE_LINE_RE.search(cleaned) or BOILERPLATE_CTA_RE.search(cleaned)
    ):
        return ""
    if words <= 14 and BYLINE_BOILERPLATE_RE.match(cleaned):
        return ""
    return cleaned


def _strip_boilerplate_in_soup(soup: BeautifulSoup) -> bool:
    changed = False
    for tag in _content_root(soup).find_all(["p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"]):
        if tag.find_parent("blockquote") is not None and tag.name != "blockquote":
            continue
        text = _normalize_ws(tag.get_text(" "))
        if text and not _strip_boilerplate_text(text):
            tag.decompose()
            changed = True
    return changed


def _strip_boilerplate_from_html(reader_html: str) -> str:
    if not reader_html:
        return reader_html
    soup = _parse_html(reader_html)
    changed = _strip_boilerplate_in_soup(soup)
    return _serialize_fragment(soup).strip() if changed else reader_html


def _blocks_and_nodes_from_soup(
    soup: BeautifulSoup,
) -> tuple[list[dict[str, Any]], int, list[Tag], BeautifulSoup | None]:
    _promote_and_resolve_images(soup, "")
    root = _content_root(soup)

    blocks: list[dict[str, Any]] = []
    node_refs: list[Tag] = []
    pending_anchor = False

    def emit(block: dict[str, Any], node: Tag) -> None:
        nonlocal pending_anchor
        if len(blocks) >= MAX_BLOCKS:
            return
        has_explicit = node.get("data-resume-anchor") == "true"
        block["isResumeAnchor"] = bool(pending_anchor or has_explicit)
        pending_anchor = False
        blocks.append(block)
        node_refs.append(node)

    def _emit_paragraph(text: str, node: Tag) -> None:
        if not text:
            return
        emit({
            "type": "paragraph",
            "text": text,
            "wordCount": _word_count(text),
            "highlightScore": 0.0,
            "isResumeAnchor": False,
        }, node)

    def _emit_table(table: Tag) -> None:
        parts: list[str] = []
        caption = table.find("caption", recursive=False) or table.find("caption")
        caption_text = ""
        if caption is not None:
            caption_text = _strip_boilerplate_text(_extract_inline_text(caption))
            if caption_text:
                parts.append(caption_text)
        cells = 0
        rows = table.find_all("tr")
        if rows:
            for row in rows:
                row_parts: list[str] = []
                cell_nodes = row.find_all(["th", "td"], recursive=False)
                if not cell_nodes:
                    cell_nodes = row.find_all(["th", "td"])
                for cell in cell_nodes:
                    if cells >= MAX_TABLE_CELLS:
                        break
                    text = _extract_inline_text(cell)
                    if text:
                        row_parts.append(text)
                        cells += 1
                if row_parts:
                    parts.append(" | ".join(row_parts))
                if cells >= MAX_TABLE_CELLS:
                    break
        else:
            for cell in table.find_all(["th", "td"])[:MAX_TABLE_CELLS]:
                text = _extract_inline_text(cell)
                if text:
                    parts.append(text)
        text = _strip_boilerplate_text(_normalize_ws(" ".join(parts)))
        if text and (_word_count(text) >= 3 or caption_text):
            _emit_paragraph(text, table)

    def _emit_img(img_tag: Tag, node_for_ref: Tag, caption_override: str = "", *, from_figure: bool = False) -> bool:
        url = (img_tag.get("src") or "").strip()
        if not url or not _validate_url(url, allow_raster_data=True):
            return False
        if _is_junk_image(url, img_tag.get("width"), img_tag.get("height"), img_tag.get("style")):
            return False
        caption = caption_override or _normalize_ws(img_tag.get("alt") or "")
        w, h = _extract_dim_pair(img_tag.get("width"), img_tag.get("height"), img_tag.get("style"))
        blk: dict[str, Any] = {
            "type": "image",
            "url": url,
            "caption": caption,
            "wordCount": _word_count(caption),
            "highlightScore": 0.0,
            "isResumeAnchor": False,
        }
        if from_figure:
            blk["_fromFigure"] = True
        if w is not None:
            blk["_width"] = w
        if h is not None:
            blk["_height"] = h
        emit(blk, node_for_ref)
        return True

    def walk(container: Tag, depth: int = 0) -> None:
        nonlocal pending_anchor
        if depth > MAX_WALK_DEPTH or len(blocks) >= MAX_BLOCKS:
            return
        for child in container.children:
            if len(blocks) >= MAX_BLOCKS:
                return
            if isinstance(child, Comment):
                continue
            if isinstance(child, NavigableString):
                text = _strip_boilerplate_text(_normalize_ws(str(child)))
                if text and _word_count(text) >= 3:
                    p_tag = soup.new_tag("p")
                    p_tag.string = text
                    _emit_paragraph(text, p_tag)
                continue
            if not isinstance(child, Tag):
                continue

            name = child.name.lower()
            if depth >= MAX_WALK_DEPTH and name not in ("table", "pre"):
                _emit_paragraph(_strip_boilerplate_text(_extract_inline_text(child)), child)
                continue

            if child.get("data-resume-anchor") == "true" and name == "span" and not _normalize_ws(child.get_text("", strip=False)):
                pending_anchor = True
                continue

            if name in ("h1", "h2", "h3", "h4", "h5", "h6"):
                text = _extract_inline_text(child)
                if text:
                    level = 2 if name in ("h1", "h2") else 3
                    emit({
                        "type": "heading",
                        "level": level,
                        "text": text,
                        "wordCount": _word_count(text),
                        "highlightScore": 0.0,
                        "isResumeAnchor": False,
                    }, child)
                continue

            if name == "blockquote":
                text = _strip_boilerplate_text(_extract_inline_text(child))
                if text:
                    emit({
                        "type": "blockquote",
                        "text": text,
                        "wordCount": _word_count(text),
                        "highlightScore": 0.0,
                        "isResumeAnchor": False,
                    }, child)
                continue

            if name == "pre":
                raw_code = child.get_text("\n")
                lines = raw_code.splitlines()
                while lines and not lines[0].strip():
                    lines.pop(0)
                while lines and not lines[-1].strip():
                    lines.pop()
                code_text = "\n".join(lines)
                if code_text.strip():
                    lang = _extract_language(child)
                    emit({
                        "type": "code",
                        "language": lang,
                        "code": code_text,
                        "wordCount": _word_count(code_text),
                        "highlightScore": 0.0,
                        "isResumeAnchor": False,
                    }, child)
                continue

            if name in ("ul", "ol"):
                items = [
                    _extract_inline_text(li)
                    for li in child.find_all("li", recursive=False)
                ]
                items = [it for it in items if it]
                if not items:
                    items = [
                        _extract_inline_text(li)
                        for li in child.find_all("li")
                    ]
                    items = [it for it in items if it]
                if items:
                    emit({
                        "type": "list",
                        "ordered": name == "ol",
                        "items": items,
                        "wordCount": sum(_word_count(it) for it in items),
                        "highlightScore": 0.0,
                        "isResumeAnchor": False,
                    }, child)
                continue

            if name == "table":
                if child.find(list(LAYOUT_TABLE_BLOCK_TAGS)) is not None:
                    walk(child, depth + 1)
                else:
                    _emit_table(child)
                continue

            if name == "figure":
                img = child.find("img")
                figcaption = child.find("figcaption")
                caption = _extract_inline_text(figcaption) if figcaption else ""
                if img and img.get("src"):
                    _emit_img(img, child, caption_override=caption, from_figure=True)
                else:
                    walk(child, depth + 1)
                continue

            if name == "img":
                _emit_img(child, child)
                continue

            if name == "p":
                imgs = child.find_all("img")
                for img in imgs:
                    _emit_img(img, child)
                text = _strip_boilerplate_text(_extract_inline_text(child))
                _emit_paragraph(text, child)
                continue

            if name in BLOCK_CONTAINER_TAGS or name in ("span", "picture", "tr"):
                if child.get("data-resume-anchor") == "true":
                    pending_anchor = True
                walk(child, depth + 1)
                continue

            # Inline or remaining block-like fallback
            text = _strip_boilerplate_text(_extract_inline_text(child))
            _emit_paragraph(text, child)

    walk(root)

    for idx, block in enumerate(blocks):
        primary = (
            block.get("text")
            or block.get("code")
            or block.get("caption")
            or block.get("url")
            or ""
        )
        digest = hashlib.sha1(
            f"{block.get('type')}:\0{str(primary)[:240]}".encode("utf-8")
        ).hexdigest()[:10]
        block["blockId"] = f"blk-{idx}-{digest}"

    total_word_count = sum(b["wordCount"] for b in blocks)

    first_substantive_idx = None
    for idx, b in enumerate(blocks):
        if b["type"] == "paragraph" and b["wordCount"] >= 15 and not _is_meta_opener(b.get("text", "")):
            first_substantive_idx = idx
            break

    for idx, b in enumerate(blocks):
        b["highlightScore"] = _score_block(b, idx, len(blocks), first_substantive_idx)

    if total_word_count >= 1400 and not any(b["isResumeAnchor"] for b in blocks):
        anchor_idx = _select_deep_dive_anchor_index(blocks)
        if anchor_idx is not None:
            blocks[anchor_idx]["isResumeAnchor"] = True

    return blocks, total_word_count, node_refs, soup


def _html_to_blocks_with_nodes(clean_html: str) -> tuple[list[dict[str, Any]], int, list[Tag], BeautifulSoup | None]:
    clean_html = _scrub_text(clean_html)
    if not clean_html.strip():
        return [], 0, [], None
    return _blocks_and_nodes_from_soup(_parse_html(clean_html))


def html_to_blocks(clean_html: str) -> tuple[list[dict[str, Any]], int]:
    """Convert sanitized HTML into normalized Block AST items and total word count."""
    blocks, total_word_count, _, _ = _html_to_blocks_with_nodes(clean_html)
    return blocks, total_word_count


def classify_hero(
    blocks: list[dict[str, Any]],
    title: str,
    has_hero_image: bool,
    code_snippet: dict[str, str] | None,
) -> str:
    """Choose the Hero Card archetype: photo-essay | code-card | photo-hero | typographic-poster."""
    num_images = sum(1 for b in blocks if b.get("type") == "image")
    total_words = sum(b.get("wordCount", 0) for b in blocks)

    image_density = (num_images / max(1.0, total_words / 200.0)) if total_words > 0 else float(num_images)
    if (
        (num_images >= 3 and image_density >= 1.0)
        or (num_images >= 2 and total_words <= 700)
        or (has_hero_image and num_images >= 1 and total_words <= 500 and "photo" in (title or "").lower())
    ):
        return "photo-essay"

    if code_snippet and not has_hero_image:
        return "code-card"

    if has_hero_image:
        return "photo-hero"

    return "typographic-poster"


def _last_sentence_end(text: str, max_len: int, min_len: int = 80) -> int | None:
    last: int | None = None
    for match in SENTENCE_END_RE.finditer(text[: max_len + 1]):
        end = match.end()
        if min_len <= end <= max_len:
            last = end
    return last


def _extract_hook_excerpt(blocks: list[dict[str, Any]], title: str = "") -> str:
    norm_title = _normalize_ws(title).lower()
    candidates: list[str] = []
    for b in blocks:
        if b.get("type") not in ("paragraph", "blockquote"):
            continue
        text = (b.get("text") or "").strip()
        if not text:
            continue
        if _is_meta_opener(text):
            continue
        if _normalize_ws(text).lower() == norm_title:
            continue
        if _word_count(text) < 4:
            continue
        candidates.append(text)
    if not candidates:
        return ""

    max_len = 520
    min_len = 280
    text = ""
    for candidate in candidates:
        if len(text) >= max_len:
            break
        text = f"{text} {candidate}".strip() if text else candidate.strip()
    text = _normalize_ws(text)
    if not text:
        return ""

    if len(text) <= max_len:
        if re.search(r"[.!?][\"'”’)\]]*$", text):
            return text
        cut = _last_sentence_end(text, max_len)
        if cut is not None:
            return text[:cut].rstrip()
        return text.rstrip(" ,;:-")

    cut = _last_sentence_end(text, max_len, min_len)
    if cut is not None:
        return text[:cut].rstrip()
    fallback = text[: max_len - 1]
    last_space = fallback.rfind(" ")
    if last_space >= 80:
        fallback = fallback[:last_space]
    return fallback.rstrip(" ,;:-") + "…"


def _extract_code_preview(blocks: list[dict[str, Any]]) -> dict[str, str] | None:
    code_blocks = [b for b in blocks if b.get("type") == "code" and b.get("code")]
    if not code_blocks:
        return None
    # Prefer crisp multi-line snippets (2..8 lines)
    preferred = [b for b in code_blocks if 2 <= len(b["code"].splitlines()) <= 8]
    chosen = preferred[0] if preferred else code_blocks[0]
    lines = chosen["code"].splitlines()[:6]
    snippet = "\n".join(lines).strip()
    if not snippet:
        return None
    return {
        "language": chosen.get("language") or "text",
        "code": snippet,
    }


def _is_acceptable_hero_image(
    img_url: str,
    width: str | None = None,
    height: str | None = None,
    style: str | None = None,
) -> bool:
    if not _validate_url(img_url, allow_raster_data=True):
        return False
    if _is_junk_image(img_url, width, height, style):
        return False
    if HERO_JUNK_URL_RE.search(img_url):
        return False
    w, h = _extract_dim_pair(width, height, style)
    if (w is not None and w < 240) or (h is not None and h < 160):
        return False
    if w is not None and h is not None and h > 0:
        ratio = w / h
        if ratio > 4.0 or ratio < 0.25:
            return False
    return True


def _resolve_candidate_url(candidate: str, base_url: str) -> str:
    cleaned = candidate.strip()
    if _validate_url(base_url) and not cleaned.lower().startswith(("http://", "https://", "data:")):
        return _safe_urljoin(base_url, cleaned)
    return cleaned


def _extract_hero_image(
    soup: BeautifulSoup,
    blocks: list[dict[str, Any]],
    base_url: str,
    fallback_hero_image: str | None = None,
) -> dict[str, str] | None:
    # 1. OpenGraph / Twitter meta images
    alt_meta = (
        soup.find("meta", attrs={"property": "og:image:alt"})
        or soup.find("meta", attrs={"name": "twitter:image:alt"})
    )
    meta_alt = _normalize_ws(alt_meta["content"]) if alt_meta and isinstance(alt_meta.get("content"), str) else ""

    def _meta_dim(prop: str) -> str | None:
        tag = soup.find("meta", attrs={"property": prop}) or soup.find("meta", attrs={"name": prop})
        if tag and isinstance(tag.get("content"), str) and tag["content"].strip():
            return tag["content"].strip()
        return None

    og_width = _meta_dim("og:image:width")
    og_height = _meta_dim("og:image:height")
    meta_dim_map: dict[str, tuple[str | None, str | None]] = {}
    meta_candidates: list[tuple[str, str | None, str | None]] = []
    for attr_key, attr_val in (
        ("property", "og:image"),
        ("property", "og:image:secure_url"),
        ("name", "twitter:image"),
        ("property", "twitter:image"),
        ("name", "twitter:image:src"),
        ("property", "twitter:image:src"),
    ):
        meta = soup.find("meta", attrs={attr_key: attr_val})
        if meta and isinstance(meta.get("content"), str) and meta["content"].strip():
            candidate = _resolve_candidate_url(meta["content"], base_url)
            is_og = attr_val.startswith("og:image")
            if is_og:
                meta_dim_map.setdefault(candidate, (og_width, og_height))
            meta_candidates.append((candidate, og_width if is_og else None, og_height if is_og else None))

    for candidate, width, height in meta_candidates:
        if _is_acceptable_hero_image(candidate, width, height):
            return {"url": candidate, "alt": meta_alt}

    # 2. RSS/Atom/JSON feed-level cover image
    if isinstance(fallback_hero_image, str) and fallback_hero_image.strip():
        candidate = _resolve_candidate_url(fallback_hero_image, base_url)
        meta_w, meta_h = meta_dim_map.get(candidate, (None, None))
        if _is_acceptable_hero_image(candidate, meta_w, meta_h):
            return {"url": candidate, "alt": ""}

    # 3. Large <figure> / content image blocks (preferring cover photos over small inline icons)
    dim_map: dict[str, tuple[str | None, str | None, str | None, bool]] = {}

    def _dim_rank(entry: tuple[str | None, str | None, str | None, bool]) -> tuple[int, int]:
        w_str, h_str, style_str, in_figure = entry
        w_val = _parse_px_dimension(w_str) if w_str is not None else None
        h_val = _parse_px_dimension(h_str) if h_str is not None else None
        if w_val is None and h_val is None:
            return (2, 1 if in_figure else 0)
        if (w_val is not None and w_val < 120) or (h_val is not None and h_val < 120):
            return (0, 1 if in_figure else 0)
        return (1, (w_val or 0) * (h_val or 0) + (w_val or 0) + (h_val or 0))

    for img in soup.find_all("img"):
        raw_src = img.get("src") or img.get("data-src") or img.get("data-lazy-src")
        if isinstance(raw_src, str) and raw_src.strip():
            resolved = _resolve_candidate_url(raw_src, base_url)
            in_figure = img.find_parent("figure") is not None
            candidate_dim = (
                str(img.get("width")) if img.get("width") is not None else None,
                str(img.get("height")) if img.get("height") is not None else None,
                str(img.get("style")) if img.get("style") is not None else None,
                in_figure,
            )
            existing = dim_map.get(resolved)
            if existing is None:
                dim_map[resolved] = candidate_dim
            else:
                existing_fig = existing[3] or in_figure
                if _dim_rank(candidate_dim) > _dim_rank(existing):
                    dim_map[resolved] = (*candidate_dim[:3], existing_fig)
                elif existing_fig and not existing[3]:
                    dim_map[resolved] = (*existing[:3], True)

    candidates: list[tuple[tuple[int, int, int, int], str, str]] = []
    for idx, b in enumerate(blocks):
        if b.get("type") != "image":
            continue
        url = b.get("url", "")
        w_str, h_str, style_str, in_fig = dim_map.get(url, (None, None, None, False))
        meta_w, meta_h = meta_dim_map.get(url, (None, None))
        eff_w = w_str if w_str is not None else meta_w
        eff_h = h_str if h_str is not None else meta_h
        if not _is_acceptable_hero_image(url, eff_w, eff_h, style_str):
            continue
        w_val = b.get("_width") if b.get("_width") is not None else _extract_dim_pair(eff_w, eff_h, style_str)[0]
        h_val = b.get("_height") if b.get("_height") is not None else _extract_dim_pair(eff_w, eff_h, style_str)[1]
        is_large = 1 if ((w_val is not None and w_val >= 250) or (h_val is not None and h_val >= 160)) else 0
        is_known_small = 1 if (w_val is not None and w_val < 120 and (h_val is None or h_val < 120)) else 0
        is_figure = 1 if (b.get("_fromFigure") or in_fig) else 0
        has_caption = 1 if b.get("caption") else 0
        score_key = (is_large, -is_known_small, is_figure, has_caption, -idx)
        candidates.append((score_key, url, b.get("caption", "")))

    if candidates:
        candidates.sort(key=lambda item: item[0], reverse=True)
        _, best_url, best_alt = candidates[0]
        return {"url": best_url, "alt": best_alt}

    return None


def _strip_duplicate_hero_image_from_soup(
    blocks: list[dict[str, Any]],
    node_refs: list[Tag],
    ast_soup: BeautifulSoup | None,
    hero_url: str,
    base_url: str,
) -> tuple[list[dict[str, Any]], list[Tag]]:
    target = _resolve_candidate_url(hero_url, base_url)
    if not target:
        return blocks, node_refs

    if ast_soup is not None:
        for img in list(ast_soup.find_all("img")):
            src = img.get("src")
            if not isinstance(src, str) or _resolve_candidate_url(src, base_url) != target:
                continue
            parent_p = img.find_parent("p")
            figure = img.find_parent("figure")
            img.decompose()
            if isinstance(figure, Tag) and figure.parent is not None:
                if not figure.find("img") and not _normalize_ws(figure.get_text()):
                    figure_parent_p = figure.find_parent("p")
                    figure.decompose()
                    if (
                        isinstance(figure_parent_p, Tag)
                        and figure_parent_p.name == "p"
                        and figure_parent_p.parent is not None
                        and not _normalize_ws(figure_parent_p.get_text(" "))
                        and not figure_parent_p.find(["img", "br"])
                    ):
                        figure_parent_p.decompose()
            if (
                isinstance(parent_p, Tag)
                and parent_p.parent is not None
                and not _normalize_ws(parent_p.get_text(" "))
                and not parent_p.find(["img", "br"])
            ):
                parent_p.decompose()

    kept_blocks: list[dict[str, Any]] = []
    kept_refs: list[Tag] = []
    for idx, block in enumerate(blocks):
        if block.get("type") == "image" and _resolve_candidate_url(block.get("url", ""), base_url) == target:
            continue
        kept_blocks.append(block)
        if idx < len(node_refs):
            kept_refs.append(node_refs[idx])
    return kept_blocks, kept_refs


def _host_of(value: str) -> str:
    try:
        return (urlparse(value).hostname or "").lower().removeprefix("www.")
    except ValueError:
        return ""


def _extract_outbound_domains_from_soup(soup: BeautifulSoup, article_url: str) -> list[str]:
    own_host = _host_of(article_url)
    domains: list[str] = []
    seen: set[str] = set()
    for a in _content_root(soup).find_all("a", href=True):
        host = _host_of(a["href"])
        if not host or host == own_host:
            continue
        if host in SOCIAL_GIANT_DOMAINS or any(host.endswith("." + d) for d in ("wikipedia.org", "amazon.com")):
            continue
        if host not in seen:
            seen.add(host)
            domains.append(host)
    return domains


def _extract_outbound_domains(reader_html: str, article_url: str) -> list[str]:
    if not reader_html:
        return []
    return _extract_outbound_domains_from_soup(_parse_html(reader_html), article_url)


def _basic_body_fallback(raw_html: str) -> str:
    soup = BeautifulSoup(raw_html or "", "html.parser")
    for tag in soup.find_all(["nav", "header", "footer", "aside"]):
        # Only strip obvious chrome outside <article>/<main>
        if not tag.find_parent(["article", "main"]):
            tag.decompose()
    container = soup.find("article") or soup.find("main") or soup.body or soup
    return container.decode_contents() if isinstance(container, Tag) else str(container)


def _raw_code_languages(raw_soup: BeautifulSoup) -> list[tuple[str, str]]:
    raw_langs: list[tuple[str, str]] = []
    for pre in raw_soup.find_all("pre"):
        lang = _extract_language(pre)
        if lang:
            raw_langs.append((_normalize_ws(pre.get_text()), lang))
    return raw_langs


def _restore_code_languages_in_soup(
    extracted_soup: BeautifulSoup, raw_langs: list[tuple[str, str]]
) -> None:
    if not raw_langs:
        return
    for pre in extracted_soup.find_all("pre"):
        if _extract_language(pre):
            continue
        norm = _normalize_ws(pre.get_text())
        for raw_text, lang in raw_langs:
            if norm and norm == raw_text:
                pre["class"] = [f"language-{lang}"]
                break


def _restore_table_captions_in_soup(
    extracted_soup: BeautifulSoup, raw_soup: BeautifulSoup
) -> None:
    """Restore captions when Trafilatura turns <caption> into a synthetic header row."""
    captions: set[str] = set()
    for raw_table in raw_soup.find_all("table"):
        cap = raw_table.find("caption")
        if cap is not None:
            text = _normalize_ws(cap.get_text(" "))
            if text:
                captions.add(text)
    if not captions:
        return
    for table in extracted_soup.find_all("table"):
        if table.find("caption") is not None:
            continue
        first_row = table.find("tr")
        if first_row is None:
            continue
        cells = first_row.find_all(["th", "td"], recursive=False)
        if not cells:
            continue
        first_text = _normalize_ws(cells[0].get_text(" "))
        if first_text not in captions:
            continue
        if any(_normalize_ws(cell.get_text(" ")) for cell in cells[1:]):
            continue
        caption = extracted_soup.new_tag("caption")
        caption.string = first_text
        first_row.extract()
        table.insert(0, caption)


def _restore_code_languages(extracted_html: str, raw_soup: BeautifulSoup) -> str:
    """Preserve language-* classes lost by Trafilatura on matching <pre> blocks."""
    raw_langs = _raw_code_languages(raw_soup)
    if not raw_langs:
        return extracted_html
    soup = _parse_html(extracted_html)
    _restore_code_languages_in_soup(soup, raw_langs)
    return _serialize_fragment(soup)


def _build_slides(blocks: list[dict[str, Any]], carousel_mode: str, estimated_minutes: int) -> list[dict[str, Any]]:
    if not blocks:
        return [{"index": 1, "kind": "outtro", "blocks": []}]

    if carousel_mode == "highlight-trailer":
        anchor_idx = next((i for i, b in enumerate(blocks) if b.get("isResumeAnchor")), len(blocks))
        prefix = blocks[:anchor_idx]
        hero_indices = _hero_preview_indices(blocks)
        eligible = [
            i
            for i, block in enumerate(prefix)
            if _is_highlight_substantive(block)
        ]
        candidates = [i for i in eligible if i not in hero_indices]
        if not candidates:
            candidates = eligible
        picked_idx: list[int] = []
        used: set[int] = set()
        # Pick up to 3 high-scoring substantive beats in original order
        ranked = sorted(
            candidates,
            key=lambda i: (float(prefix[i].get("highlightScore") or 0.0), i),
            reverse=True,
        )
        for idx in ranked:
            if len(picked_idx) >= 3:
                break
            picked_idx.append(idx)
        picked_idx.sort()
        slides: list[dict[str, Any]] = []
        for idx in picked_idx:
            slide_blocks: list[dict[str, Any]] = []
            prev_idx = idx - 1
            if 0 <= prev_idx < len(prefix) and prev_idx not in used and prev_idx not in hero_indices:
                prev = prefix[prev_idx]
                heading_text = str(prev.get("text") or "").strip()
                if (
                    prev.get("type") == "heading"
                    and heading_text
                    and not _is_meta_opener(heading_text)
                    and not GENERIC_HEADING_RE.match(heading_text)
                    and not HIGHLIGHT_CTA_RE.search(heading_text)
                    and _word_count(heading_text) <= 12
                ):
                    slide_blocks.append(prev)
                    used.add(prev_idx)
            if idx not in used:
                slide_blocks.append(prefix[idx])
                used.add(idx)
            slides.append({
                "index": len(slides) + 1,
                "kind": "content",
                "eyebrow": f"Highlight {len(slides) + 1} of {len(picked_idx)}",
                "blocks": slide_blocks,
            })
        slides.append({
            "index": len(slides) + 1,
            "kind": "reader-handoff",
            "resumeAnchorId": "resume-anchor",
            "remainingMinutes": max(1, estimated_minutes - 1),
            "blocks": [],
        })
        return slides

    # Complete mode: group into ~120-word slides
    slides: list[dict[str, Any]] = []
    cur_blocks: list[dict[str, Any]] = []
    cur_words = 0
    for b in blocks:
        if cur_blocks and (cur_words + b["wordCount"] > 130 or len(cur_blocks) >= 3):
            slides.append({"index": len(slides) + 1, "kind": "content", "blocks": cur_blocks})
            cur_blocks = []
            cur_words = 0
        cur_blocks.append(b)
        cur_words += b["wordCount"]
    if cur_blocks:
        slides.append({"index": len(slides) + 1, "kind": "content", "blocks": cur_blocks})
    for i, s in enumerate(slides):
        s["eyebrow"] = f"Page {i + 1} of {len(slides)}"
    slides.append({"index": len(slides) + 1, "kind": "outtro", "blocks": []})
    return slides


def _detect_language_info(soup: BeautifulSoup) -> tuple[str, str]:
    lang = ""
    direction = ""
    candidates = [soup.find("html"), soup.find("article"), soup.find("main"), soup.body]
    for candidate in candidates:
        if not isinstance(candidate, Tag):
            continue
        if not lang:
            raw_lang = candidate.get("lang") or candidate.get("xml:lang")
            if isinstance(raw_lang, str):
                cleaned = raw_lang.strip()
                if LANG_ATTR_RE.match(cleaned):
                    lang = cleaned.lower()[:35]
        if not direction:
            raw_dir = candidate.get("dir")
            if isinstance(raw_dir, str) and raw_dir.strip().lower() in ("ltr", "rtl", "auto"):
                direction = raw_dir.strip().lower()
        if lang and direction:
            break
    if not lang:
        meta = soup.find("meta", attrs={"http-equiv": "content-language"})
        if meta and isinstance(meta.get("content"), str):
            cleaned = meta["content"].split(",", 1)[0].strip()
            if LANG_ATTR_RE.match(cleaned):
                lang = cleaned.lower()[:35]
    return lang, direction


def _apply_root_lang_dir_in_soup(soup: BeautifulSoup, lang: str, direction: str) -> None:
    if not (lang or direction):
        return
    top = next(
        (child for child in _content_root(soup).contents if isinstance(child, Tag)),
        None,
    )
    if top is None:
        return
    if lang and not top.get("lang"):
        top["lang"] = lang
    if direction and not top.get("dir"):
        top["dir"] = direction


def _apply_root_lang_dir(reader_html: str, lang: str, direction: str) -> str:
    if not reader_html or not (lang or direction):
        return reader_html
    soup = _parse_html(reader_html)
    _apply_root_lang_dir_in_soup(soup, lang, direction)
    return _serialize_fragment(soup).strip()


def extract_article_from_html(
    raw_html: str,
    url: str,
    fallback_title: str = "",
    fallback_html: str = "",
    fallback_hero_image: str | None = None,
) -> dict[str, Any]:
    """Extract, sanitize, parse AST, and classify an article from raw HTML."""
    raw_html = _scrub_text(raw_html)
    url = _scrub_text(url)
    fallback_title = _scrub_text(fallback_title)
    fallback_html = _scrub_text(fallback_html)
    fallback_hero_image = _scrub_text(fallback_hero_image) if fallback_hero_image else fallback_hero_image
    raw_soup = _parse_html(raw_html or "")
    detected_lang, detected_dir = _detect_language_info(raw_soup)
    _promote_and_resolve_images(raw_soup, url)

    title = (fallback_title or "").strip()
    if not title:
        og_title = raw_soup.find("meta", attrs={"property": "og:title"})
        if og_title and isinstance(og_title.get("content"), str) and og_title["content"].strip():
            title = og_title["content"].strip()
        elif raw_soup.title and raw_soup.title.string:
            title = _normalize_ws(raw_soup.title.string)

    extracted = None
    if raw_html and raw_html.strip():
        try:
            extracted = trafilatura.extract(
                raw_html,
                output_format="html",
                include_links=True,
                include_images=True,
                include_formatting=True,
                include_comments=False,
                url=url or None,
            )
        except Exception:
            extracted = None

    extracted_soup = _parse_html(extracted) if extracted else None
    extracted_words = (
        _word_count(extracted_soup.get_text(" ")) if extracted_soup is not None else 0
    )

    content_soup: BeautifulSoup | None = None
    if not extracted or extracted_words < 25:
        fallback_soup = _parse_html(fallback_html) if fallback_html else None
        fallback_words = (
            _word_count(fallback_soup.get_text(" ")) if fallback_soup is not None else 0
        )
        if fallback_html and fallback_words >= extracted_words:
            content_soup = fallback_soup
        else:
            body_fb = _basic_body_fallback(raw_html)
            body_soup = _parse_html(body_fb)
            body_words = _word_count(body_soup.get_text(" "))
            if body_words > extracted_words:
                content_soup = body_soup
            else:
                content_soup = extracted_soup if extracted_soup is not None else fallback_soup
    else:
        content_soup = extracted_soup
        _restore_code_languages_in_soup(content_soup, _raw_code_languages(raw_soup))

    reader_soup = content_soup
    if reader_soup is not None:
        _restore_table_captions_in_soup(reader_soup, raw_soup)
        _resolve_relative_urls_in_soup(reader_soup, url)
        _sanitize_soup(reader_soup)
        # Reparsing a serialized soup merges adjacent text nodes; smooth() keeps
        # the in-place pipeline equivalent without another parse.
        _smooth_soup(reader_soup)
        _strip_boilerplate_in_soup(reader_soup)
        _smooth_soup(reader_soup)
        blocks, word_count, node_refs, ast_soup = _blocks_and_nodes_from_soup(reader_soup)
    else:
        blocks, word_count, node_refs, ast_soup = [], 0, [], None

    carousel_mode = "highlight-trailer" if word_count >= 1400 else "complete"

    hook_excerpt = _extract_hook_excerpt(blocks, title=title)
    code_preview = _extract_code_preview(blocks)
    hero_image = _extract_hero_image(raw_soup, blocks, url, fallback_hero_image=fallback_hero_image)
    hero_archetype = classify_hero(blocks, title, bool(hero_image), code_preview)
    if hero_image:
        blocks, node_refs = _strip_duplicate_hero_image_from_soup(
            blocks, node_refs, ast_soup, hero_image["url"], url
        )
        word_count = sum(b.get("wordCount", 0) for b in blocks)

    if carousel_mode == "highlight-trailer" and ast_soup is not None and ast_soup.find(attrs={"data-resume-anchor": "true"}) is None:
        anchor_idx = next((i for i, b in enumerate(blocks) if b.get("isResumeAnchor")), None)
        if anchor_idx is not None and anchor_idx < len(node_refs):
            target_node = node_refs[anchor_idx]
            if target_node.parent is not None:
                marker = ast_soup.new_tag("span")
                marker["data-resume-anchor"] = "true"
                target_node.insert_before(marker)

    if reader_soup is not None:
        _apply_root_lang_dir_in_soup(reader_soup, detected_lang, detected_dir)
        reader_html = _serialize_fragment(reader_soup).strip()
        outbound_domains = _extract_outbound_domains_from_soup(reader_soup, url)
    else:
        reader_html = ""
        outbound_domains = []
    estimated_read_minutes = max(1, round(word_count / 210))

    # Strip internal ranking hints before returning clean Block AST
    clean_blocks = [
        {k: v for k, v in b.items() if not k.startswith("_")}
        for b in blocks
    ]

    if word_count < 80:
        quality_score = round(max(0.15, 0.15 + (word_count / 80.0) * 0.25), 2)
    else:
        bonus = 0.06 if any(b["type"] == "heading" for b in clean_blocks) else 0.0
        bonus += 0.05 if hero_image or code_preview else 0.0
        quality_score = round(min(0.96, 0.78 + min(0.08, word_count / 12000.0) + bonus), 2)

    slides = _build_slides(clean_blocks, carousel_mode, estimated_read_minutes)

    return {
        "title": title or "Untitled Post",
        "canonicalUrl": url,
        "language": detected_lang or "en",
        "wordCount": word_count,
        "estimatedReadMinutes": estimated_read_minutes,
        "heroArchetype": hero_archetype,
        "heroImage": hero_image,
        "hookExcerpt": hook_excerpt,
        "codePreviewSnippet": code_preview,
        "carouselMode": carousel_mode,
        "blocks": clean_blocks,
        "slides": slides,
        "totalCarouselSlides": len(slides) + 1,
        "readerHtml": reader_html,
        "outboundDomains": outbound_domains,
        "qualityScore": quality_score,
    }
