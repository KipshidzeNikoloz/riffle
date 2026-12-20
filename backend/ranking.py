"""Taste profile management, deck composition, and safe OPML import/export."""

from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone
from email.utils import format_datetime
import math
import re
from typing import Any
from urllib.parse import urlparse

from lxml import etree

from . import config

SIGNAL_DELTAS: dict[str, tuple[float, float]] = {
    "quick-skip": (-0.03, -0.06),
    "hero-linger": (0.02, 0.02),
    "carousel-progress": (0.08, 0.15),
    "carousel-complete": (0.14, 0.25),
    "reader-deep-scroll": (0.18, 0.35),
    "like": (0.16, 0.35),
    "unlike": (-0.16, -0.35),
    "save": (0.20, 0.40),
    "unsave": (-0.12, -0.20),
    "follow-blog": (0.22, 0.80),
    "unfollow-blog": (-0.22, -0.80),
    "less-like-this": (-0.18, -0.60),
    "undo-less": (0.18, 0.60),
    "open-original": (0.10, 0.20),
}

_CTRL_XML_RE = re.compile(r"[\x00-\x08\x0B\x0C\x0E-\x1F]")
_OPML_ENTITY_RE = re.compile(r"<!\s*(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
_SEEN_SIGNALS = frozenset({
    "seen",
    "carousel-complete",
    "reader-open",
    "open-original",
    "less-like-this",
})
_SEEN_CAP = 1000
_FOR_YOU_MIN_WORDS = 80
_FOR_YOU_FEED_CAP = 2
_FOLLOWING_FEED_CAP = 2
_FOLLOWING_FEED_COOLDOWN = 3


def _safe_float(val: Any, default: float = 0.0) -> float:
    try:
        num = float(val)
    except (TypeError, ValueError):
        return default
    return num if math.isfinite(num) else default


def _clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, _safe_float(val, lo)))


def _url_hostname(raw: Any) -> str:
    if not isinstance(raw, str) or not raw.strip():
        return ""
    try:
        return (urlparse(raw).hostname or "").lower().removeprefix("www.")
    except ValueError:
        return ""


READER_FONT_FAMILIES: dict[str, str] = {
    "serif": "serif",
    "newsreader": "serif",
    "book": "book",
    "charter": "book",
    "georgia": "book",
    "sans": "sans",
    "inter": "sans",
    "inter-tight": "sans",
    "system": "sans",
    "mono": "mono",
    "plex": "mono",
    "hyperlegible": "hyperlegible",
    "atkinson": "hyperlegible",
}
READER_FONT_SIZES = ("xs", "sm", "md", "lg", "xl", "2xl", "3xl")
READER_LINE_HEIGHTS = ("1.52", "1.72", "1.92")
READER_COLUMN_WIDTHS = ("58ch", "66ch", "76ch")
READER_PAPER_TINTS = ("paper", "sepia", "espresso")


def clean_reader_prefs_patch(raw: Any) -> dict[str, Any]:
    """Return only valid readerPrefs fields from an untrusted patch/stored dict."""
    if not isinstance(raw, dict):
        return {}
    prefs: dict[str, Any] = {}
    family = raw.get("fontFamily")
    if isinstance(family, str):
        mapped = READER_FONT_FAMILIES.get(family.strip().lower())
        if mapped:
            prefs["fontFamily"] = mapped
    size = raw.get("fontSize")
    if isinstance(size, str) and size.strip() in READER_FONT_SIZES:
        prefs["fontSize"] = size.strip()
    for key in ("showCardMeta", "reduceMotion"):
        if isinstance(raw.get(key), bool):
            prefs[key] = raw[key]
    line_height = raw.get("lineHeight")
    if line_height is not None and not isinstance(line_height, bool):
        text = str(line_height).strip().lower()
        if text in READER_LINE_HEIGHTS:
            prefs["lineHeight"] = text
    column_width = raw.get("columnWidth")
    if column_width is not None and not isinstance(column_width, bool):
        text = str(column_width).strip().lower()
        if text in ("58", "58ch"):
            prefs["columnWidth"] = "58ch"
        elif text in ("66", "66ch"):
            prefs["columnWidth"] = "66ch"
        elif text in ("76", "76ch"):
            prefs["columnWidth"] = "76ch"
    paper_tint = raw.get("paperTint")
    if isinstance(paper_tint, str) and paper_tint.strip().lower() in READER_PAPER_TINTS:
        prefs["paperTint"] = paper_tint.strip().lower()
    return prefs


def default_reader_prefs() -> dict[str, Any]:
    return {
        "fontFamily": "serif",
        "fontSize": "md",
        "lineHeight": "1.72",
        "columnWidth": "66ch",
        "paperTint": "paper",
        "showCardMeta": True,
        "reduceMotion": False,
    }


def normalize_reader_prefs(raw: Any) -> dict[str, Any]:
    return {**default_reader_prefs(), **clean_reader_prefs_patch(raw)}


def default_taste() -> dict[str, Any]:
    """Return a fresh UserTasteProfile dictionary (schemaVersion 3)."""
    return {
        "schemaVersion": 3,
        "onboardingComplete": False,
        "theme": "light",
        "readerPrefs": default_reader_prefs(),
        "selectedTopics": ["indie-tech", "urbanism", "personal-essays"],
        "topicWeights": {},
        "blogWeights": {},
        "mutedFeedIds": [],
        "followedFeedIds": [],
        "likedIds": [],
        "savedIds": [],
        "seenArticleIds": [],
        "importedFeeds": [],
        "dials": {
            "explorationRatio": 0.25,
            "lengthPreference": "balanced",
        },
    }


def _merge_taste(taste: dict[str, Any] | None) -> dict[str, Any]:
    base = default_taste()
    if not isinstance(taste, dict):
        return base
    merged = deepcopy(taste)
    for key, val in base.items():
        if key not in merged or merged[key] is None:
            merged[key] = deepcopy(val)
    for key in (
        "selectedTopics", "mutedFeedIds", "followedFeedIds", "likedIds",
        "savedIds", "seenArticleIds", "importedFeeds", "mutedTopics",
        "importedFeedIds",
    ):
        if not isinstance(merged.get(key), list):
            merged[key] = deepcopy(base.get(key, []))
    for key in ("topicWeights", "blogWeights"):
        raw_weights = merged.get(key)
        cleaned: dict[str, float] = {}
        if isinstance(raw_weights, dict):
            for weight_key, weight_val in raw_weights.items():
                if isinstance(weight_key, str) and weight_key:
                    cleaned[weight_key] = _safe_float(weight_val, 0.0)
        merged[key] = cleaned
    if not isinstance(merged.get("dials"), dict):
        merged["dials"] = deepcopy(base["dials"])
    else:
        merged["dials"].setdefault("explorationRatio", 0.25)
        merged["dials"].setdefault("lengthPreference", "balanced")
        merged["dials"]["explorationRatio"] = _clamp(
            _safe_float(merged["dials"].get("explorationRatio"), 0.25), 0.1, 0.5
        )
    merged["readerPrefs"] = normalize_reader_prefs(merged.get("readerPrefs"))
    return merged


def _toggle_list_item(items: list[str], item_id: str | None, add: bool) -> list[str]:
    if not item_id:
        return list(items)
    if add:
        return items if item_id in items else [*items, item_id]
    return [x for x in items if x != item_id]


def apply_event(
    taste: dict[str, Any],
    signal: str,
    article: dict[str, Any] | None,
    blog: dict[str, Any] | None,
) -> dict[str, Any]:
    """Update taste weights and explicit lists for a single interaction signal."""
    state = _merge_taste(taste)
    feed_id = (blog or {}).get("id") or (article or {}).get("feedId")
    article_id = (article or {}).get("id")
    topics = (article or {}).get("topics") or (blog or {}).get("topics") or []

    if signal in ("mute-blog", "mute"):
        state["mutedFeedIds"] = _toggle_list_item(state["mutedFeedIds"], feed_id, True)
        state["followedFeedIds"] = _toggle_list_item(state["followedFeedIds"], feed_id, False)
        return state

    if signal in ("unmute-blog", "unmute"):
        state["mutedFeedIds"] = _toggle_list_item(state["mutedFeedIds"], feed_id, False)
        return state

    if signal in _SEEN_SIGNALS and isinstance(article_id, str) and article_id:
        seen_list = state.get("seenArticleIds")
        if not isinstance(seen_list, list):
            seen_list = []
        seen_list = [
            entry for entry in seen_list
            if not (
                entry == article_id
                or (isinstance(entry, dict) and entry.get("id") == article_id)
            )
        ]
        seen_list.append(article_id)
        state["seenArticleIds"] = seen_list[-_SEEN_CAP:]

    if signal == "undo-less" and isinstance(article_id, str) and article_id:
        seen_list = state.get("seenArticleIds")
        if isinstance(seen_list, list):
            state["seenArticleIds"] = [
                entry for entry in seen_list
                if not (
                    entry == article_id
                    or (isinstance(entry, dict) and entry.get("id") == article_id)
                )
            ]

    if signal == "follow-blog":
        state["followedFeedIds"] = _toggle_list_item(state["followedFeedIds"], feed_id, True)
    elif signal == "unfollow-blog":
        state["followedFeedIds"] = _toggle_list_item(state["followedFeedIds"], feed_id, False)
    elif signal == "like":
        state["likedIds"] = _toggle_list_item(state["likedIds"], article_id, True)
    elif signal == "unlike":
        state["likedIds"] = _toggle_list_item(state["likedIds"], article_id, False)
    elif signal == "save":
        state["savedIds"] = _toggle_list_item(state["savedIds"], article_id, True)
    elif signal == "unsave":
        state["savedIds"] = _toggle_list_item(state["savedIds"], article_id, False)

    deltas = SIGNAL_DELTAS.get(signal)
    if not deltas:
        return state

    topic_delta, blog_delta = deltas

    next_topic_weights = dict(state["topicWeights"])
    for topic in topics:
        if isinstance(topic, str) and topic:
            prev = _safe_float(next_topic_weights.get(topic, 0.0), 0.0)
            next_topic_weights[topic] = round(_clamp(prev + topic_delta, -1.0, 2.0), 4)
    state["topicWeights"] = next_topic_weights

    if feed_id:
        next_blog_weights = dict(state["blogWeights"])
        prev_blog = _safe_float(next_blog_weights.get(feed_id, 0.0), 0.0)
        next_blog_weights[feed_id] = round(_clamp(prev_blog + blog_delta, -1.0, 3.0), 4)
        state["blogWeights"] = next_blog_weights

    return state


def _parse_iso_ts(raw: Any) -> float | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _compute_topic_affinity(article: dict[str, Any], state: dict[str, Any]) -> float:
    selected = set(state.get("selectedTopics") or [])
    topics = article.get("topics") or []
    if not topics:
        return 0.4
    weights = state.get("topicWeights") or {}
    total = 0.0
    for topic in topics:
        base = 0.65 if topic in selected else 0.20
        raw_w = _safe_float(weights.get(topic, 0.0), 0.0)
        total += _clamp(base + raw_w * 0.2, 0.0, 1.0)
    return total / len(topics)


def _compute_length_fit(article: dict[str, Any], length_pref: str) -> float:
    mins = _safe_float(article.get("estimatedReadMinutes"), 3.0)
    if length_pref == "quick":
        return 1.0 if mins <= 4 else max(0.15, 1.0 - (mins - 4.0) * 0.16)
    if length_pref == "deep":
        return 1.0 if mins >= 6 else max(0.20, mins / 6.0)
    return 0.9 if 2 <= mins <= 9 else 0.65


def _compute_time_score(article: dict[str, Any], now_ts: float) -> float:
    ts = _parse_iso_ts(article.get("publishedAt"))
    is_evergreen = bool(article.get("isEvergreen"))
    if ts is None:
        return 0.65 if is_evergreen else 0.45
    age_days = max(0.0, (now_ts - ts) / 86400.0)
    decay = 1.0 / (1.0 + age_days / 10.0)
    return max(0.55, decay) if is_evergreen else decay


def _extract_seen_ids(state: dict[str, Any]) -> set[str]:
    seen: set[str] = set()
    for entry in state.get("seenArticleIds") or []:
        if isinstance(entry, str) and entry:
            seen.add(entry)
        elif isinstance(entry, dict) and isinstance(entry.get("id"), str):
            seen.add(entry["id"])
    return seen


def _build_blogroll_sources(
    state: dict[str, Any],
    article_map: dict[str, dict[str, Any]],
    blog_map: dict[str, dict[str, Any]],
) -> set[str]:
    seed_blog_ids = set(state.get("followedFeedIds") or [])
    for art_id in [*(state.get("savedIds") or []), *(state.get("likedIds") or [])]:
        art = article_map.get(art_id)
        if art and art.get("feedId"):
            seed_blog_ids.add(art["feedId"])

    sources: set[str] = set()
    for b_id in seed_blog_ids:
        blog = blog_map.get(b_id)
        if not blog:
            continue
        for peer_id in blog.get("blogrollIds") or []:
            if peer_id not in seed_blog_ids and peer_id in blog_map:
                sources.add(peer_id)
    return sources


def _pick_reason_label(
    article: dict[str, Any],
    blog: dict[str, Any],
    state: dict[str, Any],
    is_wildcard: bool,
    blogroll_sources: set[str],
) -> str:
    followed = set(state.get("followedFeedIds") or [])
    selected_topics = state.get("selectedTopics") or []
    if blog["id"] in followed:
        return f"Because you follow {blog['title']}"
    if blog["id"] in blogroll_sources:
        return "Linked by a blog you like"
    if is_wildcard:
        return "Wildcard discovery · Indie Web"
    matching_topic = next((t for t in (article.get("topics") or []) if t in selected_topics), None)
    if article.get("isEvergreen") and not matching_topic:
        return f"Evergreen gem · {blog['title']}"
    if matching_topic:
        pretty = matching_topic.replace("-", " ").title()
        return f"Evergreen pick · {pretty}" if article.get("isEvergreen") else f"From your {pretty} pack"
    return "Independent web pick"


def _compose_for_you(
    state: dict[str, Any],
    articles: list[dict[str, Any]],
    blog_map: dict[str, dict[str, Any]],
    limit: int,
    now_ts: float,
) -> dict[str, Any]:
    article_map = {a["id"]: a for a in articles if a.get("id")}
    muted = set(state.get("mutedFeedIds") or [])
    seen = _extract_seen_ids(state)
    followed = set(state.get("followedFeedIds") or [])
    selected_topics = set(state.get("selectedTopics") or [])
    blog_weights = state.get("blogWeights") or {}

    blogroll_sources = _build_blogroll_sources(state, article_map, blog_map)

    eligible_base = [
        a for a in articles
        if a.get("feedId") not in muted
        and a.get("feedId") in blog_map
        and int(a.get("wordCount") or 0) >= _FOR_YOU_MIN_WORDS
    ]
    unseen = [a for a in eligible_base if a.get("id") not in seen]
    # Graceful fallback: once every eligible card is seen, recycle the pool instead of returning an empty deck.
    eligible = unseen if unseen else eligible_base

    dials = state.get("dials") or {}
    length_pref = dials.get("lengthPreference", "balanced")
    length_weight = 0.07 if length_pref == "balanced" else 0.16

    scored: list[dict[str, Any]] = []
    for article in eligible:
        feed_id = article["feedId"]
        blog = blog_map[feed_id]
        topic_affinity = _compute_topic_affinity(article, state)
        raw_blog_w = _safe_float(blog_weights.get(feed_id, 0.0), 0.0)
        blog_affinity = _clamp(
            0.45 + raw_blog_w * 0.25 + (0.35 if feed_id in followed else 0.0),
            0.0,
            1.0,
        )
        content_quality = _safe_float(
            article.get("qualityScore") if article.get("qualityScore") is not None else 0.85,
            0.85,
        )
        time_score = _compute_time_score(article, now_ts)
        length_fit = _compute_length_fit(article, length_pref)
        is_blogroll_hit = feed_id in blogroll_sources
        # Missing topic metadata (common for imported/owned feeds) is neutral, not an off-topic wildcard.
        article_topics = [t for t in (article.get("topics") or []) if isinstance(t, str) and t]
        is_wildcard = (
            bool(selected_topics)
            and bool(article_topics)
            and not any(t in selected_topics for t in article_topics)
        )
        prolific_penalty = (
            0.08 if _safe_float(blog.get("postsPerWeekAvg"), 1.0) > 4.0 else 0.0
        )

        score = (
            0.32 * topic_affinity
            + 0.26 * blog_affinity
            + 0.16 * content_quality
            + 0.12 * time_score
            + length_weight * length_fit
            + (0.14 if is_blogroll_hit else 0.0)
            - prolific_penalty
        )
        scored.append({
            "article": article,
            "blog": blog,
            "score": score,
            "isWildcard": is_wildcard,
            "isBlogrollHit": is_blogroll_hit,
        })

    core_pool = sorted([x for x in scored if not x["isWildcard"]], key=lambda x: x["score"], reverse=True)
    wild_pool = sorted(
        [x for x in scored if x["isWildcard"]],
        key=lambda x: (1 if x["isBlogrollHit"] else 0, x["score"]),
        reverse=True,
    )

    exploration_ratio = _clamp(
        _safe_float(dials.get("explorationRatio", 0.25), 0.25), 0.1, 0.5
    )
    wild_credit = 0.0
    items: list[dict[str, Any]] = []
    used_ids: set[str] = set()
    feed_counts: dict[str, int] = {}
    recent_feeds: list[str] = []
    recent_archetypes: list[str | None] = []

    def feed_capped(feed_id: str) -> bool:
        return feed_counts.get(feed_id, 0) >= _FOR_YOU_FEED_CAP

    def take_next(pool: list[dict[str, Any]]) -> dict[str, Any] | None:
        # 1. Enforce per-feed cap, 3-card feed cooldown, and max-2 consecutive identical heroArchetype
        for idx, item in enumerate(pool):
            art = item["article"]
            arch = art.get("heroArchetype")
            if art["id"] in used_ids or feed_capped(art["feedId"]):
                continue
            if art["feedId"] in recent_feeds:
                continue
            if len(recent_archetypes) >= 2 and arch and recent_archetypes[-1] == arch and recent_archetypes[-2] == arch:
                continue
            return pool.pop(idx)

        # 2. Fallback: avoid immediate back-to-back same feed
        last_feed = recent_feeds[-1] if recent_feeds else None
        for idx, item in enumerate(pool):
            art = item["article"]
            if art["id"] not in used_ids and not feed_capped(art["feedId"]) and art["feedId"] != last_feed:
                return pool.pop(idx)

        # 3. Last resort
        for idx, item in enumerate(pool):
            art = item["article"]
            if art["id"] not in used_ids and not feed_capped(art["feedId"]):
                return pool.pop(idx)
        return None

    while (core_pool or wild_pool) and len(items) < limit:
        wild_credit += exploration_ratio
        slot_is_wild = wild_credit >= 1.0 and bool(wild_pool)
        if slot_is_wild:
            wild_credit -= 1.0

        pick = (take_next(wild_pool) or take_next(core_pool)) if slot_is_wild else (take_next(core_pool) or take_next(wild_pool))
        if not pick:
            break

        art = pick["article"]
        used_ids.add(art["id"])
        feed_counts[art["feedId"]] = feed_counts.get(art["feedId"], 0) + 1
        recent_feeds.append(art["feedId"])
        if len(recent_feeds) > 3:
            recent_feeds.pop(0)
        recent_archetypes.append(art.get("heroArchetype"))
        if len(recent_archetypes) > 2:
            recent_archetypes.pop(0)

        items.append({
            **art,
            "blog": pick["blog"],
            "score": round(pick["score"], 4),
            "reasonLabel": _pick_reason_label(art, pick["blog"], state, pick["isWildcard"], blogroll_sources),
        })

    return {
        "mode": "for-you",
        "items": items,
    }


def _compose_following(
    state: dict[str, Any],
    articles: list[dict[str, Any]],
    blogs: list[dict[str, Any]],
    blog_map: dict[str, dict[str, Any]],
    limit: int,
    now_ts: float,
) -> dict[str, Any]:
    followed = set(state.get("followedFeedIds") or [])
    muted = set(state.get("mutedFeedIds") or [])
    selected_topics = set(state.get("selectedTopics") or [])

    if not followed:
        article_feed_ids = {a.get("feedId") for a in articles if a.get("feedId")}
        candidates = [b for b in blogs if b.get("id") not in muted]
        candidates.sort(
            key=lambda b: (
                b.get("id") in article_feed_ids,
                sum(1 for t in (b.get("topics") or []) if t in selected_topics),
                _safe_float(
                    b.get("qualityScore") if b.get("qualityScore") is not None else 0.85,
                    0.85,
                ),
            ),
            reverse=True,
        )
        return {
            "mode": "following",
            "items": [],
            "starterBlogs": candidates[:6],
        }

    eligible = [
        a for a in articles
        if a.get("feedId") in followed and a.get("feedId") not in muted and a.get("feedId") in blog_map
    ]

    def sort_key(art: dict[str, Any]) -> tuple[float, float]:
        ts = _parse_iso_ts(art.get("publishedAt")) or 0.0
        time_score = _compute_time_score(art, now_ts)
        quality = _safe_float(
            art.get("qualityScore") if art.get("qualityScore") is not None else 0.85,
            0.85,
        )
        return (0.65 * time_score + 0.35 * quality, ts)

    eligible.sort(key=sort_key, reverse=True)

    # Balance multiple followed blogs like For You; a single follow is allowed up to limit.
    if len({art["feedId"] for art in eligible}) <= 1:
        selected = eligible[:limit]
    else:
        selected = []
        used_ids: set[str] = set()
        feed_counts: dict[str, int] = {}
        recent_feeds: list[str] = []
        remaining = list(eligible)
        while remaining and len(selected) < limit:
            pick = None
            for check_cooldown in (True, False):
                for idx, art in enumerate(remaining):
                    feed_id = art["feedId"]
                    if art["id"] in used_ids or feed_counts.get(feed_id, 0) >= _FOLLOWING_FEED_CAP:
                        continue
                    if check_cooldown and feed_id in recent_feeds:
                        continue
                    pick = remaining.pop(idx)
                    break
                if pick is not None:
                    break
            if pick is None:
                break
            feed_id = pick["feedId"]
            selected.append(pick)
            used_ids.add(pick["id"])
            feed_counts[feed_id] = feed_counts.get(feed_id, 0) + 1
            recent_feeds.append(feed_id)
            if len(recent_feeds) > _FOLLOWING_FEED_COOLDOWN:
                recent_feeds.pop(0)

    items = [
        {
            **art,
            "blog": blog_map[art["feedId"]],
            "reasonLabel": f"Because you follow {blog_map[art['feedId']]['title']}",
        }
        for art in selected
    ]
    return {
        "mode": "following",
        "items": items,
        "starterBlogs": [],
    }


def _compose_blog(
    articles: list[dict[str, Any]],
    blogs: list[dict[str, Any]],
    blog_map: dict[str, dict[str, Any]],
    blog_id: str | None,
    limit: int,
    now_ts: float,
) -> dict[str, Any]:
    blog = blog_map.get(blog_id) if blog_id else None
    if not blog:
        return {
            "mode": "blog",
            "blog": None,
            "items": [],
            "relatedBlogs": [],
        }

    blog_articles = [a for a in articles if a.get("feedId") == blog_id]

    items = [
        {
            **art,
            "blog": blog,
            "reasonLabel": f"Evergreen · {blog['title']}" if art.get("isEvergreen") else f"From {blog['title']}",
        }
        for art in blog_articles[:limit]
    ]

    # Resolve Blogroll peers (forward/reverse blogrollIds and outbound links)
    related: list[dict[str, Any]] = []
    seen_peer_ids: set[str] = {blog["id"]}

    def add_peer(peer_id: str) -> None:
        if peer_id not in seen_peer_ids and peer_id in blog_map:
            seen_peer_ids.add(peer_id)
            related.append(blog_map[peer_id])

    for peer_id in blog.get("blogrollIds") or []:
        add_peer(peer_id)

    for other in blogs:
        if blog["id"] in (other.get("blogrollIds") or []):
            add_peer(other["id"])

    if len(related) < 5:
        outbound = set()
        for art in blog_articles:
            for url in art.get("outboundBlogUrls") or []:
                raw = str(url).strip()
                host = _url_hostname(raw) if "://" in raw else raw.lower().removeprefix("www.")
                if host:
                    outbound.add(host)
        if outbound:
            for other in blogs:
                other_dom = (other.get("domain") or "").lower().removeprefix("www.")
                if not other_dom and other.get("siteUrl"):
                    other_dom = _url_hostname(other["siteUrl"])
                if other_dom in outbound:
                    add_peer(other["id"])

    return {
        "mode": "blog",
        "blog": blog,
        "items": items,
        "relatedBlogs": related[:5],
    }


def compose_deck(
    mode: str,
    taste: dict[str, Any],
    articles: list[dict[str, Any]],
    blogs: list[dict[str, Any]],
    blog_id: str | None = None,
    limit: int = 24,
) -> dict[str, Any]:
    """Compose a ranked deck for 'for-you', 'following', or 'blog' mode."""
    state = _merge_taste(taste)
    blog_map = {b["id"]: b for b in blogs if b.get("id")}
    now_ts = datetime.now(timezone.utc).timestamp()
    safe_limit = max(1, int(limit))

    if mode == "following":
        return _compose_following(state, articles, blogs, blog_map, safe_limit, now_ts)
    if mode == "blog":
        return _compose_blog(articles, blogs, blog_map, blog_id, safe_limit, now_ts)
    return _compose_for_you(state, articles, blog_map, safe_limit, now_ts)


def _opml_dedupe_key(url: str) -> str:
    try:
        parsed = urlparse(url)
    except ValueError:
        return url
    path = (parsed.path or "/").rstrip("/") or "/"
    query = f"?{parsed.query}" if parsed.query else ""
    return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}{path}{query}"


def parse_opml(xml_str: str) -> list[dict[str, str]]:
    """Safely parse OPML XML without entity expansion or network access."""
    if not isinstance(xml_str, str) or not xml_str.strip():
        return []

    if _OPML_ENTITY_RE.search(xml_str):
        raise ValueError("OPML DOCTYPE and ENTITY declarations are not allowed")

    parser = etree.XMLParser(resolve_entities=False, no_network=True, recover=False)
    try:
        root = etree.fromstring(xml_str.encode("utf-8"), parser=parser)
    except etree.XMLSyntaxError as exc:
        raise ValueError("Invalid OPML XML file") from exc

    seen: set[str] = set()
    items: list[dict[str, str]] = []

    for el in root.iter():
        if not isinstance(el.tag, str):
            continue
        local = etree.QName(el.tag).localname.lower()
        if local != "outline":
            continue

        raw_url = ""
        title = ""
        html_url = ""
        for attr_name, attr_val in el.attrib.items():
            low = attr_name.lower()
            if low == "xmlurl" and not raw_url:
                raw_url = attr_val
            elif low in ("title", "text") and not title:
                title = attr_val
            elif low == "htmlurl" and not html_url:
                html_url = attr_val

        valid_url = config.clean_public_http_url(raw_url)
        dedupe_key = _opml_dedupe_key(valid_url) if valid_url else ""
        if not valid_url or dedupe_key in seen:
            continue
        seen.add(dedupe_key)

        entry: dict[str, str] = {
            "title": (title or "Imported Feed").strip(),
            "feedUrl": valid_url,
        }
        valid_html = config.clean_public_http_url(html_url)
        if valid_html:
            entry["siteUrl"] = valid_html
        items.append(entry)
        if len(items) > 500:
            raise ValueError("OPML contains more than 500 outlines")

    return items


def _escape_xml_attr(val: Any) -> str:
    text = _CTRL_XML_RE.sub("", "" if val is None else str(val))
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&apos;")
    )


def export_opml(
    blogs: list[dict[str, Any]],
    imported_feeds: list[dict[str, Any]],
    muted_ids: list[str] | set[str],
) -> str:
    """Export non-muted blogs and imported feeds as an OPML 2.0 XML document."""
    muted = set(muted_ids or [])
    seen_urls: set[str] = set()
    outline_lines: list[str] = []

    for blog in blogs or []:
        feed_url = config.clean_public_http_url(blog.get("feedUrl"))
        if blog.get("id") in muted:
            # Mark muted curated URLs as seen so importedFeeds cannot re-add them.
            if feed_url:
                seen_urls.add(feed_url)
            continue
        if not feed_url or feed_url in seen_urls:
            continue
        seen_urls.add(feed_url)
        title = _escape_xml_attr(blog.get("title") or "Untitled Blog")
        site_url = config.clean_public_http_url(blog.get("siteUrl"))
        html_part = f' htmlUrl="{_escape_xml_attr(site_url)}"' if site_url else ""
        outline_lines.append(
            f'    <outline text="{title}" title="{title}" type="rss" xmlUrl="{_escape_xml_attr(feed_url)}"{html_part} />'
        )

    for feed in imported_feeds or []:
        feed_url = config.clean_public_http_url(feed.get("feedUrl"))
        if not feed_url or feed_url in seen_urls:
            continue
        seen_urls.add(feed_url)
        title = _escape_xml_attr(feed.get("title") or "Imported Feed")
        site_url = config.clean_public_http_url(feed.get("siteUrl"))
        html_part = f' htmlUrl="{_escape_xml_attr(site_url)}"' if site_url else ""
        outline_lines.append(
            f'    <outline text="{title}" title="{title}" type="rss" xmlUrl="{_escape_xml_attr(feed_url)}"{html_part} />'
        )

    date_created = format_datetime(datetime.now(timezone.utc), usegmt=True)
    body_content = "\n".join(outline_lines)
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<opml version="2.0">\n'
        "  <head>\n"
        "    <title>Riffle Subscriptions Mixtape</title>\n"
        f"    <dateCreated>{_escape_xml_attr(date_created)}</dateCreated>\n"
        "  </head>\n"
        "  <body>\n"
        f"{body_content}\n"
        "  </body>\n"
        "</opml>"
    )
