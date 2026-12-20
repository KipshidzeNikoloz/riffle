"""Static curated pack loader (seed_packs.json)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from . import config


def _clean_string_list(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for item in raw:
        if isinstance(item, str):
            value = item.strip()
            if value and value not in out:
                out.append(value)
    return out


def load_packs(path: str | Path | None = None) -> list[dict[str, Any]]:
    """Read and validate curated packs; missing or malformed files yield an empty list."""
    target = Path(path) if path is not None else config.SEED_PACKS_PATH
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return []
    if not isinstance(raw, dict) or not isinstance(raw.get("packs"), list):
        return []
    packs: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for entry in raw["packs"]:
        if not isinstance(entry, dict):
            continue
        pack_id = entry.get("id")
        title = entry.get("title")
        if not isinstance(pack_id, str) or not pack_id.strip():
            continue
        if not isinstance(title, str) or not title.strip():
            continue
        pack_id = pack_id.strip()
        if pack_id in seen_ids:
            continue
        description = entry.get("description")
        if not isinstance(description, str):
            description = ""
        seen_ids.add(pack_id)
        packs.append(
            {
                "id": pack_id,
                "title": title.strip(),
                "description": description.strip(),
                "topics": _clean_string_list(entry.get("topics")),
                "feedIds": _clean_string_list(entry.get("feedIds")),
            }
        )
    return packs
