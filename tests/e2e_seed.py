"""Seed a fresh isolated database for tests/e2e_smoke.mjs (no network access)."""

from __future__ import annotations

import os
import sys
from pathlib import Path

os.environ.setdefault("RIFFLE_DATA_DIR", "/tmp/riffle-e2e")
os.environ.setdefault("RIFFLE_DISABLE_STARTUP_SYNC", "1")

from backend import config  # noqa: E402  (env must be set before config import)
from backend.db import Database  # noqa: E402

SEED_TITLES = [
    "A Quiet Walk Through the Small Web",
    "Reading the River After Rain",
    "Notes on Slow City Streets",
    "The Practice of Keeping a Notebook",
    "Mending the Everyday",
]

TEXT_BLOCKS = [
    {"type": "paragraph", "text": "The web can still feel like a quiet room with a window open to the street. Small sites reward attention, and attention makes the reading slower and more generous."},
    {"type": "heading", "text": "A slower interface"},
    {"type": "paragraph", "text": "A page that asks nothing of you except a few minutes is a rare kind of hospitality. No counters, no streaks, no small red badges asking to be cleared."},
    {"type": "blockquote", "text": "Good reading tools get out of the way and leave the words in charge."},
    {"type": "paragraph", "text": "So we keep the margins wide, the type warm, and the next link close at hand. The result is less like a feed and more like a walk through a neighborhood you are beginning to know."},
]

READER_HTML = """
<h2>A slower interface</h2>
<p>The web can still feel like a quiet room with a window open to the street. Small sites reward attention, and attention makes the reading slower and more generous.</p>
<p>A page that asks nothing of you except a few minutes is a rare kind of hospitality. No counters, no streaks, no small red badges asking to be cleared.</p>
<blockquote>Good reading tools get out of the way and leave the words in charge.</blockquote>
<p>So we keep the margins wide, the type warm, and the next link close at hand. The result is less like a feed and more like a walk through a neighborhood you are beginning to know.</p>
"""

ARTICLES = [
    ("low-tech-magazine", "e2e-post-1", 0, ["indie-tech", "urbanism"], "2026-12-19T10:00:00Z"),
    ("low-tech-magazine", "e2e-post-2", 1, ["urbanism", "indie-tech"], "2026-12-18T10:00:00Z"),
    ("strong-towns", "e2e-post-3", 2, ["urbanism"], "2026-12-17T10:00:00Z"),
    ("craig-mod", "e2e-post-4", 3, ["personal-essays"], "2026-12-16T10:00:00Z"),
    ("simon-willison", "e2e-post-5", 4, ["indie-tech"], "2026-12-15T10:00:00Z"),
]


def _isolated_data_dir() -> Path:
    data_dir = Path(os.environ["RIFFLE_DATA_DIR"]).expanduser().resolve()
    repo_data = (Path(__file__).resolve().parent.parent / "data").resolve()
    if data_dir == repo_data:
        raise SystemExit("Refusing to seed the repository data directory; set RIFFLE_DATA_DIR to a temp path.")
    return data_dir


def main() -> int:
    data_dir = _isolated_data_dir()
    if data_dir.exists():
        for name in ("riffle.db", "riffle.db-wal", "riffle.db-shm", "riffle.db.v1.bak"):
            path = data_dir / name
            if path.exists():
                path.unlink()
    else:
        data_dir.mkdir(parents=True, exist_ok=True)
    if config.DB_PATH.resolve() != (data_dir / "riffle.db").resolve():
        raise SystemExit(f"Database path mismatch: {config.DB_PATH} != {data_dir / 'riffle.db'}")

    database = Database(config.DB_PATH)
    database.init_and_seed()
    feed_ids = {feed["id"] for feed in database.get_feeds()}
    for feed_id, article_id, title_idx, topics, published_at in ARTICLES:
        if feed_id not in feed_ids:
            raise SystemExit(f"Seed feed missing: {feed_id}")
        database.upsert_article(
            {
                "id": article_id,
                "feedId": feed_id,
                "externalId": article_id,
                "canonicalUrl": f"https://e2e.example/{article_id}",
                "title": SEED_TITLES[title_idx],
                "author": "E2E Author",
                "publishedAt": published_at,
                "wordCount": 420,
                "estimatedReadMinutes": 4,
                "isEvergreen": True,
                "topics": topics,
                "heroArchetype": "typographic-poster",
                "carouselMode": "complete",
                "qualityScore": 0.9,
                "hookExcerpt": "A seeded article for the offline Playwright smoke path.",
                "blocks": TEXT_BLOCKS,
                "readerHtml": READER_HTML,
            }
        )
    print(f"Seeded {len(ARTICLES)} articles into {config.DB_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
