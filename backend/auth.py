"""Password hashing and session token helpers for Riffle."""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
from datetime import datetime, timedelta, timezone

SESSION_COOKIE = "riffle_session"
SESSION_TTL_DAYS = 30
SESSION_TTL_SECONDS = SESSION_TTL_DAYS * 24 * 60 * 60
MIN_PASSWORD_LENGTH = 8
MAX_PASSWORD_LENGTH = 128
_USERNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{2,32}$")
_SCRYPT_N = 2**15
_SCRYPT_MAXMEM = 64 * 1024 * 1024
_SCRYPT_R = 8
_SCRYPT_P = 1
_DKLEN = 32


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def utc_now_iso() -> str:
    return _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")


def session_expiry_iso(days: int = SESSION_TTL_DAYS) -> str:
    return (_utc_now() + timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")


def normalize_username(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    username = raw.strip()
    if not _USERNAME_RE.fullmatch(username):
        return None
    return username.lower()


def validate_password(password: object) -> bool:
    return (
        isinstance(password, str)
        and MIN_PASSWORD_LENGTH <= len(password) <= MAX_PASSWORD_LENGTH
    )


def _b64encode(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def _b64decode(raw: str) -> bytes:
    return base64.b64decode(raw.encode("ascii"), validate=True)


def hash_password(password: str) -> str:
    if not isinstance(password, str) or len(password) > MAX_PASSWORD_LENGTH:
        raise ValueError("Password exceeds maximum length")
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=_SCRYPT_N,
        r=_SCRYPT_R,
        p=_SCRYPT_P,
        maxmem=_SCRYPT_MAXMEM,
        dklen=_DKLEN,
    )
    return f"scrypt${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}${_b64encode(salt)}${_b64encode(digest)}"


def verify_password(password: object, stored_hash: object) -> bool:
    if (
        not isinstance(password, str)
        or not isinstance(stored_hash, str)
        or len(password) > MAX_PASSWORD_LENGTH
    ):
        return False
    try:
        scheme, n_raw, r_raw, p_raw, salt_raw, digest_raw = stored_hash.split("$")
        if scheme != "scrypt":
            return False
        n, r, p = int(n_raw), int(r_raw), int(p_raw)
        if n <= 0 or r <= 0 or p <= 0:
            return False
        salt = _b64decode(salt_raw)
        expected = _b64decode(digest_raw)
        actual = hashlib.scrypt(
            password.encode("utf-8"),
            salt=salt,
            n=n,
            r=r,
            p=p,
            maxmem=_SCRYPT_MAXMEM,
            dklen=len(expected),
        )
        return hmac.compare_digest(actual, expected)
    except (ValueError, TypeError):
        return False


def new_session_token() -> str:
    return secrets.token_urlsafe(32)


def hash_session_token(token: str) -> str:
    return hashlib.sha256(str(token).encode("utf-8")).hexdigest()
