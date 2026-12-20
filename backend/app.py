from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timezone
import hashlib
import json
import logging
import math
import os
import hmac
import re
import sqlite3
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote, urljoin, urlparse

import httpx
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.middleware.gzip import GZipMiddleware
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from backend import (
    auth as auth_mod,
    backfill as backfill_mod,
    config,
    db as db_mod,
    discovery as discovery_mod,
    images as image_mod,
    packs as packs_mod,
    ranking,
    rss as rss_mod,
    worker,
)

WEB_DIR = Path(__file__).resolve().parent.parent / "web"
logger = logging.getLogger(__name__)

_SYNC_BATCH_LIMIT_ENV = "RIFFLE_SYNC_BATCH_LIMIT"
_DEFAULT_SYNC_BATCH_LIMIT = 200
_SYNC_BATCH_LIMIT_MAX = 500
_SETUP_TOKEN_ENV = "RIFFLE_SETUP_TOKEN"
_DUMMY_PASSWORD_HASH = auth_mod.hash_password("riffle-dummy-password-for-timing")

CSP_HEADER = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data:; "
    "connect-src 'self'; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'self'; "
    "frame-ancestors 'none'"
)

PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=()"
HSTS_HEADER = "max-age=31536000; includeSubDomains"


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next) -> Response:
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "no-referrer")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Permissions-Policy", PERMISSIONS_POLICY)
        if request.url.path.startswith("/api/") and not response.headers.get("cache-control"):
            response.headers["Cache-Control"] = "no-store"
        ctype = response.headers.get("content-type", "")
        if "text/html" in ctype:
            response.headers.setdefault("Content-Security-Policy", CSP_HEADER)
        if _request_is_https(request):
            response.headers.setdefault("Strict-Transport-Security", HSTS_HEADER)
        return response


class StaticCacheMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next) -> Response:
        response = await call_next(request)
        if request.method != "GET" or response.status_code != 200:
            return response
        path = request.url.path
        if path in ("/", "/index.html", "/sw.js", "/manifest.webmanifest") or path.startswith(
            ("/src/", "/styles/")
        ):
            response.headers.setdefault("Cache-Control", "no-cache")
        elif path.startswith(("/fonts/", "/icons/")):
            response.headers.setdefault("Cache-Control", "public, max-age=86400")
        return response


class AppGZipMiddleware(GZipMiddleware):
    async def __call__(self, scope, receive, send) -> None:
        path = scope.get("path", "") if scope.get("type") == "http" else ""
        if path.startswith(("/api/image", "/fonts/", "/icons/")):
            await self.app(scope, receive, send)
            return
        await super().__call__(scope, receive, send)


_ALLOWED_ORIGINS_ENV = "RIFFLE_ALLOWED_ORIGINS"  # Comma-separated extra origins allowed for mutating /api/* requests.
_TRUST_PROXY_HEADERS_ENV = "RIFFLE_TRUST_PROXY_HEADERS"  # Set to 1 only when a trusted proxy overwrites X-Forwarded-Host/Proto.
_MUTATING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_MAX_JSON_BODY_BYTES = 2 * 1024 * 1024
_MAX_OPML_IMPORT_BODY_BYTES = 4 * 1024 * 1024


def _normalize_origin(raw: str) -> str | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        parsed = urlparse(raw.strip())
    except ValueError:
        return None
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        return None
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        return None
    if parsed.username or parsed.password:
        return None
    return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"


def _last_header_value(raw: str | None) -> str:
    if not raw:
        return ""
    return raw.split(",")[-1].strip()


def _origin_is_allowed(scope: dict[str, Any], headers: dict[str, str], origin: str) -> bool:
    origin_norm = _normalize_origin(origin)
    if not origin_norm:
        return False
    env_origins = {
        norm
        for part in os.environ.get(_ALLOWED_ORIGINS_ENV, "").split(",")
        if (norm := _normalize_origin(part))
    }
    if origin_norm in env_origins:
        return True

    trust_proxy = os.environ.get(_TRUST_PROXY_HEADERS_ENV, "").strip().lower() in ("1", "true", "yes", "on")
    forwarded_proto = _last_header_value(headers.get("x-forwarded-proto")).lower() if trust_proxy else ""
    scheme = forwarded_proto if forwarded_proto in ("http", "https") else str(scope.get("scheme") or "http").lower()
    # Never trust client-supplied forwarded host headers for CSRF origin matching:
    # use the request Host only (or explicit RIFFLE_ALLOWED_ORIGINS above).
    host_candidates: list[str] = []
    host_header = headers.get("host", "").strip()
    if host_header:
        host_candidates.append(host_header)
    server = scope.get("server")
    if not host_candidates and server and len(server) >= 2:
        host_candidates.append(f"{server[0]}:{server[1]}")
    for host in host_candidates:
        if origin_norm == f"{scheme}://{host}".lower():
            return True
    return False


async def _send_json_error(send, status: int, message: str) -> None:
    body = json.dumps({"error": message}).encode("utf-8")
    await send({
        "type": "http.response.start",
        "status": status,
        "headers": [
            (b"content-type", b"application/json"),
            (b"content-length", str(len(body)).encode("ascii")),
        ],
    })
    await send({"type": "http.response.body", "body": body})


class ApiGuardMiddleware:
    """Reject non-JSON, cross-origin, or oversized mutating /api/* requests before handlers run."""

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        path = str(scope.get("path") or "")
        method = str(scope.get("method") or "GET").upper()
        if not path.startswith("/api/") or method not in _MUTATING_METHODS:
            await self.app(scope, receive, send)
            return

        headers: dict[str, str] = {}
        for raw_key, raw_val in scope.get("headers") or []:
            key = raw_key.decode("latin-1").lower()
            val = raw_val.decode("latin-1")
            headers[key] = f"{headers[key]}, {val}" if key in headers else val

        content_type = headers.get("content-type", "")
        media_type = content_type.split(";", 1)[0].strip().lower()
        if media_type != "application/json":
            await _send_json_error(send, 415, "Content-Type must be application/json")
            return

        if "sec-fetch-site" in headers:
            sec_fetch_site = headers["sec-fetch-site"].strip().lower()
            if sec_fetch_site != "same-origin":
                await _send_json_error(send, 403, "Cross-site request blocked")
                return
        origin = headers.get("origin")
        if origin is None or not origin.strip():
            await _send_json_error(send, 403, "Origin header required")
            return
        if not _origin_is_allowed(scope, headers, origin):
            await _send_json_error(send, 403, "Origin not allowed")
            return

        max_bytes = _MAX_OPML_IMPORT_BODY_BYTES if path == "/api/opml/import" else _MAX_JSON_BODY_BYTES
        content_length = headers.get("content-length")
        if content_length is not None:
            try:
                declared_length = int(content_length.strip())
            except ValueError:
                declared_length = None
            if declared_length is not None and declared_length > max_bytes:
                await _send_json_error(send, 413, "Request body too large")
                return

        body = bytearray()
        more_body = True
        while more_body:
            message = await receive()
            if message.get("type") == "http.disconnect":
                return
            if message.get("type") != "http.request":
                continue
            body.extend(message.get("body") or b"")
            if len(body) > max_bytes:
                await _send_json_error(send, 413, "Request body too large")
                return
            more_body = bool(message.get("more_body", False))

        body_bytes = bytes(body)
        body_sent = False

        async def replay_receive():
            nonlocal body_sent
            if not body_sent:
                body_sent = True
                return {"type": "http.request", "body": body_bytes, "more_body": False}
            return {"type": "http.request", "body": b"", "more_body": False}

        await self.app(scope, replay_receive, send)


_PUBLIC_API_PATHS = frozenset({
    "/api/auth/status",
    "/api/auth/setup",
    "/api/auth/login",
    "/api/auth/logout",
    "/api/health",
    "/api/ready",
})


class AuthMiddleware(BaseHTTPMiddleware):
    """Require an authenticated session cookie for all private /api/* endpoints."""

    async def dispatch(self, request: Request, call_next) -> Response:
        path = request.url.path
        if not path.startswith("/api/") or path in _PUBLIC_API_PATHS or request.method == "OPTIONS":
            return await call_next(request)
        database = getattr(request.app.state, "db", None)
        token = request.cookies.get(auth_mod.SESSION_COOKIE)
        user = None
        if database is not None and token:
            user = database.get_session_user(auth_mod.hash_session_token(token))
        if not user:
            return JSONResponse({"error": "Authentication required"}, status_code=401)
        request.state.user = user
        return await call_next(request)


def _request_is_https(request: Request) -> bool:
    trust_proxy = os.environ.get(_TRUST_PROXY_HEADERS_ENV, "").strip().lower() in ("1", "true", "yes", "on")
    if trust_proxy:
        forwarded = _last_header_value(request.headers.get("x-forwarded-proto")).lower()
        if forwarded in ("http", "https"):
            return forwarded == "https"
    return request.url.scheme == "https"


def _set_session_cookie(response: JSONResponse, token: str, request: Request) -> None:
    response.set_cookie(
        auth_mod.SESSION_COOKIE,
        token,
        max_age=auth_mod.SESSION_TTL_SECONDS,
        httponly=True,
        samesite="lax",
        secure=_request_is_https(request),
        path="/",
    )


def _clear_session_cookie(response: JSONResponse, request: Request | None = None) -> None:
    response.delete_cookie(
        auth_mod.SESSION_COOKIE,
        path="/",
        httponly=True,
        samesite="lax",
        secure=_request_is_https(request) if request is not None else False,
    )


def _request_user_from_cookie(request: Request) -> dict[str, Any] | None:
    database = getattr(request.app.state, "db", None)
    token = request.cookies.get(auth_mod.SESSION_COOKIE)
    if database is None or not token:
        return None
    return database.get_session_user(auth_mod.hash_session_token(token))


def _issue_session(database: db_mod.Database, user_id: int, request: Request, response: JSONResponse) -> None:
    token = auth_mod.new_session_token()
    database.create_session(
        user_id,
        auth_mod.hash_session_token(token),
        auth_mod.session_expiry_iso(),
    )
    _set_session_cookie(response, token, request)


def _client_ip(request: Request) -> str:
    trust_proxy = os.environ.get(_TRUST_PROXY_HEADERS_ENV, "").strip().lower() in ("1", "true", "yes", "on")
    if trust_proxy:
        forwarded = _last_header_value(request.headers.get("x-forwarded-for"))
        if forwarded:
            return forwarded
    return request.client.host if request.client else "unknown"


def _auth_rate_keys(request: Request, username: str) -> tuple[str, str]:
    client_ip = _client_ip(request)[:64]
    normalized = username[:64]
    # Scope username throttling to the client IP so a distributed attacker cannot
    # globally lock a legitimate account.
    return (
        f"{client_ip}:{normalized}",
        f"ip:{client_ip}",
    )


_LOGIN_CREDENTIAL_MAX_ATTEMPTS = 5
_LOGIN_IP_MAX_ATTEMPTS = 20
_SETUP_MAX_ATTEMPTS = 5


def _setup_rate_key(request: Request) -> str:
    return f"setup-ip:{_client_ip(request)[:64]}"


def _auth_rate_limited(database: db_mod.Database, keys: tuple[str, ...]) -> bool:
    return any(database.auth_lock_until(key) for key in keys)


async def _json_object(request: Request) -> dict[str, Any] | None:
    try:
        payload = await request.json()
    except Exception:
        return None
    return payload if isinstance(payload, dict) else None


_RASTER_DATA_URI_RE = re.compile(
    r"^data:image/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$",
    re.IGNORECASE,
)


def _proxied_media_url(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if not trimmed:
        return None
    if trimmed.startswith("data:"):
        if len(trimmed) > 512 * 1024 or not _RASTER_DATA_URI_RE.fullmatch(trimmed):
            return None
        return trimmed
    if trimmed.startswith("/") and not trimmed.startswith("//") and not trimmed.startswith("/\\"):
        return trimmed
    try:
        parsed = urlparse(trimmed)
    except ValueError:
        return None
    if parsed.scheme.lower() in ("http", "https") and parsed.netloc:
        return f"/api/image?url={quote(trimmed, safe='')}"
    return None


def _media_proxied_block(block: Any) -> Any:
    if not isinstance(block, dict):
        return block
    if block.get("type") == "image" and block.get("url"):
        proxied = block.get("proxiedUrl") or _proxied_media_url(block.get("url"))
        if proxied:
            return {**block, "proxiedUrl": proxied}
    return block


def _with_proxied_media(article: Any) -> Any:
    if not isinstance(article, dict):
        return article
    out = dict(article)
    hero = out.get("heroImage")
    if isinstance(hero, dict) and hero.get("url"):
        proxied = hero.get("proxiedUrl") or _proxied_media_url(hero.get("url"))
        if proxied:
            out["heroImage"] = {**hero, "proxiedUrl": proxied}
    if isinstance(out.get("blocks"), list):
        out["blocks"] = [_media_proxied_block(block) for block in out["blocks"]]
    if isinstance(out.get("slides"), list):
        slides = []
        for slide in out["slides"]:
            if isinstance(slide, dict) and isinstance(slide.get("blocks"), list):
                slides.append(
                    {
                        **slide,
                        "blocks": [_media_proxied_block(block) for block in slide["blocks"]],
                    }
                )
            else:
                slides.append(slide)
        out["slides"] = slides
    return out


def _without_reader_html(article: Any) -> Any:
    if not isinstance(article, dict):
        return article
    cleaned = dict(article)
    cleaned.pop("readerHtml", None)
    # Complete-mode slides duplicate the Block AST; only highlight trailers need slides.
    if cleaned.get("carouselMode") != "highlight-trailer":
        cleaned.pop("slides", None)
    return cleaned


def _decorate_deck_items(result: Any) -> Any:
    if isinstance(result, dict) and isinstance(result.get("items"), list):
        return {
            **result,
            "items": [_without_reader_html(_with_proxied_media(item)) for item in result["items"]],
        }
    return result


def _feed_visible_to_user(feed: dict[str, Any] | None, user_id: int) -> bool:
    if not feed or feed.get("status") == "removed":
        return False
    owner = feed.get("ownerUserId")
    return owner is None or int(owner) == int(user_id)


def _utc_today() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _safe_blog_summary(feed: dict[str, Any]) -> dict[str, Any]:
    feed_id = feed.get("id") or ""
    summary = {
        "id": feed_id,
        "title": feed.get("title") or feed.get("domain") or "",
        "domain": feed.get("domain") or "",
        "bio": feed.get("bio") or "",
        "topics": list(feed.get("topics") or []),
        "accentLight": feed.get("accentLight") or "#A33E1E",
        "accentDark": feed.get("accentDark") or "#E2835F",
    }
    if feed.get("iconUrl"):
        summary["iconUrl"] = feed["iconUrl"]
    if feed_id and (
        feed.get("iconUrl") or config.clean_public_http_url(str(feed.get("siteUrl") or ""))
    ):
        summary["iconEndpoint"] = f"/api/feeds/{feed_id}/icon"
    return summary


def _latest_summary_with_media(summary: dict[str, Any] | None) -> dict[str, Any] | None:
    if not isinstance(summary, dict):
        return None
    return _with_proxied_media(summary)


def _parse_bool_param(raw: str | None, default: bool) -> bool:
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _topic_labels(request: Request) -> dict[str, str]:
    labels: dict[str, str] = {}
    for topic in getattr(request.app.state, "topics", None) or _load_seed_topics():
        if isinstance(topic, dict) and isinstance(topic.get("id"), str) and isinstance(topic.get("label"), str):
            labels[topic["id"]] = topic["label"]
    return labels


def _pretty_topic(topic: str, labels: dict[str, str]) -> str:
    return labels.get(topic) or topic.replace("-", " ").title()


def _scoped_sync_status(request: Request) -> dict[str, Any]:
    sync_mgr: worker.SyncManager = request.app.state.sync_manager
    status = sync_mgr.get_status()
    user = getattr(request.state, "user", None)
    if not isinstance(user, dict) or user.get("isAdmin"):
        return status
    try:
        database: db_mod.Database = request.app.state.db
        count = database.count_articles(user_id=int(user["id"]))
        degraded = database.count_degraded_feeds(user_id=int(user["id"]))
        status = {
            "status": status.get("status", "idle"),
            "completedCount": 0,
            "totalCount": 0,
            "articlesAdded": 0,
            "cachedArticleCount": count,
            "cachedDeckCount": count,
            "startedAt": None,
            "lastCompletedAt": status.get("lastCompletedAt"),
            "degradedFeedCount": degraded,
            "activeJob": None,
        }
    except Exception:
        if isinstance(user, dict) and not user.get("isAdmin"):
            status = {
                "status": status.get("status", "idle"),
                "completedCount": 0,
                "totalCount": 0,
                "articlesAdded": 0,
                "cachedArticleCount": 0,
                "cachedDeckCount": 0,
                "startedAt": None,
                "lastCompletedAt": None,
                "degradedFeedCount": 0,
                "activeJob": None,
            }
    return status


def _valid_topic_ids(request: Request) -> set[str]:
    all_topics = getattr(request.app.state, "topics", None) or []
    ids = {
        t["id"]
        for t in all_topics
        if isinstance(t, dict) and isinstance(t.get("id"), str) and t["id"]
    }
    if not ids:
        ids = {
            t["id"]
            for t in _load_seed_topics()
            if isinstance(t, dict) and isinstance(t.get("id"), str) and t["id"]
        }
    return ids


def _sanitize_topics(raw: Any, valid_ids: set[str]) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for item in raw:
        if isinstance(item, str) and item in valid_ids and item not in out:
            out.append(item)
    return out


async def _probe_feed_url(feed_url: str) -> tuple[bool, str, str]:
    try:
        async with httpx.AsyncClient(
            headers={"User-Agent": config.USER_AGENT},
            timeout=httpx.Timeout(10.0, connect=5.0),
            follow_redirects=False,
            transport=config.create_ssrf_safe_transport(),
        ) as client:
            result = await rss_mod.fetch_feed(client, {"feedUrl": feed_url})
    except Exception as exc:
        return False, f"Could not fetch feed: {exc}", ""
    if result.get("status") != "ok":
        return False, str(result.get("error") or "Feed could not be validated"), ""
    return True, "", str(result.get("icon_url") or "")


def _encode_archive_cursor(article: dict[str, Any]) -> str:
    raw = json.dumps(
        [article.get("publishedAt") or "", article.get("id") or ""],
        separators=(",", ":"),
    ).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode_archive_cursor(raw: str | None) -> tuple[str, str] | None:
    if raw is None or raw == "":
        return None
    try:
        padded = raw + "=" * (-len(raw) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
    except Exception as exc:
        raise ValueError("invalid cursor") from exc
    if (
        not isinstance(data, list)
        or len(data) != 2
        or not all(isinstance(part, str) for part in data)
    ):
        raise ValueError("invalid cursor")
    return data[0], data[1]


def _load_seed_topics() -> list[dict[str, Any]]:
    try:
        raw = json.loads(config.SEED_PATH.read_text(encoding="utf-8"))
        return raw.get("topics", [])
    except Exception:
        return []


def _merged_taste(database: db_mod.Database, user_id: int) -> dict[str, Any]:
    stored = database.get_taste(user_id) or {}
    base = ranking.default_taste()
    merged = {**base, **stored}
    merged["readerPrefs"] = ranking.normalize_reader_prefs(stored.get("readerPrefs"))
    merged["dials"] = {**base["dials"], **(stored.get("dials") or {})}
    merged["savedIds"] = database.get_saved_ids(user_id) or merged.get("savedIds", [])
    return merged


def _taste_in_conn(conn: sqlite3.Connection, user_id: int, stored: dict[str, Any]) -> dict[str, Any]:
    base = ranking.default_taste()
    merged = {**base, **stored}
    merged["readerPrefs"] = ranking.normalize_reader_prefs(stored.get("readerPrefs"))
    stored_dials = stored.get("dials") if isinstance(stored.get("dials"), dict) else {}
    merged["dials"] = {**base["dials"], **stored_dials}
    rows = conn.execute(
        "SELECT article_id FROM user_saved_items WHERE user_id = ? ORDER BY saved_at DESC",
        (int(user_id),),
    ).fetchall()
    merged["savedIds"] = [r["article_id"] for r in rows]
    return ranking._merge_taste(merged)


def _sync_batch_limit() -> int:
    raw = os.environ.get(_SYNC_BATCH_LIMIT_ENV, "")
    try:
        value = int(raw) if raw.strip() else _DEFAULT_SYNC_BATCH_LIMIT
    except ValueError:
        value = _DEFAULT_SYNC_BATCH_LIMIT
    return max(1, min(_SYNC_BATCH_LIMIT_MAX, value))


def _start_sync_task(app: Starlette):
    """Start a background sync pass, queueing one follow-up if a pass is running."""
    task = app.state.sync_task
    if task is not None and not task.done():
        app.state.sync_pending = True
        return task
    app.state.sync_pending = False
    sync_mgr: worker.SyncManager = app.state.sync_manager
    task = asyncio.create_task(sync_mgr.sync_once(limit=_sync_batch_limit()))
    app.state.sync_task = task

    def _done(finished) -> None:
        if finished.cancelled():
            return
        try:
            finished.result()
        except asyncio.CancelledError:
            return
        except Exception:
            logger.exception("Background feed sync failed")
        if getattr(app.state, "sync_pending", False):
            app.state.sync_pending = False
            _start_sync_task(app)

    task.add_done_callback(_done)
    return task


async def _periodic_sync_loop(app: Starlette, interval_seconds: int = 1800) -> None:
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            database = getattr(app.state, "db", None)
            if database is not None:
                database.cleanup_expired_sessions()
                database.cleanup_auth_attempts()
                await asyncio.to_thread(database.prune_old_articles)
        except Exception:
            logger.exception("Periodic cleanup failed")
        try:
            task = _start_sync_task(app)
            await task
        except asyncio.CancelledError:
            raise
        except Exception:
            # The done callback logs the failure; keep the scheduler alive.
            pass


@asynccontextmanager
async def lifespan(app: Starlette):
    database = db_mod.Database()
    database.init_and_seed()
    database.recover_interrupted_backfill_runs()
    database.cleanup_expired_sessions()
    database.cleanup_auth_attempts()
    try:
        await asyncio.to_thread(database.prune_old_articles)
    except Exception:
        logger.exception("Article retention cleanup failed")
    sync_mgr = worker.SyncManager(database)
    app.state.db = database
    app.state.sync_manager = sync_mgr
    app.state.topics = _load_seed_topics()
    app.state.sync_task = None
    app.state.sync_pending = False
    app.state.scheduler_task = None
    app.state.image_cache = image_mod.ImageCache()
    app.state.icon_cache = image_mod.ImageCache(max_items=256, max_bytes=8 * 1024 * 1024)
    app.state.icon_fail_cache = {}
    app.state.image_semaphore = asyncio.Semaphore(4)
    app.state.image_inflight = {}
    app.state.icon_inflight = {}
    app.state.rate_buckets = {}
    app.state.backfill_tasks = []

    if os.environ.get("RIFFLE_DISABLE_STARTUP_SYNC") != "1":
        has_zero_articles = database.count_articles() == 0
        has_due_feeds = len(database.get_feeds_due_for_sync(limit=1)) > 0
        if has_zero_articles or has_due_feeds:
            _start_sync_task(app)

    app.state.scheduler_task = asyncio.create_task(_periodic_sync_loop(app, interval_seconds=1800))

    try:
        yield
    finally:
        for task_attr in ("scheduler_task", "sync_task"):
            bg_task = getattr(app.state, task_attr, None)
            if bg_task is not None and not bg_task.done():
                bg_task.cancel()
                with suppress(asyncio.CancelledError):
                    await bg_task
        for bg_task in getattr(app.state, "backfill_tasks", []):
            if bg_task is not None and not bg_task.done():
                bg_task.cancel()
                with suppress(asyncio.CancelledError):
                    await bg_task


async def api_health(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    try:
        database.get_schema_version()
        return JSONResponse({"status": "ok"})
    except Exception:
        return JSONResponse({"status": "error"}, status_code=503)


async def api_ready(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    try:
        version = database.get_schema_version()
        database.count_articles()
        if version < db_mod.SCHEMA_VERSION:
            return JSONResponse({"status": "migrating"}, status_code=503)
        return JSONResponse({"status": "ready"})
    except Exception:
        return JSONResponse({"status": "error"}, status_code=503)


async def api_auth_status(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user = _request_user_from_cookie(request)
    return JSONResponse(
        {
            "needsSetup": database.count_users() == 0,
            "setupTokenRequired": bool(os.environ.get(_SETUP_TOKEN_ENV, "").strip()),
            "authenticated": bool(user),
            "user": user,
        }
    )


def _optional_display_name(raw: Any) -> str | None:
    if raw is None:
        return ""
    if not isinstance(raw, str):
        return None
    return raw.strip()[:80]


async def api_auth_setup(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    if database.count_users() > 0:
        return JSONResponse({"error": "Setup already completed"}, status_code=403)
    setup_rate_key = _setup_rate_key(request)
    if database.auth_lock_until(setup_rate_key):
        return JSONResponse({"error": "Too many setup attempts. Try again later."}, status_code=429)
    payload = await _json_object(request)
    if payload is None:
        database.record_auth_failure(setup_rate_key, max_attempts=_SETUP_MAX_ATTEMPTS)
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    setup_token = os.environ.get(_SETUP_TOKEN_ENV, "")
    if setup_token:
        supplied = payload.get("setupToken") or request.headers.get("x-setup-token") or ""
        if not isinstance(supplied, str) or not hmac.compare_digest(supplied, setup_token):
            database.record_auth_failure(setup_rate_key, max_attempts=_SETUP_MAX_ATTEMPTS)
            return JSONResponse({"error": "Invalid setup token"}, status_code=403)
    username = auth_mod.normalize_username(payload.get("username"))
    if username is None:
        database.record_auth_failure(setup_rate_key, max_attempts=_SETUP_MAX_ATTEMPTS)
        return JSONResponse(
            {"error": "Username must be 2-32 characters using letters, numbers, dot, dash, or underscore."},
            status_code=400,
        )
    password = payload.get("password")
    if not auth_mod.validate_password(password):
        database.record_auth_failure(setup_rate_key, max_attempts=_SETUP_MAX_ATTEMPTS)
        return JSONResponse(
            {"error": f"Password must be {auth_mod.MIN_PASSWORD_LENGTH}-{auth_mod.MAX_PASSWORD_LENGTH} characters."},
            status_code=400,
        )
    display_name = _optional_display_name(payload.get("displayName"))
    if display_name is None:
        database.record_auth_failure(setup_rate_key, max_attempts=_SETUP_MAX_ATTEMPTS)
        return JSONResponse({"error": "displayName must be a string"}, status_code=400)
    password_hash = await asyncio.to_thread(auth_mod.hash_password, password)
    user = database.create_first_admin(
        username,
        password_hash,
        display_name=display_name,
    )
    if user is None:
        return JSONResponse({"error": "Setup already completed"}, status_code=403)
    database.clear_auth_attempts(setup_rate_key)
    database.adopt_legacy_data(user["id"])
    response = JSONResponse({"user": user})
    _issue_session(database, user["id"], request, response)
    return response


async def api_auth_login(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    if database.count_users() == 0:
        return JSONResponse({"error": "Setup required"}, status_code=409)
    payload = await _json_object(request)
    if payload is None:
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    username = auth_mod.normalize_username(payload.get("username"))
    password = payload.get("password")
    if username is None or not isinstance(password, str) or not password:
        return JSONResponse({"error": "Invalid username or password"}, status_code=401)
    auth_keys = _auth_rate_keys(request, username)
    if _auth_rate_limited(database, auth_keys):
        return JSONResponse({"error": "Too many attempts. Try again later."}, status_code=429)
    user_row = database.get_user_by_username(username, include_hash=True)
    stored_hash = user_row.get("passwordHash") if user_row else _DUMMY_PASSWORD_HASH
    verified = await asyncio.to_thread(auth_mod.verify_password, password, stored_hash)
    if not user_row or not verified:
        database.record_auth_failure(auth_keys[0], max_attempts=_LOGIN_CREDENTIAL_MAX_ATTEMPTS)
        database.record_auth_failure(auth_keys[1], max_attempts=_LOGIN_IP_MAX_ATTEMPTS)
        return JSONResponse({"error": "Invalid username or password"}, status_code=401)
    database.clear_auth_attempts(auth_keys[0])
    # Clear credential failures (and legacy global username rows); keep per-IP spray counts.
    database.clear_auth_attempts(f"user:{username[:64]}")
    user = database.get_user(user_row["id"])
    response = JSONResponse({"user": user})
    _issue_session(database, user["id"], request, response)
    return response


async def api_auth_logout(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    token = request.cookies.get(auth_mod.SESSION_COOKIE)
    if token:
        database.delete_session(auth_mod.hash_session_token(token))
    response = JSONResponse({"ok": True})
    _clear_session_cookie(response, request)
    return response


async def api_auth_password(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user = request.state.user
    payload = await _json_object(request)
    if payload is None:
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    password_rate_key = f"password:{int(user['id'])}"
    if database.auth_lock_until(password_rate_key):
        return JSONResponse({"error": "Too many password attempts. Try again later."}, status_code=429)
    current_password = payload.get("currentPassword")
    new_password = payload.get("newPassword")
    row = database.get_user_by_username(user["username"], include_hash=True)
    verified = (
        await asyncio.to_thread(auth_mod.verify_password, current_password, row.get("passwordHash"))
        if row
        else False
    )
    if not row or not verified:
        database.record_auth_failure(password_rate_key, max_attempts=5)
        return JSONResponse({"error": "Current password is incorrect"}, status_code=403)
    if not auth_mod.validate_password(new_password):
        return JSONResponse(
            {"error": f"Password must be {auth_mod.MIN_PASSWORD_LENGTH}-{auth_mod.MAX_PASSWORD_LENGTH} characters."},
            status_code=400,
        )
    database.clear_auth_attempts(password_rate_key)
    new_hash = await asyncio.to_thread(auth_mod.hash_password, new_password)
    database.update_user_password(user["id"], new_hash)
    database.delete_user_sessions(user["id"])
    response = JSONResponse({"ok": True})
    _issue_session(database, user["id"], request, response)
    return response


async def api_auth_logout_all(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user = request.state.user
    database.delete_user_sessions(user["id"])
    response = JSONResponse({"ok": True})
    _clear_session_cookie(response, request)
    return response


async def api_users_list(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user = request.state.user
    if not user.get("isAdmin"):
        return JSONResponse({"error": "Admin access required"}, status_code=403)
    return JSONResponse({"users": database.list_users()})


async def api_users_create(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user = request.state.user
    if not user.get("isAdmin"):
        return JSONResponse({"error": "Admin access required"}, status_code=403)
    payload = await _json_object(request)
    if payload is None:
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    username = auth_mod.normalize_username(payload.get("username"))
    if username is None:
        return JSONResponse(
            {"error": "Username must be 2-32 characters using letters, numbers, dot, dash, or underscore."},
            status_code=400,
        )
    password = payload.get("password")
    if not auth_mod.validate_password(password):
        return JSONResponse(
            {"error": f"Password must be {auth_mod.MIN_PASSWORD_LENGTH}-{auth_mod.MAX_PASSWORD_LENGTH} characters."},
            status_code=400,
        )
    if "isAdmin" in payload and not isinstance(payload.get("isAdmin"), bool):
        return JSONResponse({"error": "isAdmin must be a boolean"}, status_code=400)
    display_name = _optional_display_name(payload.get("displayName"))
    if display_name is None:
        return JSONResponse({"error": "displayName must be a string"}, status_code=400)
    password_hash = await asyncio.to_thread(auth_mod.hash_password, password)
    try:
        created = database.create_user(
            username,
            password_hash,
            display_name=display_name,
            is_admin=payload.get("isAdmin") is True,
        )
    except ValueError:
        return JSONResponse({"error": "Username already exists"}, status_code=409)
    return JSONResponse({"user": created}, status_code=201)


async def api_users_delete(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user = request.state.user
    if not user.get("isAdmin"):
        return JSONResponse({"error": "Admin access required"}, status_code=403)
    try:
        target_id = int(request.path_params.get("user_id", 0))
    except (TypeError, ValueError):
        return JSONResponse({"error": "Invalid user id"}, status_code=400)
    if target_id == int(user["id"]):
        return JSONResponse({"error": "You cannot delete your own account"}, status_code=400)
    if not database.delete_user(target_id):
        return JSONResponse({"error": "User not found"}, status_code=404)
    return JSONResponse({"ok": True})


def _sanitize_taste_feed_ids(taste: dict[str, Any], feeds: list[dict[str, Any]]) -> dict[str, Any]:
    visible = {f["id"] for f in feeds if isinstance(f, dict) and f.get("id")}
    cleaned = dict(taste)
    for key in ("followedFeedIds", "mutedFeedIds"):
        raw = cleaned.get(key)
        if isinstance(raw, list):
            cleaned[key] = [
                fid for fid in raw if isinstance(fid, str) and fid in visible
            ]
    return cleaned


async def api_auth_profile(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user = request.state.user
    payload = await _json_object(request)
    if payload is None:
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    updates: dict[str, Any] = {}
    if "displayName" in payload:
        raw = payload["displayName"]
        if not isinstance(raw, str):
            return JSONResponse({"error": "displayName must be a string"}, status_code=400)
        trimmed = raw.strip()
        if len(trimmed) > 80:
            return JSONResponse(
                {"error": "displayName must be 80 characters or fewer"}, status_code=400
            )
        updates["displayName"] = trimmed or user["username"]
    if "bio" in payload:
        raw = payload["bio"]
        if not isinstance(raw, str):
            return JSONResponse({"error": "bio must be a string"}, status_code=400)
        trimmed = raw.strip()
        if len(trimmed) > 500:
            return JSONResponse({"error": "bio must be 500 characters or fewer"}, status_code=400)
        updates["bio"] = trimmed
    if "website" in payload:
        raw = payload["website"]
        if not isinstance(raw, str):
            return JSONResponse({"error": "website must be a string"}, status_code=400)
        trimmed = raw.strip()
        if len(trimmed) > 300:
            return JSONResponse({"error": "website must be 300 characters or fewer"}, status_code=400)
        if trimmed:
            cleaned = config.clean_public_http_url(trimmed)
            if not cleaned:
                return JSONResponse(
                    {"error": "website must be a valid public http(s) URL"}, status_code=400
                )
            updates["website"] = cleaned
        else:
            updates["website"] = ""
    for key in ("publicProfile", "showSaved", "showHighlights", "showFollowing"):
        if key in payload:
            if not isinstance(payload[key], bool):
                return JSONResponse({"error": f"{key} must be a boolean"}, status_code=400)
            updates[key] = payload[key]
    updated = database.update_user_profile(int(user["id"]), updates)
    if updated is None:
        return JSONResponse({"error": "User not found"}, status_code=404)
    return JSONResponse({"user": updated})


async def api_bootstrap(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    topics = request.app.state.topics

    def _load() -> dict[str, Any]:
        taste = _merged_taste(database, user_id)
        feeds = database.get_feeds(user_id=user_id)
        taste = _sanitize_taste_feed_ids(taste, feeds)
        article_count = database.count_articles(user_id=user_id)
        article_feed_ids = database.get_feed_ids_with_articles(user_id=user_id)
        ordered_feeds = sorted(feeds, key=lambda f: f["id"] not in article_feed_ids)
        selected_topics = {
            t for t in (taste.get("selectedTopics") or []) if isinstance(t, str) and t
        }
        muted_ids = {
            fid for fid in (taste.get("mutedFeedIds") or []) if isinstance(fid, str) and fid
        }
        eligible_feeds = [f for f in ordered_feeds if f["id"] not in muted_ids]
        feed_order = {f["id"]: idx for idx, f in enumerate(ordered_feeds)}
        starter_feeds = sorted(
            eligible_feeds,
            key=lambda f: (
                -len(set(f.get("topics") or []) & selected_topics),
                -float(f.get("qualityScore") or 0),
                feed_order.get(f["id"], 9999),
            ),
        )[:8]
        starter_blogs = [_safe_blog_summary(f) for f in starter_feeds]
        return {
            "topics": topics,
            "taste": taste,
            "syncStatus": _scoped_sync_status(request),
            "stats": {
                "feedCount": len(feeds),
                "articleCount": article_count,
                "followedCount": len(taste.get("followedFeedIds", [])),
            },
            "starterBlogs": starter_blogs,
        }

    payload = await asyncio.to_thread(_load)
    return JSONResponse(payload)

async def api_deck(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    mode = request.query_params.get("mode", "for-you")
    blog_id = request.query_params.get("blogId") or None
    try:
        limit = max(1, min(60, int(request.query_params.get("limit", "24"))))
    except ValueError:
        limit = 24
    user_id = int(request.state.user["id"])

    cursor: tuple[str, str] | None = None
    if mode == "blog":
        try:
            cursor = _decode_archive_cursor(request.query_params.get("cursor"))
        except ValueError:
            return JSONResponse({"error": "Invalid cursor"}, status_code=400)

    def _load() -> dict[str, Any]:
        taste = _merged_taste(database, user_id)
        feeds = database.get_feeds(user_id=user_id)
        taste = _sanitize_taste_feed_ids(taste, feeds)
        if mode == "blog":
            if blog_id:
                rows = database.get_articles_by_feed_page(
                    blog_id,
                    limit=limit + 1,
                    before_published_at=cursor[0] if cursor else None,
                    before_id=cursor[1] if cursor else None,
                    user_id=user_id,
                    include_reader_html=False,
                )
            else:
                rows = []
            has_more = len(rows) > limit
            page = rows[:limit]
            result = ranking.compose_deck("blog", taste, page, feeds, blog_id=blog_id, limit=limit)
            result["nextCursor"] = _encode_archive_cursor(page[-1]) if has_more and page else None
            result["syncStatus"] = _scoped_sync_status(request)
            return result
        if mode == "following":
            visible_feed_ids = {f["id"] for f in feeds}
            followed_ids = [
                fid for fid in (taste.get("followedFeedIds") or [])
                if isinstance(fid, str) and fid and fid in visible_feed_ids
            ]
            articles = (
                database.get_articles_by_feeds(
                    followed_ids, 400, user_id=user_id, include_reader_html=False
                )
                if followed_ids
                else database.get_articles(
                    limit=400, user_id=user_id, include_reader_html=False
                )
            )
        else:
            muted_ids = [
                fid for fid in (taste.get("mutedFeedIds") or [])
                if isinstance(fid, str) and fid
            ]
            seen_ids: list[str] = []
            for entry in taste.get("seenArticleIds") or []:
                if isinstance(entry, str) and entry:
                    seen_ids.append(entry)
                elif isinstance(entry, dict) and isinstance(entry.get("id"), str) and entry["id"]:
                    seen_ids.append(entry["id"])
            articles = database.get_for_you_candidates(
                muted_feed_ids=muted_ids,
                seen_article_ids=seen_ids,
                limit=400,
                user_id=user_id,
            )
            if not articles:
                # Graceful fallback so an exhausted unseen pool still recycles seen cards.
                articles = database.get_articles(
                    limit=400, user_id=user_id, include_reader_html=False
                )
        result = ranking.compose_deck(mode, taste, articles, feeds, blog_id=blog_id, limit=limit)
        result["syncStatus"] = _scoped_sync_status(request)
        return result

    result = await asyncio.to_thread(_load)
    return JSONResponse(_decorate_deck_items(result))

async def api_search(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    q = request.query_params.get("q", "")
    try:
        limit = max(1, min(50, int(request.query_params.get("limit", "20"))))
    except ValueError:
        limit = 20
    try:
        offset = max(0, min(500, int(request.query_params.get("offset", "0"))))
    except ValueError:
        offset = 0

    def _load() -> dict[str, Any]:
        fetched = database.search_articles(q, limit=limit + 1, offset=offset, user_id=user_id)
        has_more = len(fetched) > limit
        articles = fetched[:limit]
        feeds_by_id = {f["id"]: f for f in database.get_feeds(user_id=user_id)} if articles else {}
        summary_fields = (
            "id",
            "feedId",
            "title",
            "author",
            "canonicalUrl",
            "publishedAt",
            "estimatedReadMinutes",
            "isEvergreen",
            "topics",
            "heroArchetype",
            "hookExcerpt",
            "carouselMode",
        )
        results = []
        for article in articles:
            item = {field: article.get(field) for field in summary_fields}
            if "heroImage" in article:
                item["heroImage"] = article["heroImage"]
            item["blog"] = feeds_by_id.get(article["feedId"])
            results.append(_with_proxied_media(item))
        return {
            "query": q,
            "results": results,
            "limit": limit,
            "offset": offset,
            "hasMore": has_more,
        }

    return JSONResponse(await asyncio.to_thread(_load))

async def api_feeds(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    q = request.query_params.get("q", "").strip()
    try:
        limit = max(1, min(500, int(request.query_params.get("limit", "40"))))
    except ValueError:
        limit = 40
    try:
        offset = max(0, int(request.query_params.get("offset", "0")))
    except ValueError:
        offset = 0
    rows = await asyncio.to_thread(
        database.search_feeds, q, limit=limit + 1, user_id=user_id, offset=offset
    )
    has_more = len(rows) > limit
    return JSONResponse(
        {"query": q, "feeds": rows[:limit], "hasMore": has_more}
    )

def _consume_rate_limit(
    app: Starlette, user_id: int, bucket: str, limit: int, window_seconds: float
) -> bool:
    buckets = getattr(app.state, "rate_buckets", None)
    if not isinstance(buckets, dict):
        buckets = {}
        app.state.rate_buckets = buckets
    key = f"{bucket}:{int(user_id)}"
    now = time.monotonic()
    timestamps = [
        stamp for stamp in buckets.get(key, []) if now - stamp < float(window_seconds)
    ]
    if len(timestamps) >= int(limit):
        buckets[key] = timestamps
        return False
    timestamps.append(now)
    buckets[key] = timestamps
    return True


_RATE_LIMIT_ERROR = {"error": "Too many requests. Try again shortly."}


async def api_feed_discover(request: Request) -> JSONResponse:
    user_id = int(request.state.user["id"])
    if not _consume_rate_limit(request.app, user_id, "discover", 10, 60):
        return JSONResponse(_RATE_LIMIT_ERROR, status_code=429)
    payload = await _json_object(request)
    if payload is None:
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    target = config.clean_public_http_url(payload.get("url") or payload.get("siteUrl") or payload.get("feedUrl"))
    if not target:
        return JSONResponse({"error": "A valid http(s) url is required"}, status_code=400)
    try:
        result = await discovery_mod.discover_feeds(target)
    except discovery_mod.DiscoveryError as exc:
        return JSONResponse({"error": exc.message}, status_code=exc.status_code)
    return JSONResponse(result)


async def api_feed_create(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    if not _consume_rate_limit(request.app, user_id, "feed-create", 10, 60):
        return JSONResponse(_RATE_LIMIT_ERROR, status_code=429)
    payload = await _json_object(request)
    if payload is None:
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    feed_url = config.clean_public_http_url(payload.get("feedUrl"))
    if not feed_url:
        return JSONResponse({"error": "A valid http(s) feedUrl is required"}, status_code=400)
    title = payload.get("title", "")
    if title is not None and not isinstance(title, str):
        return JSONResponse({"error": "title must be a string"}, status_code=400)
    site_raw = payload.get("siteUrl")
    site_url = ""
    if site_raw not in (None, ""):
        site_url = config.clean_public_http_url(site_raw) or ""
        if not site_url:
            return JSONResponse({"error": "siteUrl must be a valid http(s) URL"}, status_code=400)
    if payload.get("topics") is not None and not isinstance(payload.get("topics"), list):
        return JSONResponse({"error": "topics must be a list"}, status_code=400)
    topics = _sanitize_topics(payload.get("topics") or [], _valid_topic_ids(request))
    if database.feed_url_exists(feed_url, user_id=user_id):
        return JSONResponse({"error": "Feed already exists"}, status_code=409)

    probe_result = await _probe_feed_url(feed_url)
    ok, probe_error = probe_result[0], probe_result[1]
    probed_icon_url = probe_result[2] if len(probe_result) > 2 else ""
    if not ok:
        return JSONResponse({"error": probe_error}, status_code=400)
    if database.feed_url_exists(feed_url, user_id=user_id):
        return JSONResponse({"error": "Feed already exists"}, status_code=409)
    icon_url = config.clean_public_http_url(probed_icon_url) if probed_icon_url else ""

    parsed_feed = urlparse(feed_url)
    if not site_url:
        site_url = f"{parsed_feed.scheme.lower()}://{parsed_feed.netloc}"
    domain = (
        urlparse(site_url).hostname or parsed_feed.hostname or ""
    ).lower().removeprefix("www.")
    clean_title = (title or "").strip()[:120] or domain or feed_url
    try:
        feed = database.upsert_feed(
            {
                "title": clean_title,
                "domain": domain,
                "feedUrl": feed_url,
                "siteUrl": site_url,
                "sourceTier": "imported",
                "topics": topics,
                "ownerUserId": user_id,
                "iconUrl": icon_url or "",
            }
        )
    except (ValueError, sqlite3.IntegrityError):
        return JSONResponse({"error": "Feed could not be added"}, status_code=409)
    def add_imported(conn: sqlite3.Connection, stored: dict[str, Any]) -> dict[str, Any]:
        taste = _taste_in_conn(conn, user_id, stored)
        imported = taste.get("importedFeeds")
        if not isinstance(imported, list):
            imported = []
        if not any(
            isinstance(entry, dict) and entry.get("feedUrl") == feed_url for entry in imported
        ):
            imported = [
                *imported,
                {"title": feed["title"], "feedUrl": feed["feedUrl"], "siteUrl": feed["siteUrl"]},
            ]
        taste["importedFeeds"] = imported
        return taste

    database.mutate_taste(user_id, add_imported)
    _start_sync_task(request.app)
    return JSONResponse({"feed": feed, "syncStatus": _scoped_sync_status(request)}, status_code=201)


async def api_feed_update(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    feed_id = request.path_params.get("feed_id", "")
    feed = database.get_feed(feed_id)
    if not _feed_visible_to_user(feed, user_id):
        return JSONResponse({"error": "Feed not found"}, status_code=404)
    if feed.get("ownerUserId") is None or int(feed["ownerUserId"]) != user_id:
        return JSONResponse({"error": "Only your imported feeds can be edited"}, status_code=403)
    payload = await _json_object(request)
    if payload is None:
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    updates: dict[str, Any] = {}
    if "status" in payload:
        if payload["status"] not in ("active", "paused"):
            return JSONResponse({"error": "status must be active or paused"}, status_code=400)
        updates["status"] = payload["status"]
    if "title" in payload:
        title = payload["title"]
        if not isinstance(title, str) or not title.strip() or len(title.strip()) > 120:
            return JSONResponse({"error": "title must be 1-120 characters"}, status_code=400)
        updates["title"] = title.strip()
    if "topics" in payload:
        if not isinstance(payload["topics"], list):
            return JSONResponse({"error": "topics must be a list"}, status_code=400)
        updates["topics"] = _sanitize_topics(payload["topics"], _valid_topic_ids(request))
    if not updates:
        return JSONResponse({"error": "No supported fields to update"}, status_code=400)

    database.update_feed_metadata(feed_id, updates)
    if updates.get("status") == "active":
        database.update_feed_sync_state(
            feed_id,
            {"nextFetchAt": None, "lastError": "", "consecutiveFailures": 0},
        )
        _start_sync_task(request.app)
    return JSONResponse({"feed": database.get_feed(feed_id)})


async def api_feed_delete(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    feed_id = request.path_params.get("feed_id", "")
    feed = database.get_feed(feed_id)
    if not _feed_visible_to_user(feed, user_id):
        return JSONResponse({"error": "Feed not found"}, status_code=404)
    if feed.get("ownerUserId") is None or int(feed["ownerUserId"]) != user_id:
        return JSONResponse({"error": "Only your imported feeds can be removed"}, status_code=403)
    database.update_feed_metadata(feed_id, {"status": "removed"})
    database.fail_active_backfill_runs(feed_id, "Feed removed")

    def remove_imported(conn: sqlite3.Connection, stored: dict[str, Any]) -> dict[str, Any]:
        taste = _taste_in_conn(conn, user_id, stored)
        raw_imported = taste.get("importedFeeds")
        if isinstance(raw_imported, list):
            taste["importedFeeds"] = [
                entry
                for entry in raw_imported
                if not (isinstance(entry, dict) and entry.get("feedUrl") == feed["feedUrl"])
            ]
        for key in ("followedFeedIds", "mutedFeedIds"):
            raw_ids = taste.get(key)
            if isinstance(raw_ids, list):
                taste[key] = [fid for fid in raw_ids if fid != feed_id]
        return taste

    database.mutate_taste(user_id, remove_imported)
    return JSONResponse({"ok": True})


async def api_feed_backfill_list(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    feed_id = request.path_params.get("feed_id", "")
    feed = database.get_feed(feed_id)
    if not _feed_visible_to_user(feed, user_id):
        return JSONResponse({"error": "Feed not found"}, status_code=404)
    return JSONResponse({"runs": database.list_backfill_runs(feed_id, limit=10)})


async def api_feed_backfill_start(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user = request.state.user
    user_id = int(user["id"])
    if not _consume_rate_limit(request.app, user_id, "backfill-start", 5, 60):
        return JSONResponse(_RATE_LIMIT_ERROR, status_code=429)
    feed_id = request.path_params.get("feed_id", "")
    feed = database.get_feed(feed_id)
    if not _feed_visible_to_user(feed, user_id):
        return JSONResponse({"error": "Feed not found"}, status_code=404)
    if feed.get("ownerUserId") is not None:
        if int(feed["ownerUserId"]) != user_id:
            return JSONResponse({"error": "Feed not found"}, status_code=404)
    elif not user.get("isAdmin"):
        return JSONResponse({"error": "Admin access required for curated feeds"}, status_code=403)
    payload = await _json_object(request)
    if payload is None:
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    sitemap_raw = payload.get("sitemapUrl") or payload.get("url")
    if sitemap_raw in (None, ""):
        base_raw = feed.get("siteUrl") or feed.get("feedUrl") or ""
        parsed_base = urlparse(str(base_raw))
        if not parsed_base.scheme or not parsed_base.netloc:
            return JSONResponse({"error": "Feed has no site URL for sitemap"}, status_code=400)
        sitemap_raw = f"{parsed_base.scheme}://{parsed_base.netloc}/sitemap.xml"
    try:
        sitemap_url = backfill_mod.validate_sitemap_url(feed, sitemap_raw)
    except backfill_mod.BackfillError as exc:
        return JSONResponse({"error": exc.message}, status_code=exc.status_code)
    max_items = payload.get("maxItems", 20)
    if isinstance(max_items, bool):
        return JSONResponse({"error": "maxItems must be an integer"}, status_code=400)
    try:
        max_items = int(max_items)
    except (TypeError, ValueError):
        return JSONResponse({"error": "maxItems must be an integer"}, status_code=400)
    if max_items < 1 or max_items > 50:
        return JSONResponse({"error": "maxItems must be 1-50"}, status_code=400)
    if database.count_active_backfill_runs(feed_id) > 0:
        return JSONResponse({"error": "A backfill is already running for this feed"}, status_code=409)
    try:
        run = database.create_backfill_run(feed_id, sitemap_url, max_items)
    except ValueError:
        return JSONResponse({"error": "A backfill is already running for this feed"}, status_code=409)
    task = asyncio.create_task(backfill_mod.run_backfill_run(database, run["id"]))
    tasks = getattr(request.app.state, "backfill_tasks", None)
    if not isinstance(tasks, list):
        tasks = []
        request.app.state.backfill_tasks = tasks
    tasks[:] = [t for t in tasks if t is not None and not t.done()]
    tasks.append(task)

    def _done(finished) -> None:
        try:
            finished.result()
        except asyncio.CancelledError:
            pass
        except Exception:
            logger.exception("Backfill task failed")

    task.add_done_callback(_done)
    return JSONResponse({"run": run}, status_code=202)


async def api_feed_detail(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    feed_id = request.path_params.get("feed_id", "")

    def _load() -> dict[str, Any] | None:
        feed = database.get_feed(feed_id)
        if not _feed_visible_to_user(feed, user_id):
            return None
        visible_feeds = database.get_feeds(user_id=user_id)
        by_id = {f["id"]: f for f in visible_feeds}
        related: list[dict[str, Any]] = []
        seen = {feed["id"]}
        for peer_id in feed.get("blogrollIds") or []:
            if peer_id in by_id and peer_id not in seen:
                seen.add(peer_id)
                related.append(by_id[peer_id])
        for other in visible_feeds:
            if feed["id"] in (other.get("blogrollIds") or []) and other["id"] not in seen:
                seen.add(other["id"])
                related.append(other)
        return {"feed": feed, "relatedBlogs": related[:6]}

    payload = await asyncio.to_thread(_load)
    if payload is None:
        return JSONResponse({"error": "Feed not found"}, status_code=404)
    return JSONResponse(payload)

async def api_feed_articles(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    feed_id = request.path_params.get("feed_id", "")
    try:
        limit = max(1, min(60, int(request.query_params.get("limit", "24"))))
    except ValueError:
        limit = 24
    try:
        cursor = _decode_archive_cursor(request.query_params.get("cursor"))
    except ValueError:
        return JSONResponse({"error": "Invalid cursor"}, status_code=400)

    def _load() -> dict[str, Any] | None:
        feed = database.get_feed(feed_id)
        if not _feed_visible_to_user(feed, user_id):
            return None
        rows = database.get_articles_by_feed_page(
            feed["id"],
            limit=limit + 1,
            before_published_at=cursor[0] if cursor else None,
            before_id=cursor[1] if cursor else None,
            user_id=user_id,
            include_reader_html=False,
        )
        has_more = len(rows) > limit
        page = rows[:limit]
        items = [
            _without_reader_html(
                _with_proxied_media(
                    {
                        **article,
                        "blog": feed,
                        "reasonLabel": f"Evergreen · {feed['title']}"
                        if article.get("isEvergreen")
                        else f"From {feed['title']}",
                    }
                )
            )
            for article in page
        ]
        next_cursor = _encode_archive_cursor(page[-1]) if has_more and page else None
        return {"items": items, "nextCursor": next_cursor}

    payload = await asyncio.to_thread(_load)
    if payload is None:
        return JSONResponse({"error": "Feed not found"}, status_code=404)
    return JSONResponse(payload)

async def api_article_detail(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    article_id = request.path_params["article_id"]

    def _load() -> dict[str, Any] | None:
        article = database.get_article(article_id)
        if not article:
            return None
        feed = database.get_feed(article["feedId"])
        if not _feed_visible_to_user(feed, user_id):
            return None
        return _with_proxied_media({**article, "blog": feed})

    payload = await asyncio.to_thread(_load)
    if payload is None:
        return JSONResponse({"error": "Article not found"}, status_code=404)
    return JSONResponse(payload)

def _event_timestamp(raw: Any, fallback: str) -> str:
    if not isinstance(raw, str) or not raw.strip():
        return fallback
    try:
        parsed = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    except ValueError:
        return fallback
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    try:
        return parsed.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError):
        return fallback


async def api_events(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    try:
        payload = await request.json()
    except Exception:
        return JSONResponse({"error": "Invalid JSON"}, status_code=400)
    if not isinstance(payload, dict):
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)

    raw_events = payload.get("events")
    events = raw_events if isinstance(raw_events, list) else [payload]
    if len(events) > 200:
        return JSONResponse({"error": "Too many events in one request"}, status_code=400)

    user_id = int(request.state.user["id"])
    feeds_by_id = {f["id"]: f for f in database.get_feeds(user_id=user_id)}
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    requested_article_ids = [
        ev.get("articleId")
        for ev in events
        if isinstance(ev, dict) and isinstance(ev.get("articleId"), str)
    ]
    article_refs = (
        {
            a["id"]: a
            for a in database.get_article_event_refs(
                requested_article_ids, user_id=user_id
            )
        }
        if requested_article_ids
        else {}
    )
    actions: list[
        tuple[str, dict[str, Any] | None, dict[str, Any] | None, str]
    ] = []

    for ev in events:
        if not isinstance(ev, dict):
            continue
        signal = ev.get("signal")
        if not isinstance(signal, str):
            continue
        article_id = ev.get("articleId") if isinstance(ev.get("articleId"), str) else None
        feed_id = ev.get("feedId") if isinstance(ev.get("feedId"), str) else None
        article = None
        if article_id:
            candidate = article_refs.get(article_id)
            if candidate and feeds_by_id.get(candidate["feedId"]):
                article = candidate
                feed_id = candidate["feedId"]
            if article is None:
                continue
        else:
            if not feed_id or feed_id not in feeds_by_id:
                continue
        blog = feeds_by_id.get(feed_id) if feed_id else None
        if feed_id and blog is None:
            continue
        actions.append((signal, article, blog, _event_timestamp(ev.get("timestamp"), now)))

    def apply_events(conn: sqlite3.Connection, stored: dict[str, Any]) -> dict[str, Any]:
        taste = _taste_in_conn(conn, user_id, stored)
        for signal, article, blog, viewed_at in actions:
            taste = ranking.apply_event(taste, signal, article, blog)
            if signal in ("save", "unsave") and article is not None:
                if signal == "save":
                    try:
                        database._save_article_in_conn(
                            conn, user_id, article["id"], viewed_at
                        )
                    except ValueError:
                        pass
                else:
                    conn.execute(
                        "DELETE FROM user_saved_items WHERE user_id = ? AND article_id = ?",
                        (user_id, article["id"]),
                    )
            if (
                signal in ("seen", "reader-open", "open-original")
                and article is not None
            ):
                database._record_history_in_conn(
                    conn,
                    user_id,
                    article["id"],
                    article.get("feedId") or "",
                    viewed_at,
                    opened_at=viewed_at if signal in ("reader-open", "open-original") else None,
                )
        saved_rows = conn.execute(
            "SELECT article_id FROM user_saved_items WHERE user_id = ? ORDER BY saved_at DESC, article_id ASC",
            (user_id,),
        ).fetchall()
        taste["savedIds"] = [r["article_id"] for r in saved_rows]
        return taste

    taste = database.mutate_taste(user_id, apply_events)
    return JSONResponse({"ok": True, "taste": taste})


async def api_put_taste(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    try:
        patch = await request.json()
    except Exception:
        return JSONResponse({"error": "Invalid JSON"}, status_code=400)
    if not isinstance(patch, dict):
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)

    user_id = int(request.state.user["id"])
    valid_feed_ids = {f["id"] for f in database.get_feeds(user_id=user_id)}
    all_topics = getattr(request.app.state, "topics", None) or []
    valid_topic_ids = {
        t["id"] for t in all_topics
        if isinstance(t, dict) and isinstance(t.get("id"), str) and t["id"]
    }
    if not valid_topic_ids:
        valid_topic_ids = {
            t["id"] for t in _load_seed_topics()
            if isinstance(t, dict) and isinstance(t.get("id"), str) and t["id"]
        }

    def sanitize_feed_ids(raw: list[Any]) -> list[str]:
        result: list[str] = []
        for item in raw:
            if not isinstance(item, str):
                continue
            fid = item.strip()
            if fid and fid in valid_feed_ids and fid not in result:
                result.append(fid)
        return result

    updates: dict[str, Any] = {}
    if isinstance(patch.get("mutedFeedIds"), list):
        updates["mutedFeedIds"] = sanitize_feed_ids(patch["mutedFeedIds"])
    if isinstance(patch.get("followedFeedIds"), list):
        updates["followedFeedIds"] = sanitize_feed_ids(patch["followedFeedIds"])
    if isinstance(patch.get("onboardingComplete"), bool):
        updates["onboardingComplete"] = patch["onboardingComplete"]
    if patch.get("theme") in ("light", "dark"):
        updates["theme"] = patch["theme"]
    if isinstance(patch.get("readerPrefs"), dict):
        prefs = ranking.clean_reader_prefs_patch(patch["readerPrefs"])
        if prefs:
            updates["readerPrefs"] = prefs
    if isinstance(patch.get("selectedTopics"), list):
        topics_out: list[str] = []
        for topic in patch["selectedTopics"]:
            if isinstance(topic, str) and topic in valid_topic_ids and topic not in topics_out:
                topics_out.append(topic)
        if not topics_out:
            return JSONResponse(
                {"error": "Keep at least one topic selected"}, status_code=400
            )
        updates["selectedTopics"] = topics_out
    if isinstance(patch.get("dials"), dict):
        d = patch["dials"]
        dial_updates: dict[str, Any] = {}
        raw_ratio = d.get("explorationRatio")
        if raw_ratio is not None and not isinstance(raw_ratio, bool):
            try:
                ratio = float(raw_ratio)
            except (TypeError, ValueError):
                ratio = None
            if ratio is not None and math.isfinite(ratio):
                dial_updates["explorationRatio"] = max(0.1, min(0.5, ratio))
        if d.get("lengthPreference") in ("quick", "balanced", "deep"):
            dial_updates["lengthPreference"] = d["lengthPreference"]
        if dial_updates:
            updates["dials"] = dial_updates

    def apply_taste_patch(conn: sqlite3.Connection, stored: dict[str, Any]) -> dict[str, Any]:
        taste = _taste_in_conn(conn, user_id, stored)
        if "mutedFeedIds" in updates:
            taste["mutedFeedIds"] = updates["mutedFeedIds"]
        if "followedFeedIds" in updates:
            taste["followedFeedIds"] = updates["followedFeedIds"]
        muted_ids = set(taste.get("mutedFeedIds") or [])
        if muted_ids:
            taste["followedFeedIds"] = [
                fid for fid in (taste.get("followedFeedIds") or []) if fid not in muted_ids
            ]
        for key in ("onboardingComplete", "theme", "selectedTopics"):
            if key in updates:
                taste[key] = updates[key]
        if "readerPrefs" in updates:
            taste["readerPrefs"] = {**(taste.get("readerPrefs") or {}), **updates["readerPrefs"]}
        if "dials" in updates:
            taste["dials"] = {**(taste.get("dials") or {}), **updates["dials"]}
        return ranking._merge_taste(taste)

    taste = database.mutate_taste(user_id, apply_taste_patch)
    return JSONResponse({"ok": True, "taste": taste})


async def api_history(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    try:
        limit = max(1, min(100, int(request.query_params.get("limit", "50"))))
    except ValueError:
        limit = 50
    try:
        offset = max(0, min(1000, int(request.query_params.get("offset", "0"))))
    except ValueError:
        offset = 0

    def _load() -> dict[str, Any]:
        feeds_by_id = {f["id"]: f for f in database.get_feeds(user_id=user_id)}
        items = []
        for item in database.list_history(user_id, limit=limit, offset=offset):
            blog = feeds_by_id.get(item.get("feedId"))
            if blog is None:
                continue
            items.append(_with_proxied_media({**item, "blog": blog}))
        return {"items": items, "limit": limit, "offset": offset}

    return JSONResponse(await asyncio.to_thread(_load))

async def api_history_clear(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    cleared = database.clear_history(user_id)

    def clear_seen(conn: sqlite3.Connection, stored: dict[str, Any]) -> dict[str, Any]:
        taste = _taste_in_conn(conn, user_id, stored)
        taste["seenArticleIds"] = []
        if isinstance(taste.get("recentFeedAppearances"), dict):
            taste["recentFeedAppearances"] = {}
        elif isinstance(taste.get("recentFeedAppearances"), list):
            taste["recentFeedAppearances"] = []
        return taste

    database.mutate_taste(user_id, clear_seen)
    return JSONResponse({"ok": True, "cleared": cleared})


async def api_export(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])

    def _load() -> dict[str, Any]:
        user = database.get_user(user_id)
        taste = _merged_taste(database, user_id)
        feeds = database.get_feeds(user_id=user_id)
        imported_feeds = [
            feed
            for feed in feeds
            if feed.get("sourceTier") == "imported"
            and feed.get("ownerUserId") is not None
            and int(feed["ownerUserId"]) == user_id
            and feed.get("status") != "removed"
        ]
        return {
            "schemaVersion": db_mod.SCHEMA_VERSION,
            "exportedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "user": user,
            "taste": taste,
            "saved": database.get_saved_rows(user_id),
            "highlights": database.list_highlights(user_id),
            "history": database.list_history(user_id, limit=1000),
            "importedFeeds": imported_feeds,
        }

    payload = await asyncio.to_thread(_load)
    return JSONResponse(
        payload,
        headers={"Content-Disposition": 'attachment; filename="riffle-export.json"'},
    )

async def api_liked(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])

    def _load() -> list[dict[str, Any]]:
        taste = _merged_taste(database, user_id)
        liked_ids = [
            aid for aid in (taste.get("likedIds") or []) if isinstance(aid, str) and aid
        ]
        feeds_by_id = {f["id"]: f for f in database.get_feeds(user_id=user_id)}
        articles_by_id = {
            article["id"]: article
            for article in (
                database.get_articles_by_ids(liked_ids, user_id=user_id) if liked_ids else []
            )
        }
        items = []
        for aid in liked_ids:
            article = articles_by_id.get(aid)
            if not article or article.get("feedId") not in feeds_by_id:
                continue
            items.append(
                _with_proxied_media({**article, "blog": feeds_by_id.get(article["feedId"])})
            )
        return items

    return JSONResponse({"items": await asyncio.to_thread(_load)})

def _saved_items_for_user(database: db_mod.Database, user_id: int) -> list[dict[str, Any]]:
    feeds_by_id = {f["id"]: f for f in database.get_feeds(user_id=user_id)}
    saved_rows = database.get_saved_rows(user_id)
    article_map = {
        a["id"]: a
        for a in database.get_articles_by_ids(
            [row["articleId"] for row in saved_rows], user_id=user_id
        )
    }
    items = []
    for saved in saved_rows:
        article = article_map.get(saved["articleId"])
        if article is None:
            snapshot = saved.get("snapshot") or {}
            feed_id = snapshot.get("feedId") or ""
            snapshot_blog = feeds_by_id.get(feed_id) or {
                "id": feed_id,
                "title": snapshot.get("feedTitle") or "Independent Blog",
                "domain": snapshot.get("feedDomain") or "",
            }
            article = {
                "id": saved["articleId"],
                "feedId": feed_id,
                "title": snapshot.get("title") or saved["articleId"],
                "canonicalUrl": snapshot.get("canonicalUrl") or "",
                "estimatedReadMinutes": snapshot.get("estimatedReadMinutes") or 3,
                "hookExcerpt": snapshot.get("hookExcerpt") or "",
                "heroImage": snapshot.get("heroImage"),
                "readerHtml": snapshot.get("readerHtml") or "",
                "blocks": snapshot.get("blocks") or [],
                "slides": snapshot.get("slides") or [],
                "feedTitle": snapshot.get("feedTitle") or snapshot_blog.get("title") or "",
                "feedDomain": snapshot.get("feedDomain") or snapshot_blog.get("domain") or "",
                "blog": snapshot_blog,
                "snapshotOnly": True,
            }
        blog = article.get("blog") or feeds_by_id.get(article.get("feedId"))
        items.append(
            _with_proxied_media(
                {**article, "savedAt": saved.get("savedAt"), "blog": blog}
            )
        )
    return items


async def api_saved(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    flt = request.query_params.get("filter", "all")
    items = await asyncio.to_thread(_saved_items_for_user, database, user_id)
    if flt == "quick":
        items = [item for item in items if item.get("estimatedReadMinutes", 3) < 5]
    elif flt == "deep":
        items = [item for item in items if item.get("estimatedReadMinutes", 3) >= 5]
    return JSONResponse({"items": items})

async def api_readers_list(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    return JSONResponse({"readers": database.list_public_readers()})


async def api_readers_following(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    return JSONResponse({"readers": database.list_following_readers(user_id)})


async def api_reader_profile(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    current = request.state.user
    viewer_id = int(current["id"])
    username = request.path_params.get("username", "")

    def _load() -> tuple[int, dict[str, Any]]:
        target = database.get_user_by_username(username)
        if target is None:
            return 404, {"error": "Reader not found"}
        is_self = int(target["id"]) == viewer_id
        if not target.get("publicProfile") and not is_self:
            return 404, {"error": "Reader not found"}
        target_id = int(target["id"])

        feeds_by_id = {f["id"]: f for f in database.get_feeds(user_id=viewer_id)}

        shared_saved: list[dict[str, Any]] = []
        if is_self or target.get("showSaved"):
            for item in _saved_items_for_user(database, target_id):
                if not is_self:
                    if item.get("feedId") not in feeds_by_id:
                        continue
                    item = {
                        **item,
                        "blog": _safe_blog_summary(item.get("blog") or {}),
                    }
                    snapshot_only = bool(item.get("snapshotOnly"))
                    item.pop("readerHtml", None)
                    item.pop("slides", None)
                    if not snapshot_only:
                        item.pop("blocks", None)
                shared_saved.append(item)

        shared_highlights: list[dict[str, Any]] = []
        if is_self or target.get("showHighlights"):
            highlights = database.list_highlights(target_id)
            if not is_self:
                if highlights:
                    visible_articles = {
                        a["id"]
                        for a in database.get_articles_by_ids(
                            [h.get("articleId") for h in highlights if h.get("articleId")],
                            user_id=viewer_id,
                        )
                    }
                    highlights = [h for h in highlights if h.get("articleId") in visible_articles]
                allowed_highlight_keys = (
                    "id",
                    "articleId",
                    "quote",
                    "note",
                    "articleTitle",
                    "feedTitle",
                    "feedDomain",
                    "createdAt",
                )
                highlights = [
                    {key: h[key] for key in allowed_highlight_keys if key in h}
                    for h in highlights
                ]
            shared_highlights = highlights

        target_taste = _merged_taste(database, target_id)
        followed_blogs: list[dict[str, Any]] = []
        if is_self or target.get("showFollowing"):
            for fid in target_taste.get("followedFeedIds") or []:
                if isinstance(fid, str) and fid in feeds_by_id:
                    followed_blogs.append(_safe_blog_summary(feeds_by_id[fid]))

        return 200, {
            "profile": {
                "id": target["id"],
                "username": target["username"],
                "displayName": target["displayName"],
                "bio": target.get("bio") or "",
                "website": target.get("website") or "",
                "createdAt": target["createdAt"],
                "publicProfile": bool(target.get("publicProfile")),
                "isSelf": is_self,
                "isFollowing": (not is_self) and database.is_following(viewer_id, target_id),
            },
            "stats": {
                "sharedSavedCount": len(shared_saved),
                "sharedHighlightsCount": len(shared_highlights),
                "followingBlogCount": len(followed_blogs),
            },
            "sharedSaved": shared_saved,
            "sharedHighlights": shared_highlights,
            "followedBlogs": followed_blogs,
        }

    status_code, payload = await asyncio.to_thread(_load)
    return JSONResponse(payload, status_code=status_code)

async def api_reader_follow(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    viewer_id = int(request.state.user["id"])
    target = database.get_user_by_username(request.path_params.get("username", ""))
    if target is None:
        return JSONResponse({"error": "Reader not found"}, status_code=404)
    if int(target["id"]) == viewer_id:
        return JSONResponse({"error": "You cannot follow yourself"}, status_code=400)
    if not target.get("publicProfile"):
        return JSONResponse({"error": "Reader not found"}, status_code=404)
    database.follow_user(viewer_id, int(target["id"]))
    return JSONResponse({"isFollowing": True})


async def api_reader_unfollow(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    viewer_id = int(request.state.user["id"])
    target = database.get_user_by_username(request.path_params.get("username", ""))
    if target is None:
        return JSONResponse({"error": "Reader not found"}, status_code=404)
    if int(target["id"]) == viewer_id:
        return JSONResponse({"error": "You cannot follow yourself"}, status_code=400)
    if not target.get("publicProfile") and not database.is_following(
        viewer_id, int(target["id"])
    ):
        return JSONResponse({"error": "Reader not found"}, status_code=404)
    database.unfollow_user(viewer_id, int(target["id"]))
    return JSONResponse({"isFollowing": False})

async def api_highlights(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    article_id = (request.query_params.get("articleId") or "").strip() or None
    items = await asyncio.to_thread(database.list_highlights, user_id, article_id)
    return JSONResponse({"items": items})

async def api_highlight_create(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    payload = await _json_object(request)
    if payload is None:
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    article_id = payload.get("articleId")
    quote = payload.get("quote")
    if not isinstance(article_id, str) or not article_id.strip():
        return JSONResponse({"error": "articleId is required"}, status_code=400)
    if not isinstance(quote, str) or not quote.strip():
        return JSONResponse({"error": "quote is required"}, status_code=400)
    if len(quote.strip()) > 2000:
        return JSONResponse({"error": "quote is too long"}, status_code=400)
    for field, limit in (("prefix", 400), ("suffix", 400), ("note", 1000), ("blockId", 64)):
        value = payload.get(field, "")
        if value is not None and not isinstance(value, str):
            return JSONResponse({"error": f"{field} must be a string"}, status_code=400)
        if isinstance(value, str) and len(value) > limit:
            return JSONResponse({"error": f"{field} is too long"}, status_code=400)

    article = database.get_article(article_id.strip())
    if not article:
        return JSONResponse({"error": "Article not found"}, status_code=404)
    feed = database.get_feed(article["feedId"])
    if not _feed_visible_to_user(feed, user_id):
        return JSONResponse({"error": "Article not found"}, status_code=404)

    try:
        highlight = database.create_highlight(
            user_id,
            article["id"],
            quote,
            prefix=payload.get("prefix") or "",
            suffix=payload.get("suffix") or "",
            note=payload.get("note") or "",
            block_id=payload.get("blockId") or "",
        )
    except ValueError as exc:
        if str(exc) == "article_not_found":
            return JSONResponse({"error": "Article not found"}, status_code=404)
        return JSONResponse({"error": "Invalid highlight"}, status_code=400)
    return JSONResponse({"highlight": highlight}, status_code=201)


async def api_highlight_update(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    highlight_id = request.path_params.get("highlight_id", "")
    payload = await _json_object(request)
    if payload is None:
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    has_note = "note" in payload
    note = payload.get("note") if has_note else None
    block_id = payload.get("blockId") if "blockId" in payload else None
    if not has_note and block_id is None:
        return JSONResponse({"error": "note or blockId is required"}, status_code=400)
    if has_note and note is not None and (not isinstance(note, str) or len(note) > 1000):
        return JSONResponse({"error": "note must be a string up to 1000 characters"}, status_code=400)
    if has_note and note is None:
        note = ""
    if block_id is not None and (not isinstance(block_id, str) or len(block_id) > 64):
        return JSONResponse({"error": "blockId must be a string up to 64 characters"}, status_code=400)
    updated = database.update_highlight(user_id, highlight_id, note=note, block_id=block_id)
    if updated is None:
        return JSONResponse({"error": "Highlight not found"}, status_code=404)
    return JSONResponse({"highlight": updated})


async def api_highlight_delete(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    highlight_id = request.path_params.get("highlight_id", "")
    if not database.delete_highlight(user_id, highlight_id):
        return JSONResponse({"error": "Highlight not found"}, status_code=404)
    return JSONResponse({"ok": True})


async def api_opml_import(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    rate_user_id = int(request.state.user["id"])
    if not _consume_rate_limit(request.app, rate_user_id, "opml-import", 5, 60):
        return JSONResponse(_RATE_LIMIT_ERROR, status_code=429)
    try:
        payload = await request.json()
    except Exception:
        return JSONResponse({"error": "Invalid JSON"}, status_code=400)
    if not isinstance(payload, dict):
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)

    xml_str = payload.get("xml", "")
    if not isinstance(xml_str, str) or len(xml_str.encode("utf-8")) > 2 * 1024 * 1024:
        return JSONResponse({"error": "OPML payload missing or too large"}, status_code=400)

    try:
        parsed = ranking.parse_opml(xml_str)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)

    if not parsed:
        return JSONResponse({"error": "No valid HTTP/HTTPS RSS outlines found"}, status_code=400)

    user_id = int(request.state.user["id"])
    feeds = database.get_feeds(user_id=user_id)
    existing_urls = {f["feedUrl"] for f in feeds}
    imported_source_urls = {
        f["feedUrl"] for f in feeds if f.get("sourceTier") == "imported"
    }
    taste = _merged_taste(database, user_id)
    imported_list: list[dict[str, Any]] = []
    imported_urls: set[str] = set()
    raw_imported = taste.get("importedFeeds")
    if not isinstance(raw_imported, list):
        raw_imported = []
    for entry in raw_imported:
        if not isinstance(entry, dict):
            continue
        url = entry.get("feedUrl")
        if not isinstance(url, str) or not url or url in imported_urls:
            continue
        # Drop curated feed URLs that leaked into importedFeeds from older imports.
        if url in existing_urls and url not in imported_source_urls:
            continue
        imported_urls.add(url)
        imported_list.append(entry)

    pending_urls: set[str] = set()
    new_items: list[dict[str, Any]] = []
    skipped_items: list[dict[str, str]] = []
    for item in parsed:
        feed_url = item["feedUrl"]
        if feed_url in existing_urls or feed_url in imported_urls or feed_url in pending_urls:
            reason = "duplicate" if feed_url in pending_urls else "already_exists"
            skipped_items.append({"feedUrl": feed_url, "reason": reason})
            continue
        pending_urls.add(feed_url)
        new_items.append(item)

    async def is_safe_url(url: str, sem: asyncio.Semaphore) -> bool:
        try:
            async with sem:
                return await asyncio.wait_for(
                    asyncio.to_thread(config.is_safe_public_url, url),
                    timeout=5.0,
                )
        except Exception:
            return False

    async def validate_new_item(item: dict[str, Any], sem: asyncio.Semaphore) -> dict[str, Any] | None:
        feed_url = item["feedUrl"]
        if not await is_safe_url(feed_url, sem):
            return None
        site_url = item.get("siteUrl") or feed_url
        if site_url != feed_url and not await is_safe_url(site_url, sem):
            site_url = feed_url
        validated = dict(item)
        if "siteUrl" in validated:
            validated["siteUrl"] = site_url
        return validated

    validated_items: list[dict[str, Any]] = []
    if new_items:
        sem = asyncio.Semaphore(8)
        tasks = [asyncio.create_task(validate_new_item(item, sem)) for item in new_items]
        done, pending = await asyncio.wait(tasks, timeout=15.0)
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        for task in tasks:
            if task not in done:
                continue
            try:
                result = task.result()
            except Exception:
                result = None
            if result is not None:
                validated_items.append(result)

    validated_urls = {item["feedUrl"] for item in validated_items}
    for item in new_items:
        if item["feedUrl"] not in validated_urls:
            skipped_items.append({"feedUrl": item["feedUrl"], "reason": "unsafe_url"})

    added = []
    for item in validated_items:
        feed_url = item["feedUrl"]
        if feed_url in existing_urls or feed_url in imported_urls:
            skipped_items.append({"feedUrl": feed_url, "reason": "already_exists"})
            continue
        site_url = item.get("siteUrl") or feed_url
        domain = (urlparse(site_url).hostname or urlparse(feed_url).hostname or "").lower().removeprefix("www.")
        try:
            database.upsert_feed({
                "title": item.get("title") or domain or feed_url,
                "domain": domain,
                "feedUrl": feed_url,
                "siteUrl": site_url,
                "sourceTier": "imported",
                "topics": [],
                "ownerUserId": user_id,
            })
        except (ValueError, sqlite3.IntegrityError):
            skipped_items.append({"feedUrl": feed_url, "reason": "conflict"})
            continue
        existing_urls.add(feed_url)
        imported_list.append(item)
        imported_urls.add(feed_url)
        added.append(item)

    def merge_imported(conn: sqlite3.Connection, stored: dict[str, Any]) -> dict[str, Any]:
        taste = _taste_in_conn(conn, user_id, stored)
        rows = conn.execute(
            """
            SELECT feed_url, source_tier FROM feeds
            WHERE status != 'removed'
              AND (owner_user_id IS NULL OR owner_user_id = ?)
            """,
            (user_id,),
        ).fetchall()
        existing_now = {row["feed_url"] for row in rows}
        imported_source_now = {
            row["feed_url"] for row in rows if row["source_tier"] == "imported"
        }
        current_list: list[dict[str, Any]] = []
        current_urls: set[str] = set()
        current_raw = taste.get("importedFeeds")
        if isinstance(current_raw, list):
            for entry in current_raw:
                if not isinstance(entry, dict):
                    continue
                url = entry.get("feedUrl")
                if not isinstance(url, str) or not url or url in current_urls:
                    continue
                if url in existing_now and url not in imported_source_now:
                    continue
                current_urls.add(url)
                current_list.append(entry)
        for item in added:
            url = item["feedUrl"]
            if url not in current_urls:
                current_urls.add(url)
                current_list.append(item)
        taste["importedFeeds"] = current_list
        return taste

    taste_after = database.mutate_taste(user_id, merge_imported)

    if added:
        _start_sync_task(request.app)

    return JSONResponse({
        "ok": True,
        "importedCount": len(added),
        "skippedCount": len(skipped_items),
        "skipped": skipped_items,
        "feeds": taste_after.get("importedFeeds", []),
        "syncStatus": _scoped_sync_status(request),
    })


async def api_opml_export(request: Request) -> Response:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    taste = _merged_taste(database, user_id)
    feeds = database.get_feeds(user_id=user_id)
    muted_ids = {
        fid for fid in (taste.get("mutedFeedIds") or []) if isinstance(fid, str) and fid
    }
    followed_ids = {
        fid for fid in (taste.get("followedFeedIds") or []) if isinstance(fid, str) and fid
    }
    followed_feeds = [f for f in feeds if f["id"] in followed_ids and f["id"] not in muted_ids]
    imported_feeds = [
        f for f in feeds
        if f.get("sourceTier") == "imported" and f["id"] not in muted_ids
    ]
    xml_out = ranking.export_opml(followed_feeds, imported_feeds, taste.get("mutedFeedIds", []))
    return Response(
        content=xml_out,
        media_type="application/xml",
        headers={"Content-Disposition": 'attachment; filename="riffle-feeds.opml"'},
    )


def _pack_summaries(packs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            "id": pack["id"],
            "title": pack["title"],
            "description": pack.get("description") or "",
            "topics": list(pack.get("topics") or []),
            "feedCount": len(pack.get("feedIds") or []),
        }
        for pack in packs
    ]


def _visible_pack_feeds(
    pack: dict[str, Any], feeds_by_id: dict[str, dict[str, Any]]
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for fid in pack.get("feedIds") or []:
        feed = feeds_by_id.get(fid)
        if feed is not None:
            out.append(feed)
    return out


def _find_pack(pack_id: str) -> dict[str, Any] | None:
    for pack in packs_mod.load_packs():
        if pack["id"] == pack_id:
            return pack
    return None


def _small_web_feed_ids() -> set[str]:
    for pack in packs_mod.load_packs():
        if pack.get("id") == "small-web-selfhost":
            return {fid for fid in (pack.get("feedIds") or []) if isinstance(fid, str) and fid}
    return set()


def _choose_story_pack(
    packs: list[dict[str, Any]],
    selected_topics: set[str],
    date_str: str,
    visible_ids: set[str],
) -> dict[str, Any] | None:
    if not packs:
        return None
    visible_packs = [
        pack for pack in packs if any(fid in visible_ids for fid in (pack.get("feedIds") or []))
    ]
    pool = visible_packs or packs

    def rank(pack: dict[str, Any]) -> tuple[int, str]:
        overlap = len(set(pack.get("topics") or []) & selected_topics)
        digest = hashlib.sha256(f"{date_str}:{pack['id']}".encode("utf-8")).hexdigest()
        return (-overlap, digest)

    return sorted(pool, key=rank)[0]


def _synthetic_story_pack(
    selected_topics: list[str],
    feeds: list[dict[str, Any]],
    labels: dict[str, str],
) -> dict[str, Any]:
    topic = ""
    for candidate in selected_topics:
        if any(candidate in (feed.get("topics") or []) for feed in feeds):
            topic = candidate
            break
    if not topic and selected_topics:
        topic = selected_topics[0]
    if not topic:
        all_topics = sorted(
            {
                t
                for feed in feeds
                for t in (feed.get("topics") or [])
                if isinstance(t, str) and t
            }
        )
        topic = all_topics[0] if all_topics else "independent"
    pretty = _pretty_topic(topic, labels)
    feed_ids = [
        feed["id"]
        for feed in feeds
        if topic in (feed.get("topics") or [])
    ][:8]
    return {
        "id": f"topic-{topic}",
        "title": pretty,
        "description": f"Independent writing on {pretty}.",
        "topics": [topic],
        "feedIds": feed_ids,
    }


def _build_hub_story(
    database: db_mod.Database,
    pack: dict[str, Any],
    feeds_by_id: dict[str, dict[str, Any]],
    user_id: int,
    date_str: str,
    labels: dict[str, str],
) -> dict[str, Any]:
    pack_feeds = _visible_pack_feeds(pack, feeds_by_id)
    pack_feed_ids = [feed["id"] for feed in pack_feeds]
    latest_map = database.get_latest_article_summaries(pack_feed_ids, user_id=user_id)

    lead_feed: dict[str, Any] | None = None
    lead_latest: dict[str, Any] | None = None
    with_articles = [fid for fid in pack_feed_ids if fid in latest_map]
    if with_articles:
        lead_id = max(
            with_articles,
            key=lambda fid: ((latest_map[fid].get("publishedAt") or ""), fid),
        )
        lead_feed = feeds_by_id[lead_id]
        lead_latest = latest_map[lead_id]
    elif pack_feeds:
        lead_feed = pack_feeds[0]
    lead_summary = _latest_summary_with_media(lead_latest)

    story_feeds: list[dict[str, Any]] = []
    if lead_feed is not None:
        story_feeds.append(_safe_blog_summary(lead_feed))
    for feed in pack_feeds:
        if lead_feed is not None and feed["id"] == lead_feed["id"]:
            continue
        story_feeds.append(_safe_blog_summary(feed))
    story_feeds = story_feeds[:8]

    pretty_topics = [
        _pretty_topic(topic, labels)
        for topic in (pack.get("topics") or [])
        if isinstance(topic, str) and topic
    ]
    topic_phrase = " & ".join(pretty_topics[:2]) if pretty_topics else "the open web"
    base_dek = pack.get("description") or f"Independent writing on {topic_phrase}."
    if lead_feed is not None:
        title = f"{pack['title']} · {lead_feed['title']}"
        dek = base_dek
        if lead_summary and lead_summary.get("title"):
            dek = f"{base_dek} Leading piece: {lead_summary['title']} — {lead_feed['title']}."
    else:
        title = f"{pack['title']} · {pretty_topics[0]}" if pretty_topics else pack["title"]
        dek = base_dek
    story_id = "story-" + hashlib.sha256(
        f"{date_str}:{pack['id']}".encode("utf-8")
    ).hexdigest()[:12]
    return {
        "id": story_id,
        "packId": pack["id"],
        "title": title,
        "dek": dek,
        "topics": list(pack.get("topics") or []),
        "leadFeed": _safe_blog_summary(lead_feed) if lead_feed is not None else None,
        "leadArticle": lead_summary,
        "feeds": story_feeds,
    }


def _blogroll_neighbor_title(
    feed: dict[str, Any],
    feeds_by_id: dict[str, dict[str, Any]],
    followed_ids: list[str],
) -> str | None:
    followed_set = set(followed_ids)
    if not followed_set:
        return None
    for fid in feed.get("blogrollIds") or []:
        if fid in followed_set and fid in feeds_by_id:
            other = feeds_by_id[fid]
            return other.get("title") or other.get("domain") or fid
    for followed_id in followed_ids:
        other = feeds_by_id.get(followed_id)
        if other is not None and feed["id"] in (other.get("blogrollIds") or []):
            return other.get("title") or other.get("domain") or followed_id
    return None


def _matching_selected_topic(feed: dict[str, Any], selected_topics: list[str]) -> str | None:
    feed_topics = set(feed.get("topics") or [])
    for topic in selected_topics:
        if topic in feed_topics:
            return topic
    return None


def _discovery_reason_label(
    feed: dict[str, Any],
    neighbor_title: str | None,
    matching_topic: str | None,
    labels: dict[str, str],
) -> str:
    if neighbor_title:
        return f"Linked by {neighbor_title}, a blog you follow"
    if matching_topic:
        return f"From your {_pretty_topic(matching_topic, labels)} topic"
    feed_topics = [t for t in (feed.get("topics") or []) if isinstance(t, str) and t]
    if feed_topics:
        return f"Independent pick · {_pretty_topic(feed_topics[0], labels)}"
    return "Independent web pick"


def _freshness_score(published_at: Any, day_ts: float) -> float:
    ts = ranking._parse_iso_ts(published_at)
    if ts is None:
        return 0.0
    age_days = max(0.0, (day_ts - ts) / 86400.0)
    return 1.0 / (1.0 + age_days / 21.0)


def _daily_jitter(user_id: int, date_str: str, feed_id: str) -> float:
    digest = hashlib.sha256(
        f"{int(user_id)}:{date_str}:{feed_id}".encode("utf-8")
    ).hexdigest()
    return (int(digest[:8], 16) / 0xFFFFFFFF) * 0.04


def _day_timestamp(date_str: str) -> float:
    return datetime.strptime(date_str, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp()


def _latest_articles_for_all_feeds(
    database: db_mod.Database, feeds: list[dict[str, Any]], user_id: int
) -> dict[str, dict[str, Any]]:
    return database.get_latest_article_summaries([f["id"] for f in feeds], user_id=user_id)


def _pick_of_day(
    database: db_mod.Database,
    feeds: list[dict[str, Any]],
    feeds_by_id: dict[str, dict[str, Any]],
    taste: dict[str, Any],
    selected_topics: list[str],
    labels: dict[str, str],
    user_id: int,
    date_str: str,
) -> dict[str, Any] | None:
    followed_ids = [
        fid for fid in (taste.get("followedFeedIds") or [])
        if isinstance(fid, str) and fid in feeds_by_id
    ]
    followed = set(followed_ids)
    muted = {
        fid for fid in (taste.get("mutedFeedIds") or []) if isinstance(fid, str) and fid
    }
    dismissed = set(database.list_dismissed_feed_ids(user_id))
    selected_set = set(selected_topics)
    latest_map = _latest_articles_for_all_feeds(database, feeds, user_id)
    day_ts = _day_timestamp(date_str)
    best: tuple[float, str, dict[str, Any], str] | None = None
    for feed in feeds:
        fid = feed["id"]
        if feed.get("status") != "active":
            continue
        if fid in followed or fid in muted or fid in dismissed:
            continue
        feed_topics = set(feed.get("topics") or [])
        overlap = len(feed_topics & selected_set)
        topic_score = min(1.0, overlap / max(1, len(selected_set))) if selected_set else 0.0
        quality = max(0.0, min(1.0, float(feed.get("qualityScore") or 0.85)))
        neighbor_title = _blogroll_neighbor_title(feed, feeds_by_id, followed_ids)
        matching_topic = _matching_selected_topic(feed, selected_topics)
        latest = latest_map.get(fid)
        freshness = (
            _freshness_score(latest.get("publishedAt"), day_ts) if latest else 0.0
        )
        score = (
            0.38 * topic_score
            + 0.24 * quality
            + 0.18 * (1.0 if neighbor_title else 0.0)
            + 0.20 * freshness
            + _daily_jitter(user_id, date_str, fid)
        )
        if neighbor_title:
            reason = f"Linked by {neighbor_title}, a blog you follow"
        elif matching_topic:
            reason = f"Today's pick · {_pretty_topic(matching_topic, labels)}"
        else:
            feed_topic = next(
                (t for t in (feed.get("topics") or []) if isinstance(t, str) and t), ""
            )
            reason = (
                f"Today's pick · {_pretty_topic(feed_topic, labels)}"
                if feed_topic
                else "Today's independent pick"
            )
        if best is None or score > best[0]:
            best = (score, fid, feed, reason)
    if best is None:
        return None
    return {**_safe_blog_summary(best[2]), "reasonLabel": best[3]}


async def api_packs_list(request: Request) -> JSONResponse:
    return JSONResponse({"packs": _pack_summaries(packs_mod.load_packs())})


async def api_pack_detail(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    pack_id = request.path_params.get("pack_id", "")

    def _load() -> dict[str, Any] | None:
        pack = _find_pack(pack_id)
        if pack is None:
            return None
        feeds_by_id = {f["id"]: f for f in database.get_feeds(user_id=user_id)}
        pack_feeds = _visible_pack_feeds(pack, feeds_by_id)
        visible_feed_ids = [feed["id"] for feed in pack_feeds]
        latest_map = database.get_latest_article_summaries(visible_feed_ids, user_id=user_id)
        articles = [
            _with_proxied_media(latest_map[fid])
            for fid in visible_feed_ids
            if fid in latest_map
        ]
        return {
            "pack": {
                "id": pack["id"],
                "title": pack["title"],
                "description": pack.get("description") or "",
                "topics": list(pack.get("topics") or []),
                "feedIds": visible_feed_ids,
                "feeds": [_safe_blog_summary(feed) for feed in pack_feeds],
                "articles": articles,
            }
        }

    payload = await asyncio.to_thread(_load)
    if payload is None:
        return JSONResponse({"error": "Pack not found"}, status_code=404)
    return JSONResponse(payload)

async def api_pack_follow(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    pack_id = request.path_params.get("pack_id", "")

    def _apply() -> dict[str, Any] | None:
        pack = _find_pack(pack_id)
        if pack is None:
            return None
        feeds_by_id = {f["id"]: f for f in database.get_feeds(user_id=user_id)}
        pack_feed_ids = [feed["id"] for feed in _visible_pack_feeds(pack, feeds_by_id)]
        pack_set = set(pack_feed_ids)

        def apply_pack(conn: sqlite3.Connection, stored: dict[str, Any]) -> dict[str, Any]:
            taste = _taste_in_conn(conn, user_id, stored)
            followed = list(taste.get("followedFeedIds") or [])
            for fid in pack_feed_ids:
                if fid not in followed:
                    followed.append(fid)
            taste["followedFeedIds"] = followed
            taste["mutedFeedIds"] = [
                fid
                for fid in (taste.get("mutedFeedIds") or [])
                if fid not in pack_set
            ]
            return ranking._merge_taste(taste)

        return database.mutate_taste(user_id, apply_pack)

    taste = await asyncio.to_thread(_apply)
    if taste is None:
        return JSONResponse({"error": "Pack not found"}, status_code=404)
    return JSONResponse({"ok": True, "taste": taste})

async def api_pack_opml(request: Request) -> Response:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    pack_id = request.path_params.get("pack_id", "")

    def _load() -> tuple[str, str] | None:
        pack = _find_pack(pack_id)
        if pack is None:
            return None
        feeds_by_id = {f["id"]: f for f in database.get_feeds(user_id=user_id)}
        pack_feeds = _visible_pack_feeds(pack, feeds_by_id)
        xml_out = ranking.export_opml(pack_feeds, [], [])
        safe_id = "".join(
            ch for ch in pack["id"] if ch.isalnum() or ch in ("-", "_", ".")
        ) or "pack"
        return xml_out, safe_id

    payload = await asyncio.to_thread(_load)
    if payload is None:
        return JSONResponse({"error": "Pack not found"}, status_code=404)
    xml_out, safe_id = payload
    return Response(
        content=xml_out,
        media_type="application/xml",
        headers={
            "Content-Disposition": f'attachment; filename="riffle-pack-{safe_id}.opml"'
        },
    )

async def api_discovery(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    date_str = _utc_today()
    labels = _topic_labels(request)

    def _load() -> dict[str, Any]:
        taste = _merged_taste(database, user_id)
        feeds = database.get_feeds(user_id=user_id)
        feeds_by_id = {f["id"]: f for f in feeds}
        selected_topics = [
            topic for topic in (taste.get("selectedTopics") or [])
            if isinstance(topic, str) and topic
        ]
        selected_set = set(selected_topics)
        packs = packs_mod.load_packs()
        pack = _choose_story_pack(packs, selected_set, date_str, set(feeds_by_id))
        if pack is None:
            pack = _synthetic_story_pack(selected_topics, feeds, labels)
        story = _build_hub_story(database, pack, feeds_by_id, user_id, date_str, labels)
        pick = _pick_of_day(
            database, feeds, feeds_by_id, taste, selected_topics, labels, user_id, date_str
        )
        return {
            "date": date_str,
            "story": story,
            "pickOfDay": pick,
            "packs": _pack_summaries(packs),
        }

    return JSONResponse(await asyncio.to_thread(_load))

async def api_discovery_deck(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    date_str = _utc_today()
    include_new = _parse_bool_param(request.query_params.get("includeNew"), True)
    boost_independent = _parse_bool_param(
        request.query_params.get("boostIndependent"), True
    )
    topics_only = _parse_bool_param(request.query_params.get("topicsOnly"), False)
    labels = _topic_labels(request)
    day_ts = _day_timestamp(date_str)

    def _load() -> dict[str, Any]:
        taste = _merged_taste(database, user_id)
        feeds = database.get_feeds(user_id=user_id)
        feeds_by_id = {f["id"]: f for f in feeds}
        followed_ids = [
            fid for fid in (taste.get("followedFeedIds") or [])
            if isinstance(fid, str) and fid
        ]
        followed_visible = [fid for fid in followed_ids if fid in feeds_by_id]
        muted = {
            fid for fid in (taste.get("mutedFeedIds") or []) if isinstance(fid, str) and fid
        }
        dismissed = set(database.list_dismissed_feed_ids(user_id))
        excluded = set(followed_ids) | muted | dismissed
        selected_topics = [
            topic for topic in (taste.get("selectedTopics") or [])
            if isinstance(topic, str) and topic
        ]
        selected_set = set(selected_topics)
        article_feed_ids = (
            database.get_feed_ids_with_articles(user_id=user_id) if not include_new else set()
        )
        latest_map = _latest_articles_for_all_feeds(database, feeds, user_id)
        independent_ids = _small_web_feed_ids() if boost_independent else set()

        scored: list[dict[str, Any]] = []
        for feed in feeds:
            fid = feed["id"]
            if feed.get("status") != "active":
                continue
            if fid in excluded:
                continue
            feed_topics = set(feed.get("topics") or [])
            if topics_only and not (feed_topics & selected_set):
                continue
            if not include_new and fid not in article_feed_ids:
                continue
            latest = latest_map.get(fid)
            neighbor_title = _blogroll_neighbor_title(feed, feeds_by_id, followed_visible)
            matching_topic = _matching_selected_topic(feed, selected_topics)
            overlap = len(feed_topics & selected_set)
            topic_score = (
                min(1.0, overlap / max(1, len(selected_set))) if selected_set else 0.0
            )
            quality = max(0.0, min(1.0, float(feed.get("qualityScore") or 0.85)))
            freshness = (
                _freshness_score(latest.get("publishedAt"), day_ts) if latest else 0.0
            )
            independent_bonus = 0.12 if fid in independent_ids else 0.0
            score = (
                0.34 * topic_score
                + 0.20 * quality
                + 0.22 * (1.0 if neighbor_title else 0.0)
                + 0.14 * freshness
                + independent_bonus
                + _daily_jitter(user_id, date_str, fid)
            )
            scored.append(
                {
                    "feed": feed,
                    "score": score,
                    "latest": latest,
                    "reasonLabel": _discovery_reason_label(
                        feed, neighbor_title, matching_topic, labels
                    ),
                }
            )

        scored.sort(key=lambda entry: (-entry["score"], entry["feed"]["id"]))
        items = [
            {
                **_safe_blog_summary(entry["feed"]),
                "reasonLabel": entry["reasonLabel"],
                "latestArticle": _latest_summary_with_media(entry["latest"]),
            }
            for entry in scored[:12]
        ]
        return {"date": date_str, "items": items}

    return JSONResponse(await asyncio.to_thread(_load))

async def api_discovery_dismiss(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    payload = await _json_object(request)
    if payload is None:
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    raw_feed_id = payload.get("feedId")
    if not isinstance(raw_feed_id, str) or not raw_feed_id.strip():
        return JSONResponse({"error": "feedId is required"}, status_code=400)
    feed_id = raw_feed_id.strip()
    feed = database.get_feed(feed_id)
    if not _feed_visible_to_user(feed, user_id):
        return JSONResponse({"error": "Feed not found"}, status_code=404)
    database.dismiss_discovery_feed(user_id, feed_id)
    return JSONResponse({"ok": True})


async def api_discovery_undismiss(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    feed_id = request.path_params.get("feed_id", "")
    database.undismiss_discovery_feed(user_id, feed_id)
    return JSONResponse({"ok": True})


async def spa_index(request: Request) -> Response:
    return FileResponse(WEB_DIR / "index.html", media_type="text/html")


_IMAGE_RESPONSE_HEADERS = {
    "Cache-Control": "private, max-age=86400",
    "Content-Disposition": "inline",
}
_ICON_RESPONSE_HEADERS = {
    "Cache-Control": "private, max-age=86400",
    "Content-Disposition": "inline",
}
_ICON_NOT_FOUND_HEADERS = {"Cache-Control": "private, no-store"}
_ICON_NEGATIVE_CACHE_SECONDS = 300
_ICON_NEGATIVE_CACHE_MAX = 512


def _icon_not_found(message: str = "Icon not available") -> JSONResponse:
    return JSONResponse(
        {"error": message},
        status_code=404,
        headers=_ICON_NOT_FOUND_HEADERS,
    )


async def _fetch_shared(
    request: Request,
    key: str,
    *,
    inflight_attr: str,
    fetcher,
) -> tuple[bytes, str]:
    app = request.app
    inflight = getattr(app.state, inflight_attr, None)
    if not isinstance(inflight, dict):
        inflight = {}
        setattr(app.state, inflight_attr, inflight)
    existing = inflight.get(key)
    if existing is not None and not existing.done():
        return await asyncio.shield(existing)
    semaphore = getattr(app.state, "image_semaphore", None)
    deadline = image_mod.IMAGE_DEADLINE_SECONDS

    async def _run() -> tuple[bytes, str]:
        try:
            async with asyncio.timeout(deadline):
                if isinstance(semaphore, asyncio.Semaphore):
                    async with semaphore:
                        return await fetcher(deadline)
                return await fetcher(deadline)
        except TimeoutError as exc:
            raise image_mod.ImageProxyError(504, "Image fetch timed out") from exc

    task = asyncio.create_task(_run())
    inflight[key] = task

    def _finish(finished: asyncio.Task) -> None:
        if inflight.get(key) is finished:
            inflight.pop(key, None)
        if not finished.cancelled():
            finished.exception()

    task.add_done_callback(_finish)
    return await asyncio.shield(task)


async def _fetch_image_shared(request: Request, url: str) -> tuple[bytes, str]:
    return await _fetch_shared(
        request,
        url,
        inflight_attr="image_inflight",
        fetcher=lambda deadline: image_mod.fetch_image(url, deadline_seconds=deadline),
    )


async def _fetch_icon_shared(request: Request, url: str) -> tuple[bytes, str]:
    return await _fetch_shared(
        request,
        url,
        inflight_attr="icon_inflight",
        fetcher=lambda deadline: image_mod.fetch_icon(url, deadline_seconds=deadline),
    )


async def api_image(request: Request) -> Response:
    url = (request.query_params.get("url") or "").strip()
    if not url:
        return JSONResponse({"error": "url is required"}, status_code=400)
    if len(url) > 2048:
        return JSONResponse({"error": "Image URL is too long"}, status_code=400)
    user_id = int(request.state.user["id"])
    if not _consume_rate_limit(request.app, user_id, "image", 120, 60):
        return JSONResponse(_RATE_LIMIT_ERROR, status_code=429)
    cache = getattr(request.app.state, "image_cache", None)
    if cache is not None:
        cached = cache.get(url)
        if cached is not None:
            data, content_type = cached
            return Response(
                content=data, media_type=content_type, headers=_IMAGE_RESPONSE_HEADERS
            )
    try:
        data, content_type = await _fetch_image_shared(request, url)
    except image_mod.ImageProxyError as exc:
        return JSONResponse({"error": exc.message}, status_code=exc.status_code)
    if cache is not None:
        cache.set(url, data, content_type)
    return Response(content=data, media_type=content_type, headers=_IMAGE_RESPONSE_HEADERS)


def _feed_icon_candidates(feed: dict[str, Any]) -> list[str]:
    candidates: list[str] = []
    site_url = str(feed.get("siteUrl") or "").strip()
    stored = str(feed.get("iconUrl") or "").strip()
    if stored:
        try:
            joined = urljoin(site_url, stored) if site_url else stored
            safe = config.clean_public_http_url(joined)
        except ValueError:
            safe = None
        if safe and safe not in candidates:
            candidates.append(safe)
    if site_url:
        site_clean = config.clean_http_url(site_url)
        if site_clean:
            try:
                favicon_url = urljoin(site_clean, "/favicon.ico")
            except ValueError:
                favicon_url = ""
            favicon = config.clean_public_http_url(favicon_url) if favicon_url else None
            if favicon and favicon not in candidates:
                candidates.append(favicon)
    return candidates


async def api_feed_icon(request: Request) -> Response:
    database: db_mod.Database = request.app.state.db
    user_id = int(request.state.user["id"])
    feed_id = request.path_params.get("feed_id", "")
    feed = await asyncio.to_thread(database.get_feed, feed_id)
    if not _feed_visible_to_user(feed, user_id):
        return _icon_not_found("Feed not found")
    if not _consume_rate_limit(request.app, user_id, "feed-icon", 120, 60):
        return JSONResponse(_RATE_LIMIT_ERROR, status_code=429)
    candidates = _feed_icon_candidates(feed)
    fail_cache = getattr(request.app.state, "icon_fail_cache", None)
    if not isinstance(fail_cache, dict):
        fail_cache = {}
        request.app.state.icon_fail_cache = fail_cache
    now = time.monotonic()
    for key, expires_at in list(fail_cache.items()):
        if expires_at <= now:
            fail_cache.pop(key, None)
    fail_key = (feed_id, tuple(candidates))
    if fail_cache.get(fail_key, 0) > now:
        return _icon_not_found()
    if not candidates:
        fail_cache[fail_key] = now + _ICON_NEGATIVE_CACHE_SECONDS
        return _icon_not_found()
    cache = getattr(request.app.state, "icon_cache", None)
    for url in candidates:
        if cache is not None:
            cached = cache.get(url)
            if cached is not None:
                data, content_type = cached
                return Response(
                    content=data, media_type=content_type, headers=_ICON_RESPONSE_HEADERS
                )
        try:
            data, content_type = await _fetch_icon_shared(request, url)
        except image_mod.ImageProxyError:
            continue
        if cache is not None:
            cache.set(url, data, content_type)
        for key in [key for key in fail_cache if key[0] == feed_id]:
            fail_cache.pop(key, None)
        return Response(content=data, media_type=content_type, headers=_ICON_RESPONSE_HEADERS)
    if len(fail_cache) >= _ICON_NEGATIVE_CACHE_MAX:
        fail_cache.pop(next(iter(fail_cache)), None)
    fail_cache[fail_key] = now + _ICON_NEGATIVE_CACHE_SECONDS
    return _icon_not_found()


async def api_status(request: Request) -> JSONResponse:
    return JSONResponse(_scoped_sync_status(request))


async def api_sync_refresh(request: Request) -> JSONResponse:
    user_id = int(request.state.user["id"])
    if not request.state.user.get("isAdmin"):
        return JSONResponse({"error": "Admin access required"}, status_code=403)
    if not _consume_rate_limit(request.app, user_id, "sync-refresh", 2, 10):
        return JSONResponse(_RATE_LIMIT_ERROR, status_code=429)
    _start_sync_task(request.app)
    return JSONResponse({"ok": True, "status": _scoped_sync_status(request)})


routes = [
    Route("/api/health", api_health, methods=["GET"]),
    Route("/api/ready", api_ready, methods=["GET"]),
    Route("/api/auth/status", api_auth_status, methods=["GET"]),
    Route("/api/auth/setup", api_auth_setup, methods=["POST"]),
    Route("/api/auth/login", api_auth_login, methods=["POST"]),
    Route("/api/auth/logout", api_auth_logout, methods=["POST"]),
    Route("/api/auth/password", api_auth_password, methods=["POST"]),
    Route("/api/auth/logout-all", api_auth_logout_all, methods=["POST"]),
    Route("/api/auth/profile", api_auth_profile, methods=["PATCH"]),
    Route("/api/users", api_users_list, methods=["GET"]),
    Route("/api/users", api_users_create, methods=["POST"]),
    Route("/api/users/{user_id}", api_users_delete, methods=["DELETE"]),
    Route("/api/bootstrap", api_bootstrap, methods=["GET"]),
    Route("/api/deck", api_deck, methods=["GET"]),
    Route("/api/search", api_search, methods=["GET"]),
    Route("/api/feeds", api_feeds, methods=["GET"]),
    Route("/api/feeds", api_feed_create, methods=["POST"]),
    Route("/api/feeds/discover", api_feed_discover, methods=["POST"]),
    Route("/api/feeds/{feed_id}", api_feed_update, methods=["PATCH"]),
    Route("/api/feeds/{feed_id}", api_feed_delete, methods=["DELETE"]),
    Route("/api/feeds/{feed_id}", api_feed_detail, methods=["GET"]),
    Route("/api/feeds/{feed_id}/backfill", api_feed_backfill_list, methods=["GET"]),
    Route("/api/feeds/{feed_id}/backfill", api_feed_backfill_start, methods=["POST"]),
    Route("/api/feeds/{feed_id}/articles", api_feed_articles, methods=["GET"]),
    Route("/api/feeds/{feed_id}/icon", api_feed_icon, methods=["GET"]),
    Route("/api/articles/{article_id}", api_article_detail, methods=["GET"]),
    Route("/api/events", api_events, methods=["POST"]),
    Route("/api/history", api_history, methods=["GET"]),
    Route("/api/history", api_history_clear, methods=["DELETE"]),
    Route("/api/taste", api_put_taste, methods=["PUT"]),
    Route("/api/saved", api_saved, methods=["GET"]),
    Route("/api/liked", api_liked, methods=["GET"]),
    Route("/api/readers", api_readers_list, methods=["GET"]),
    Route("/api/readers/following", api_readers_following, methods=["GET"]),
    Route("/api/readers/{username}", api_reader_profile, methods=["GET"]),
    Route("/api/readers/{username}/follow", api_reader_follow, methods=["POST"]),
    Route("/api/readers/{username}/follow", api_reader_unfollow, methods=["DELETE"]),
    Route("/api/packs", api_packs_list, methods=["GET"]),
    Route("/api/packs/{pack_id}", api_pack_detail, methods=["GET"]),
    Route("/api/packs/{pack_id}/follow", api_pack_follow, methods=["POST"]),
    Route("/api/packs/{pack_id}/opml", api_pack_opml, methods=["GET"]),
    Route("/api/discovery", api_discovery, methods=["GET"]),
    Route("/api/discovery/deck", api_discovery_deck, methods=["GET"]),
    Route("/api/discovery/deck/dismiss", api_discovery_dismiss, methods=["POST"]),
    Route(
        "/api/discovery/deck/dismiss/{feed_id}",
        api_discovery_undismiss,
        methods=["DELETE"],
    ),
    Route("/api/export", api_export, methods=["GET"]),
    Route("/api/highlights", api_highlights, methods=["GET"]),
    Route("/api/highlights", api_highlight_create, methods=["POST"]),
    Route("/api/highlights/{highlight_id}", api_highlight_update, methods=["PATCH"]),
    Route("/api/highlights/{highlight_id}", api_highlight_delete, methods=["DELETE"]),
    Route("/api/opml/import", api_opml_import, methods=["POST"]),
    Route("/api/opml/export", api_opml_export, methods=["GET"]),
    Route("/api/status", api_status, methods=["GET"]),
    Route("/api/sync/refresh", api_sync_refresh, methods=["POST"]),
    Route("/api/image", api_image, methods=["GET"]),
    Route("/articles/{article_id}", spa_index, methods=["GET"]),
    Route("/feeds/{feed_id}", spa_index, methods=["GET"]),
    Route("/blogs/{feed_id}", spa_index, methods=["GET"]),
    Route("/discover", spa_index, methods=["GET"]),
    Route("/discover/packs/{pack_id}", spa_index, methods=["GET"]),
    Route("/discover/deck", spa_index, methods=["GET"]),
    Route("/library", spa_index, methods=["GET"]),
    Route("/library/{tab}", spa_index, methods=["GET"]),
    Route("/saved", spa_index, methods=["GET"]),
    Route("/saved/highlights", spa_index, methods=["GET"]),
    Route("/saved/liked", spa_index, methods=["GET"]),
    Route("/saved/continue", spa_index, methods=["GET"]),
    Route("/saved/history", spa_index, methods=["GET"]),
    Route("/profile", spa_index, methods=["GET"]),
    Route("/settings", spa_index, methods=["GET"]),
    Route("/settings/{section}", spa_index, methods=["GET"]),
    Route("/browse", spa_index, methods=["GET"]),
    Route("/browse/packs/{pack_id}", spa_index, methods=["GET"]),
    Route("/browse/deck", spa_index, methods=["GET"]),
    Route("/u/{username}", spa_index, methods=["GET"]),
    Mount("/", app=StaticFiles(directory=str(WEB_DIR), html=True), name="web"),
]

app = Starlette(
    routes=routes,
    lifespan=lifespan,
    middleware=[
        Middleware(SecurityHeadersMiddleware),
        Middleware(StaticCacheMiddleware),
        Middleware(AppGZipMiddleware, minimum_size=500),
        Middleware(AuthMiddleware),
        Middleware(ApiGuardMiddleware),
    ],
)
