"""Seed catalog validation CLI and helpers."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
from typing import Any
from urllib.parse import urlparse

from . import config

HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{3,8}$")


def _valid_http_url(raw: Any) -> bool:
    if not isinstance(raw, str):
        return False
    trimmed = raw.strip()
    if not trimmed or any(ord(ch) < 32 for ch in trimmed):
        return False
    try:
        parsed = urlparse(trimmed)
    except ValueError:
        return False
    return parsed.scheme.lower() in ("http", "https") and bool(parsed.netloc)


def validate_catalog(seed_path: str | Path | None = None) -> dict[str, Any]:
    path = Path(seed_path) if seed_path is not None else config.SEED_PATH
    errors: list[str] = []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return {"ok": False, "errors": [f"Could not read catalog JSON: {exc}"], "feedCount": 0, "topicCount": 0}
    if not isinstance(data, dict):
        return {"ok": False, "errors": ["Catalog root must be an object"], "feedCount": 0, "topicCount": 0}

    topics = data.get("topics")
    blogs = data.get("blogs")
    if not isinstance(topics, list):
        errors.append("topics must be a list")
        topics = []
    if not isinstance(blogs, list):
        errors.append("blogs must be a list")
        blogs = []

    topic_ids: set[str] = set()
    for idx, topic in enumerate(topics):
        if not isinstance(topic, dict):
            errors.append(f"topics[{idx}] must be an object")
            continue
        tid = topic.get("id")
        if not isinstance(tid, str) or not tid.strip():
            errors.append(f"topics[{idx}] missing id")
            continue
        if tid in topic_ids:
            errors.append(f"duplicate topic id: {tid}")
        topic_ids.add(tid)
        if not isinstance(topic.get("label"), str) or not topic["label"].strip():
            errors.append(f"topic {tid} missing label")

    if not topic_ids:
        errors.append("catalog must define at least one topic")

    feed_ids: set[str] = set()
    feed_urls: set[str] = set()
    blog_ids: set[str] = set()
    for idx, blog in enumerate(blogs):
        if not isinstance(blog, dict):
            errors.append(f"blogs[{idx}] must be an object")
            continue
        bid = blog.get("id")
        if not isinstance(bid, str) or not bid.strip():
            errors.append(f"blogs[{idx}] missing id")
            continue
        if bid in feed_ids:
            errors.append(f"duplicate blog id: {bid}")
        feed_ids.add(bid)
        blog_ids.add(bid)
        title = blog.get("title")
        if not isinstance(title, str) or not title.strip():
            errors.append(f"blog {bid} missing title")
        feed_url = blog.get("feedUrl")
        if not _valid_http_url(feed_url):
            errors.append(f"blog {bid} has invalid feedUrl")
        else:
            normalized = feed_url.strip().lower()
            if normalized in feed_urls:
                errors.append(f"duplicate feedUrl: {feed_url}")
            feed_urls.add(normalized)
        site_url = blog.get("siteUrl")
        if site_url is not None and not _valid_http_url(site_url):
            errors.append(f"blog {bid} has invalid siteUrl")
        if not isinstance(blog.get("domain"), str) or not blog["domain"].strip():
            errors.append(f"blog {bid} missing domain")
        blog_topics = blog.get("topics")
        if not isinstance(blog_topics, list) or not blog_topics:
            errors.append(f"blog {bid} must list at least one topic")
        else:
            for topic in blog_topics:
                if topic not in topic_ids:
                    errors.append(f"blog {bid} references unknown topic: {topic}")
        for color_key in ("accentLight", "accentDark"):
            if color_key in blog and not (
                isinstance(blog[color_key], str) and HEX_COLOR_RE.match(blog[color_key].strip())
            ):
                errors.append(f"blog {bid} has invalid {color_key}")
        blogroll = blog.get("blogrollIds", [])
        if not isinstance(blogroll, list):
            errors.append(f"blog {bid} blogrollIds must be a list")
        else:
            for target in blogroll:
                if not isinstance(target, str) or not target:
                    errors.append(f"blog {bid} has invalid blogroll target")
                elif target == bid:
                    errors.append(f"blog {bid} blogroll references itself")
                elif target not in blog_ids and target not in {
                    b.get("id") for b in blogs if isinstance(b, dict)
                }:
                    errors.append(f"blog {bid} references unknown blogroll target: {target}")

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "feedCount": len(blogs),
        "topicCount": len(topic_ids),
        "path": str(path),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate Riffle seed catalog")
    parser.add_argument("--check", action="store_true", help="Validate catalog and exit non-zero on errors")
    parser.add_argument("--path", default=None, help="Catalog JSON path override")
    args = parser.parse_args(argv)
    report = validate_catalog(args.path)
    print(json.dumps(report, indent=2))
    if args.check and not report["ok"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
