"""Configuration paths, HTTP identity, and SSRF URL safety guards."""

from __future__ import annotations

import asyncio
import ipaddress
import os
import socket
from pathlib import Path
from urllib.parse import urlparse

import httpcore
import httpx

DATA_DIR = Path(os.environ.get("RIFFLE_DATA_DIR") or (Path(__file__).resolve().parent.parent / "data"))
DB_PATH = DATA_DIR / "riffle.db"
SEED_PATH = Path(__file__).parent / "seed_feeds.json"
SEED_PACKS_PATH = Path(__file__).parent / "seed_packs.json"
USER_AGENT = "Riffle/1.0 (+https://github.com/KipshidzeNikoloz/riffle)"

_BLOCKED_HOSTNAMES = frozenset({
    "localhost",
    "localhost.localdomain",
    "ip6-localhost",
    "ip6-loopback",
    "0.0.0.0",
})
_BLOCKED_SUFFIXES = (".localhost", ".local", ".internal", ".arpa")

# Test-injectable DNS resolver hook.
_resolve_host = socket.getaddrinfo


def _is_public_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Return True only if ip_obj is a globally routable public address."""
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        return _is_public_ip(ip_obj.ipv4_mapped)
    return bool(
        ip_obj.is_global
        and not ip_obj.is_private
        and not ip_obj.is_loopback
        and not ip_obj.is_link_local
        and not ip_obj.is_multicast
        and not ip_obj.is_reserved
        and not ip_obj.is_unspecified
    )


def _parse_ip_literal(hostname: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    """Parse standard or legacy numeric IPv4/IPv6 literals, returning None for domains."""
    try:
        return ipaddress.ip_address(hostname)
    except ValueError:
        pass
    # Catch integer/octal/shorthand IPv4 forms such as 2130706433 or 127.1
    try:
        packed = socket.inet_aton(hostname)
        return ipaddress.IPv4Address(packed)
    except OSError:
        return None


def clean_http_url(raw: object) -> str | None:
    """Return a trimmed HTTP(S) URL that is syntactically valid without DNS checks."""
    if not isinstance(raw, str) or any(ord(ch) < 32 for ch in raw):
        return None
    candidate = raw.strip()
    if not candidate or len(candidate) > 2048:
        return None
    try:
        parsed = urlparse(candidate)
    except ValueError:
        return None
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        return None
    if "@" in parsed.netloc or parsed.username or parsed.password:
        return None
    return candidate


def is_public_http_url_syntax(url: str) -> bool:
    """Validate URL shape and reject obvious localhost/private hosts without DNS."""
    candidate = clean_http_url(url)
    if candidate is None:
        return False
    parsed = urlparse(candidate)
    hostname = (parsed.hostname or "").strip().rstrip(".").lower()
    if not hostname or "%" in hostname:
        return False

    if hostname in _BLOCKED_HOSTNAMES or hostname.endswith(_BLOCKED_SUFFIXES):
        return False

    ip_literal = _parse_ip_literal(hostname)
    if ip_literal is not None:
        return _is_public_ip(ip_literal)

    # Require at least one dot for non-IP hostnames to block single-label internal hosts
    if "." not in hostname:
        return False
    return True


def clean_public_http_url(raw: object) -> str | None:
    """Return a trimmed public HTTP(S) URL when it passes syntax validation."""
    candidate = clean_http_url(raw)
    return candidate if candidate and is_public_http_url_syntax(candidate) else None


def is_safe_public_url(url: str) -> bool:
    """Validate that url is an HTTP(S) URL targeting a public, non-internal host."""
    if not is_public_http_url_syntax(url):
        return False
    hostname = (urlparse(url.strip()).hostname or "").strip().rstrip(".").lower()
    if _parse_ip_literal(hostname) is not None:
        return True
    try:
        _resolve_public_host_ips(hostname)
    except (OSError, ValueError):
        # Fail closed on DNS errors/empty answers instead of trusting unverified hosts.
        return False
    return True


def _resolve_public_host_ips(hostname: str) -> list[str]:
    """Resolve hostname via the hook and return deduped IPs, requiring all to be public."""
    try:
        try:
            addr_info = _resolve_host(hostname, None, type=socket.SOCK_STREAM)
        except TypeError:
            addr_info = _resolve_host(hostname)
    except OSError as exc:
        raise ValueError(f"DNS resolution failed for {hostname}") from exc
    if not addr_info:
        raise ValueError(f"DNS resolution returned no addresses for {hostname}")

    ips: list[str] = []
    for entry in addr_info:
        try:
            sockaddr = entry[4]
            raw_ip = str(sockaddr[0]).split("%", 1)[0]
        except (IndexError, TypeError) as exc:
            raise ValueError(f"Malformed DNS answer for {hostname}") from exc
        try:
            resolved_ip = ipaddress.ip_address(raw_ip)
        except ValueError as exc:
            raise ValueError(f"Invalid resolved address for {hostname}") from exc
        if not _is_public_ip(resolved_ip):
            raise ValueError(f"Host {hostname} resolves to a non-public address")
        if raw_ip not in ips:
            ips.append(raw_ip)
    return ips


def resolve_public_host(host: str) -> list[str]:
    """Validate a hostname or IP literal and return public IP(s) to connect to."""
    hostname = str(host or "").strip().strip("[]").rstrip(".").lower()
    if not hostname or "%" in hostname:
        raise ValueError("Invalid hostname")
    if hostname in _BLOCKED_HOSTNAMES or hostname.endswith(_BLOCKED_SUFFIXES):
        raise ValueError(f"Blocked hostname: {hostname}")

    ip_literal = _parse_ip_literal(hostname)
    if ip_literal is not None:
        if not _is_public_ip(ip_literal):
            raise ValueError(f"Blocked IP address: {hostname}")
        return [str(ip_literal)]

    if "." not in hostname:
        raise ValueError(f"Blocked single-label hostname: {hostname}")
    return _resolve_public_host_ips(hostname)


class SSRFAsyncNetworkBackend(httpcore.AsyncNetworkBackend):
    """httpcore network backend that validates DNS answers and connects to the pinned IP."""

    def __init__(self, backend: httpcore.AsyncNetworkBackend | None = None) -> None:
        self._backend = backend or httpcore.AnyIOBackend()

    async def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options=None,
    ) -> httpcore.AsyncNetworkStream:
        try:
            ips = await asyncio.to_thread(resolve_public_host, host)
        except (OSError, ValueError) as exc:
            raise httpcore.ConnectError(f"Blocked or unresolvable host {host}: {exc}") from exc

        last_error: Exception | None = None
        for ip in ips:
            try:
                return await self._backend.connect_tcp(
                    ip,
                    port,
                    timeout=timeout,
                    local_address=local_address,
                    socket_options=socket_options,
                )
            except Exception as exc:
                last_error = exc
        if last_error is not None:
            raise last_error
        raise httpcore.ConnectError(f"No public addresses available for {host}")

    async def connect_unix_socket(
        self,
        path: str,
        timeout: float | None = None,
        socket_options=None,
    ) -> httpcore.AsyncNetworkStream:
        raise httpcore.ConnectError("Unix socket connections are not permitted")

    async def sleep(self, seconds: float) -> None:
        await self._backend.sleep(seconds)


def create_ssrf_safe_transport() -> httpx.AsyncHTTPTransport:
    """Build an httpx async transport whose connections are DNS-pinned and public-IP checked."""
    transport = httpx.AsyncHTTPTransport(trust_env=False)
    # Swapping the pool's network backend keeps TLS SNI on the original host while connect_tcp pins the IP.
    transport._pool._network_backend = SSRFAsyncNetworkBackend()
    return transport
