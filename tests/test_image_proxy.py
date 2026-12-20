import asyncio

import httpx
import pytest
from starlette.testclient import TestClient

from backend import app as app_mod, images, images as image_mod


def _configure(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_DISABLE_STARTUP_SYNC", "1")
    monkeypatch.setattr(app_mod.config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(app_mod.config, "DB_PATH", tmp_path / "riffle.db")


def _setup_admin(client):
    headers = {"Origin": "http://testserver", "Content-Type": "application/json"}
    assert (
        client.post(
            "/api/auth/setup",
            json={"username": "admin", "password": "test-password-123"},
            headers=headers,
        ).status_code
        == 200
    )
    return headers


def test_image_proxy_api_auth_cache_errors_media_and_csp(tmp_path, monkeypatch):
    _configure(tmp_path, monkeypatch)
    with TestClient(app_mod.app) as client:
        assert client.get("/api/image", params={"url": "https://images.example/pic.png"}).status_code == 401
        headers = _setup_admin(client)
        assert client.get("/api/image").status_code == 400
        assert client.get("/api/image", params={"url": "  "}).status_code == 400
        assert client.get("/api/image", params={"url": "https://x.example/" + "a" * 2100}).status_code == 400
        assert client.get("/api/image", params={"url": "http://127.0.0.1/pic.png"}).status_code == 400

        calls = []

        async def fake_fetch(url, **kwargs):
            calls.append(url)
            return b"\x89PNG\r\n\x1a\nfake", "image/png"

        monkeypatch.setattr(image_mod, "fetch_image", fake_fetch)
        image_url = "https://images.example/pic.png"
        first = client.get("/api/image", params={"url": image_url})
        assert first.status_code == 200
        assert first.content.startswith(b"\x89PNG")
        assert first.headers["content-type"].startswith("image/png")
        assert first.headers["x-content-type-options"] == "nosniff"
        assert "private" in first.headers["cache-control"]
        assert "max-age=86400" in first.headers["cache-control"]
        second = client.get("/api/image", params={"url": image_url})
        assert second.status_code == 200
        assert calls == [image_url]

        # API responses emit proxiedUrl for hero and block images.
        database = app_mod.app.state.db
        feed = database.get_feeds()[0]
        database.upsert_article(
            {
                "id": "art-image-media",
                "feedId": feed["id"],
                "externalId": "art-image-media",
                "canonicalUrl": "https://example.org/art-image-media",
                "title": "Image Rich Article",
                "author": "Author",
                "publishedAt": "2026-12-16T10:00:00Z",
                "wordCount": 200,
                "estimatedReadMinutes": 2,
                "topics": feed["topics"],
                "isEvergreen": True,
                "heroImage": {"url": "https://images.example/hero.jpg", "alt": "Hero"},
                "blocks": [
                    {"type": "image", "url": "https://images.example/body.png", "alt": "Body"}
                ],
                "readerHtml": '<p>Text</p><img src="https://images.example/inline.png" alt="Inline">',
            }
        )
        detail = client.get("/api/articles/art-image-media").json()
        assert detail["heroImage"]["proxiedUrl"] == "/api/image?url=https%3A%2F%2Fimages.example%2Fhero.jpg"
        assert detail["blocks"][0]["proxiedUrl"] == "/api/image?url=https%3A%2F%2Fimages.example%2Fbody.png"
        deck = client.get("/api/deck?mode=for-you").json()
        deck_hit = next(item for item in deck["items"] if item["id"] == "art-image-media")
        assert deck_hit["heroImage"]["proxiedUrl"].startswith("/api/image?url=")

        assert app_mod._proxied_media_url("data:image/png;base64,abc") == "data:image/png;base64,abc"
        assert app_mod._proxied_media_url("data:image/webp;base64,UklGRh4AAABXRUJQ") is not None
        assert app_mod._proxied_media_url("data:image/svg+xml,%3Csvg%3E%3C/svg%3E") is None
        assert app_mod._proxied_media_url("data:image/svg+xml,<svg/>") is None
        assert app_mod._proxied_media_url("data:text/html,<script>alert(1)</script>") is None
        assert app_mod._proxied_media_url("/api/image?url=x") == "/api/image?url=x"
        assert app_mod._proxied_media_url("//evil.example/pic.png") is None
        assert app_mod._proxied_media_url("/\\evil.example/pic.png") is None
        assert app_mod._proxied_media_url("javascript:alert(1)") is None

        page = client.get("/")
        assert page.status_code == 200
        csp = page.headers.get("content-security-policy", "")
        assert "img-src 'self' data:" in csp
        assert "https:" not in csp.split("img-src", 1)[1].split(";", 1)[0]

        # Image cache evicts cleanly.
        cache = image_mod.ImageCache(max_items=2, max_bytes=1024)
        cache.set("a", b"1" * 10, "image/png")
        cache.set("b", b"2" * 10, "image/png")
        assert cache.get("a") is not None
        cache.set("c", b"3" * 10, "image/png")
        assert cache.get("b") is None
        assert cache.get("a") is not None


def test_fetch_image_guardrails_with_mock_transport(monkeypatch):
    def allow(url):
        return url.startswith(("https://allowed.example/", "http://allowed.example/"))

    monkeypatch.setattr(images.config, "is_safe_public_url", allow)

    avif_mif1 = b"\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1avif"
    avif_msf1 = b"\x00\x00\x00\x18ftypmsf1\x00\x00\x00\x00msf1avif"
    avif_major = b"\x00\x00\x00\x18ftypavif\x00\x00\x00\x00avifmif1"
    heic_bytes = b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic"
    heic_variants = [
        b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic",
        b"\x00\x00\x00\x18ftypheix\x00\x00\x00\x00mif1heix",
        b"\x00\x00\x00\x18ftyphevc\x00\x00\x00\x00mif1hevc",
        b"\x00\x00\x00\x18ftyphevx\x00\x00\x00\x00mif1hevx",
    ]
    ico_bytes = b"\x00\x00\x01\x00\x01\x00\x01\x01\x00\x00\x01\x00\x18\x00\x30\x00\x00\x00\x16\x00\x00\x00"

    def run(handler, url="https://allowed.example/pic.png", max_bytes=None, deadline=None):
        transport = httpx.MockTransport(handler)
        return asyncio.run(
            images.fetch_image(
                url, transport=transport, max_bytes=max_bytes, deadline_seconds=deadline
            )
        )

    def ok_handler(request):
        if request.url.path == "/redirect":
            return httpx.Response(302, headers={"location": "/final"})
        if request.url.path == "/downgrade":
            return httpx.Response(302, headers={"location": "http://allowed.example/pic.png"})
        if request.url.path == "/redirect-bad":
            return httpx.Response(302, headers={"location": "http://127.0.0.1/secret.png"})
        if request.url.path == "/redirect-missing":
            return httpx.Response(302)
        if request.url.path == "/avif-mif1":
            return httpx.Response(
                200, headers={"content-type": "image/avif"}, content=avif_mif1
            )
        if request.url.path == "/avif-msf1":
            return httpx.Response(
                200, headers={"content-type": "application/octet-stream"}, content=avif_msf1
            )
        if request.url.path == "/avif-major":
            return httpx.Response(
                200, headers={"content-type": "image/avif"}, content=avif_major
            )
        if request.url.path == "/heic":
            return httpx.Response(
                200, headers={"content-type": "image/avif"}, content=heic_bytes
            )
        if request.url.path == "/ico":
            return httpx.Response(
                200, headers={"content-type": "image/x-icon"}, content=ico_bytes
            )
        if request.url.path == "/missing":
            return httpx.Response(404, content=b"nope")
        if request.url.path == "/html":
            return httpx.Response(200, headers={"content-type": "text/html"}, content=b"<html>")
        if request.url.path == "/svg":
            return httpx.Response(200, headers={"content-type": "image/svg+xml"}, content=b"<svg/>")
        if request.url.path == "/empty":
            return httpx.Response(200, headers={"content-type": "image/png"}, content=b"")
        if request.url.path == "/fake-png":
            return httpx.Response(
                200, headers={"content-type": "image/png"}, content=b"not really a png"
            )
        if request.url.path == "/missing-type":
            return httpx.Response(200, content=b"\x89PNG\r\n\x1a\nPNGDATA")
        if request.url.path == "/octet-type":
            return httpx.Response(
                200,
                headers={"content-type": "application/octet-stream"},
                content=b"\xff\xd8\xffJPEGDATA",
            )
        if request.url.path == "/octet-fake":
            return httpx.Response(
                200,
                headers={"content-type": "application/octet-stream"},
                content=b"not an image",
            )
        return httpx.Response(
            200,
            headers={"content-type": "image/png; charset=binary"},
            content=b"\x89PNG\r\n\x1a\nPNGDATA",
        )

    data, ctype = run(ok_handler)
    assert data == b"\x89PNG\r\n\x1a\nPNGDATA"
    assert ctype == "image/png"

    sniffed_png, sniffed_ctype = run(ok_handler, url="https://allowed.example/missing-type")
    assert sniffed_png == b"\x89PNG\r\n\x1a\nPNGDATA"
    assert sniffed_ctype == "image/png"
    sniffed_jpg, sniffed_jpg_ctype = run(ok_handler, url="https://allowed.example/octet-type")
    assert sniffed_jpg == b"\xff\xd8\xffJPEGDATA"
    assert sniffed_jpg_ctype == "image/jpeg"

    for path in ("/avif-mif1", "/avif-msf1", "/avif-major"):
        avif_data, avif_ctype = run(ok_handler, url=f"https://allowed.example{path}")
        assert avif_ctype == "image/avif"
        assert avif_data.startswith(b"\x00\x00\x00\x18ftyp")
    for data in heic_variants:
        assert images._is_avif_ftyp(data) is False
        assert images._sniff_image_type(data) is None
        assert images._sniff_icon_type(data) is None

    redirected, _ = run(ok_handler, url="https://allowed.example/redirect")
    assert redirected == b"\x89PNG\r\n\x1a\nPNGDATA"

    with pytest.raises(images.ImageProxyError) as exc:
        run(ok_handler, url="https://blocked.example/pic.png")
    assert exc.value.status_code == 400

    with pytest.raises(images.ImageProxyError) as exc:
        run(ok_handler, url="https://allowed.example/redirect-bad")
    assert exc.value.status_code == 400

    with pytest.raises(images.ImageProxyError) as exc:
        run(ok_handler, url="https://allowed.example/downgrade")
    assert exc.value.status_code == 400
    assert "downgrade" in exc.value.message

    with pytest.raises(images.ImageProxyError) as exc:
        run(ok_handler, url="https://allowed.example/redirect-missing")
    assert exc.value.status_code == 502

    for path, expected in (
        ("/missing", 502),
        ("/html", 415),
        ("/svg", 415),
        ("/empty", 502),
        ("/fake-png", 415),
        ("/octet-fake", 415),
        ("/heic", 415),
    ):
        with pytest.raises(images.ImageProxyError) as exc:
            run(ok_handler, url=f"https://allowed.example{path}")
        assert exc.value.status_code == expected, path

    with pytest.raises(images.ImageProxyError) as exc:
        run(ok_handler, max_bytes=3)
    assert exc.value.status_code == 413

    # Icons accept ICO bytes capped at 256 KB and reject mismatched/SVG payloads.
    def icon_run(path, max_bytes=None):
        transport = httpx.MockTransport(ok_handler)
        return asyncio.run(
            images.fetch_icon(
                f"https://allowed.example{path}", transport=transport, max_bytes=max_bytes
            )
        )

    icon_data, icon_ctype = icon_run("/ico")
    assert icon_data == ico_bytes
    assert icon_ctype == "image/x-icon"
    with pytest.raises(images.ImageProxyError) as exc:
        icon_run("/ico", max_bytes=4)
    assert exc.value.status_code == 413
    with pytest.raises(images.ImageProxyError) as exc:
        icon_run("/svg")
    assert exc.value.status_code == 415
    with pytest.raises(images.ImageProxyError) as exc:
        icon_run("/downgrade")
    assert exc.value.status_code == 400


def test_fetch_image_deadline_closes_slow_drip_stream(monkeypatch):
    monkeypatch.setattr(images.config, "is_safe_public_url", lambda url: True)
    streams = []

    class SlowStream(httpx.AsyncByteStream):
        def __init__(self):
            self.closed = False

        async def __aiter__(self):
            yield b"\x89PNG\r\n\x1a\n"
            await asyncio.sleep(5)
            yield b"never"

        async def aclose(self):
            self.closed = True

    def handler(request):
        stream = SlowStream()
        streams.append(stream)
        return httpx.Response(
            200, headers={"content-type": "image/png"}, stream=stream
        )

    async def main():
        with pytest.raises(images.ImageProxyError) as exc:
            await images.fetch_image(
                "https://allowed.example/slow.png",
                transport=httpx.MockTransport(handler),
                deadline_seconds=0.05,
            )
        assert exc.value.status_code == 504
        assert "timed out" in exc.value.message
        assert streams and streams[0].closed is True

    asyncio.run(main())


def test_image_shared_deadline_releases_semaphore_and_returns_504(monkeypatch):
    from types import SimpleNamespace

    state = SimpleNamespace(image_semaphore=asyncio.Semaphore(1), image_inflight={})
    request = SimpleNamespace(app=SimpleNamespace(state=state))
    monkeypatch.setattr(image_mod, "IMAGE_DEADLINE_SECONDS", 0.05)

    async def slow_fetch(url, **kwargs):
        await asyncio.sleep(1)
        return b"\x89PNG\r\n\x1a\n", "image/png"

    monkeypatch.setattr(image_mod, "fetch_image", slow_fetch)

    async def main():
        with pytest.raises(image_mod.ImageProxyError) as exc:
            await app_mod._fetch_image_shared(request, "https://images.example/slow.png")
        assert exc.value.status_code == 504
        assert state.image_inflight == {}
        # Permit must be released after timeout so other URLs still fetch.
        async def fast_fetch(url, **kwargs):
            return b"\x89PNG\r\n\x1a\nFAST", "image/png"

        monkeypatch.setattr(image_mod, "fetch_image", fast_fetch)
        data, ctype = await app_mod._fetch_image_shared(
            request, "https://images.example/fast.png"
        )
        assert data == b"\x89PNG\r\n\x1a\nFAST"
        assert ctype == "image/png"

    asyncio.run(main())


def test_image_proxy_singleflight_and_semaphore(monkeypatch):
    from types import SimpleNamespace

    png = b"\x89PNG\r\n\x1a\nDATA"
    state = SimpleNamespace(image_semaphore=asyncio.Semaphore(2), image_inflight={})
    request = SimpleNamespace(app=SimpleNamespace(state=state))

    async def main():
        calls = []

        async def fake_fetch(url, **kwargs):
            calls.append(url)
            await asyncio.sleep(0.02)
            return png, "image/png"

        monkeypatch.setattr(image_mod, "fetch_image", fake_fetch)
        shared = await asyncio.gather(
            *(
                app_mod._fetch_image_shared(request, "https://images.example/same.png")
                for _ in range(5)
            )
        )
        assert shared == [(png, "image/png")] * 5
        assert calls == ["https://images.example/same.png"]

        calls.clear()
        active = {"count": 0, "max": 0}

        async def tracked_fetch(url, **kwargs):
            calls.append(url)
            active["count"] += 1
            active["max"] = max(active["max"], active["count"])
            await asyncio.sleep(0.02)
            active["count"] -= 1
            return png, "image/png"

        monkeypatch.setattr(image_mod, "fetch_image", tracked_fetch)
        await asyncio.gather(
            *(
                app_mod._fetch_image_shared(request, f"https://images.example/{i}.png")
                for i in range(6)
            )
        )
        assert len(calls) == 6
        assert active["max"] <= 2

    asyncio.run(main())
