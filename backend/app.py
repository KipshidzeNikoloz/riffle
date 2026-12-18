from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, suppress
import json
import os
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from backend import config, db as db_mod, ranking, worker

WEB_DIR = Path(__file__).resolve().parent.parent / "web"

CSP_HEADER = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' https: http: data:; "
    "connect-src 'self'; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "frame-ancestors 'none'"
)


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next) -> Response:
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "no-referrer")
        ctype = response.headers.get("content-type", "")
        if "text/html" in ctype:
            response.headers.setdefault("Content-Security-Policy", CSP_HEADER)
        return response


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
    return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"


def _first_header_value(raw: str | None) -> str:
    if not raw:
        return ""
    return raw.split(",", 1)[0].strip()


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
    forwarded_proto = _first_header_value(headers.get("x-forwarded-proto")).lower() if trust_proxy else ""
    scheme = forwarded_proto if forwarded_proto in ("http", "https") else str(scope.get("scheme") or "http").lower()
    host_candidates: list[str] = []
    forwarded_host = _first_header_value(headers.get("x-forwarded-host")) if trust_proxy else ""
    if forwarded_host:
        host_candidates.append(forwarded_host)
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

        if "sec-fetch-site" in headers and headers["sec-fetch-site"].strip().lower() not in ("same-origin", "same-site", "none"):
            await _send_json_error(send, 403, "Cross-site request blocked")
            return

        origin = headers.get("origin")
        if origin is not None and not _origin_is_allowed(scope, headers, origin):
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


def _load_seed_topics() -> list[dict[str, Any]]:
    try:
        raw = json.loads(config.SEED_PATH.read_text(encoding="utf-8"))
        return raw.get("topics", [])
    except Exception:
        return []


def _merged_taste(database: db_mod.Database) -> dict[str, Any]:
    stored = database.get_taste() or {}
    base = ranking.default_taste()
    merged = {**base, **stored}
    merged["readerPrefs"] = {**base["readerPrefs"], **(stored.get("readerPrefs") or {})}
    merged["dials"] = {**base["dials"], **(stored.get("dials") or {})}
    merged["savedIds"] = database.get_saved_ids() or merged.get("savedIds", [])
    return merged


async def _periodic_sync_loop(app: Starlette, interval_seconds: int = 1800) -> None:
    while True:
        await asyncio.sleep(interval_seconds)
        sync_mgr: worker.SyncManager = app.state.sync_manager
        task = app.state.sync_task
        if task is None or task.done():
            app.state.sync_task = asyncio.create_task(sync_mgr.sync_once(limit=30))
            await app.state.sync_task


@asynccontextmanager
async def lifespan(app: Starlette):
    database = db_mod.Database()
    database.init_and_seed()
    sync_mgr = worker.SyncManager(database)
    app.state.db = database
    app.state.sync_manager = sync_mgr
    app.state.topics = _load_seed_topics()
    app.state.sync_task = None
    app.state.scheduler_task = None

    if os.environ.get("RIFFLE_DISABLE_STARTUP_SYNC") != "1":
        has_zero_articles = database.count_articles() == 0
        has_due_feeds = len(database.get_feeds_due_for_sync(limit=1)) > 0
        if has_zero_articles or has_due_feeds:
            app.state.sync_task = asyncio.create_task(sync_mgr.sync_once(limit=30))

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


async def api_bootstrap(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    sync_mgr: worker.SyncManager = request.app.state.sync_manager
    taste = _merged_taste(database)
    feeds = database.get_feeds()
    articles = database.get_articles(limit=500)
    article_count = database.count_articles() if hasattr(database, "count_articles") else len(articles)
    article_feed_ids = {a["feedId"] for a in articles}
    ordered_feeds = sorted(feeds, key=lambda f: f["id"] not in article_feed_ids)
    starter_blogs = [
        {
            "id": f["id"],
            "title": f["title"],
            "domain": f["domain"],
            "bio": f.get("bio", ""),
            "topics": f.get("topics", []),
            "accentLight": f.get("accentLight", "#A33E1E"),
            "accentDark": f.get("accentDark", "#E2835F"),
        }
        for f in ordered_feeds[:8]
    ]
    return JSONResponse(
        {
            "topics": request.app.state.topics,
            "taste": taste,
            "syncStatus": sync_mgr.get_status(),
            "stats": {
                "feedCount": len(feeds),
                "articleCount": article_count,
                "followedCount": len(taste.get("followedFeedIds", [])),
            },
            "starterBlogs": starter_blogs,
        }
    )


async def api_deck(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    sync_mgr: worker.SyncManager = request.app.state.sync_manager
    mode = request.query_params.get("mode", "for-you")
    blog_id = request.query_params.get("blogId") or None
    try:
        limit = max(1, min(60, int(request.query_params.get("limit", "24"))))
    except ValueError:
        limit = 24

    taste = _merged_taste(database)
    feeds = database.get_feeds()
    if mode == "blog":
        articles = database.get_articles_by_feed(blog_id, 400) if blog_id else []
    elif mode == "following":
        followed_ids = [
            fid for fid in (taste.get("followedFeedIds") or [])
            if isinstance(fid, str) and fid
        ]
        articles = database.get_articles_by_feeds(followed_ids, 400) if followed_ids else database.get_articles(limit=400)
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
        )
        if not articles:
            # Graceful fallback so an exhausted unseen pool still recycles seen cards.
            articles = database.get_articles(limit=400)
    result = ranking.compose_deck(mode, taste, articles, feeds, blog_id=blog_id, limit=limit)
    result["syncStatus"] = sync_mgr.get_status()
    return JSONResponse(result)


async def api_search(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    q = request.query_params.get("q", "")
    articles = database.search_articles(q)
    feeds_by_id = {f["id"]: f for f in database.get_feeds()} if articles else {}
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
        results.append(item)
    return JSONResponse({"query": q, "results": results})


async def api_article_detail(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    article_id = request.path_params["article_id"]
    article = database.get_article(article_id)
    if not article:
        return JSONResponse({"error": "Article not found"}, status_code=404)
    feed = database.get_feed(article["feedId"])
    return JSONResponse({**article, "blog": feed})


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

    taste = _merged_taste(database)
    feeds_by_id = {f["id"]: f for f in database.get_feeds()}

    for ev in events:
        if not isinstance(ev, dict):
            continue
        signal = ev.get("signal")
        if not isinstance(signal, str):
            continue
        article_id = ev.get("articleId")
        feed_id = ev.get("feedId")
        article = database.get_article(article_id) if article_id else None
        if not feed_id and article:
            feed_id = article.get("feedId")
        blog = feeds_by_id.get(feed_id) if feed_id else None

        taste = ranking.apply_event(taste, signal, article, blog)
        if signal in ("save", "unsave"):
            if article_id and article is not None:
                try:
                    database.toggle_save(article_id, signal == "save")
                except ValueError:
                    pass

    taste["savedIds"] = database.get_saved_ids()
    database.save_taste(taste)
    return JSONResponse({"ok": True, "taste": taste})


async def api_put_taste(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    try:
        patch = await request.json()
    except Exception:
        return JSONResponse({"error": "Invalid JSON"}, status_code=400)
    if not isinstance(patch, dict):
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)

    taste = _merged_taste(database)
    valid_feed_ids = {f["id"] for f in database.get_feeds()}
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

    if isinstance(patch.get("mutedFeedIds"), list):
        taste["mutedFeedIds"] = sanitize_feed_ids(patch["mutedFeedIds"])
    if isinstance(patch.get("followedFeedIds"), list):
        taste["followedFeedIds"] = sanitize_feed_ids(patch["followedFeedIds"])
    muted_ids = set(taste.get("mutedFeedIds") or [])
    if muted_ids:
        taste["followedFeedIds"] = [
            fid for fid in (taste.get("followedFeedIds") or []) if fid not in muted_ids
        ]

    if isinstance(patch.get("onboardingComplete"), bool):
        taste["onboardingComplete"] = patch["onboardingComplete"]
    if patch.get("theme") in ("light", "dark"):
        taste["theme"] = patch["theme"]
    if isinstance(patch.get("readerPrefs"), dict):
        rp = patch["readerPrefs"]
        if rp.get("fontFamily") in ("serif", "sans", "mono"):
            taste["readerPrefs"]["fontFamily"] = rp["fontFamily"]
        if rp.get("fontSize") in ("sm", "md", "lg"):
            taste["readerPrefs"]["fontSize"] = rp["fontSize"]
    if isinstance(patch.get("selectedTopics"), list):
        topics_out: list[str] = []
        for topic in patch["selectedTopics"]:
            if isinstance(topic, str) and topic in valid_topic_ids and topic not in topics_out:
                topics_out.append(topic)
        taste["selectedTopics"] = topics_out
    if isinstance(patch.get("dials"), dict):
        d = patch["dials"]
        if "explorationRatio" in d:
            try:
                taste["dials"]["explorationRatio"] = max(0.1, min(0.5, float(d["explorationRatio"])))
            except (TypeError, ValueError):
                pass
        if d.get("lengthPreference") in ("quick", "balanced", "deep"):
            taste["dials"]["lengthPreference"] = d["lengthPreference"]

    database.save_taste(taste)
    return JSONResponse({"ok": True, "taste": taste})


async def api_saved(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    flt = request.query_params.get("filter", "all")
    feeds_by_id = {f["id"]: f for f in database.get_feeds()}
    articles = database.get_articles_by_ids(database.get_saved_ids())

    items = []
    for a in articles:
        mins = a.get("estimatedReadMinutes", 3)
        if flt == "quick" and mins >= 5:
            continue
        if flt == "deep" and mins < 5:
            continue
        items.append({**a, "blog": feeds_by_id.get(a["feedId"])})
    return JSONResponse({"items": items})


async def api_opml_import(request: Request) -> JSONResponse:
    database: db_mod.Database = request.app.state.db
    sync_mgr: worker.SyncManager = request.app.state.sync_manager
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

    feeds = database.get_feeds()
    existing_urls = {f["feedUrl"] for f in feeds}
    imported_source_urls = {
        f["feedUrl"] for f in feeds if f.get("sourceTier") == "imported"
    }
    taste = _merged_taste(database)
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
    for item in parsed:
        feed_url = item["feedUrl"]
        if feed_url in existing_urls or feed_url in imported_urls or feed_url in pending_urls:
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

    added = []
    for item in validated_items:
        feed_url = item["feedUrl"]
        if feed_url in existing_urls or feed_url in imported_urls:
            continue
        site_url = item.get("siteUrl") or feed_url
        domain = (urlparse(site_url).hostname or urlparse(feed_url).hostname or "").lower().removeprefix("www.")
        database.upsert_feed({
            "title": item.get("title") or domain or feed_url,
            "domain": domain,
            "feedUrl": feed_url,
            "siteUrl": site_url,
            "sourceTier": "imported",
            "topics": [],
        })
        existing_urls.add(feed_url)
        imported_list.append(item)
        imported_urls.add(feed_url)
        added.append(item)

    taste["importedFeeds"] = imported_list
    database.save_taste(taste)

    if added:
        task = request.app.state.sync_task
        if task is None or task.done():
            request.app.state.sync_task = asyncio.create_task(sync_mgr.sync_once(limit=30))

    return JSONResponse({
        "ok": True,
        "importedCount": len(added),
        "feeds": imported_list,
        "syncStatus": sync_mgr.get_status(),
    })


async def api_opml_export(request: Request) -> Response:
    database: db_mod.Database = request.app.state.db
    taste = _merged_taste(database)
    feeds = database.get_feeds()
    xml_out = ranking.export_opml(
        feeds,
        taste.get("importedFeeds", []),
        taste.get("mutedFeedIds", []),
    )
    return Response(
        content=xml_out,
        media_type="application/xml",
        headers={"Content-Disposition": 'attachment; filename="riffle-feeds.opml"'},
    )


async def api_status(request: Request) -> JSONResponse:
    sync_mgr: worker.SyncManager = request.app.state.sync_manager
    return JSONResponse(sync_mgr.get_status())


async def api_sync_refresh(request: Request) -> JSONResponse:
    sync_mgr: worker.SyncManager = request.app.state.sync_manager
    task = request.app.state.sync_task
    if task is None or task.done():
        request.app.state.sync_task = asyncio.create_task(sync_mgr.sync_once(limit=30))
    return JSONResponse({"ok": True, "status": sync_mgr.get_status()})


routes = [
    Route("/api/bootstrap", api_bootstrap, methods=["GET"]),
    Route("/api/deck", api_deck, methods=["GET"]),
    Route("/api/search", api_search, methods=["GET"]),
    Route("/api/articles/{article_id}", api_article_detail, methods=["GET"]),
    Route("/api/events", api_events, methods=["POST"]),
    Route("/api/taste", api_put_taste, methods=["PUT"]),
    Route("/api/saved", api_saved, methods=["GET"]),
    Route("/api/opml/import", api_opml_import, methods=["POST"]),
    Route("/api/opml/export", api_opml_export, methods=["GET"]),
    Route("/api/status", api_status, methods=["GET"]),
    Route("/api/sync/refresh", api_sync_refresh, methods=["POST"]),
    Route("/api/refresh", api_sync_refresh, methods=["POST"]),
    Mount("/", app=StaticFiles(directory=str(WEB_DIR), html=True), name="web"),
]

app = Starlette(
    routes=routes,
    lifespan=lifespan,
    middleware=[Middleware(SecurityHeadersMiddleware), Middleware(ApiGuardMiddleware)],
)
