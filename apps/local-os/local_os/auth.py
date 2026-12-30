"""Single-owner session authentication, rate limiting, and same-origin guards."""

from __future__ import annotations

import hashlib
import hmac
from http.cookies import SimpleCookie
import secrets
import time
from typing import Mapping
from urllib.parse import urlparse

from .database import Database

SESSION_COOKIE_NAME = "aniket_pos_session"


def hash_sha256(value: str) -> str:
    """Return lowercase hexadecimal SHA-256 digest of a UTF-8 string."""
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def verify_password(expected: str, provided: str) -> bool:
    """Verify owner password using constant-time digest comparison."""
    if not expected or not provided:
        return False
    return hmac.compare_digest(hash_sha256(expected), hash_sha256(provided))


def compute_ip_hmac(client_ip: str, secret: str) -> str:
    """Compute a keyed HMAC-SHA256 of the client IP so raw IPs are never stored."""
    key = (secret or "local-fallback-rate-limit-key").encode("utf-8")
    return hmac.new(key, client_ip.encode("utf-8"), hashlib.sha256).hexdigest()


def extract_client_ip(headers: Mapping[str, str], remote_addr: str) -> str:
    """Extract client IP, preferring the first X-Forwarded-For entry if present."""
    forwarded = headers.get("X-Forwarded-For", "").strip()
    if forwarded:
        first = forwarded.split(",", 1)[0].strip()
        if first:
            return first
    return remote_addr or "unknown"


def is_https_request(headers: Mapping[str, str]) -> bool:
    """Detect whether the request arrived via HTTPS (directly or via proxy)."""
    proto = headers.get("X-Forwarded-Proto", "").split(",", 1)[0].strip().lower()
    return proto == "https"


def is_same_origin(headers: Mapping[str, str]) -> bool:
    """Enforce a matching same-origin Origin header for state-changing browser requests."""
    raw_origin = headers.get("Origin", "").strip()
    if not raw_origin:
        return False
    parsed = urlparse(raw_origin)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False

    expected_host = (
        headers.get("X-Forwarded-Host") or headers.get("Host") or ""
    ).split(",", 1)[0].strip()
    if not expected_host or parsed.netloc != expected_host:
        return False

    forwarded_proto = headers.get("X-Forwarded-Proto", "").split(",", 1)[0].strip().lower()
    if forwarded_proto in ("http", "https") and parsed.scheme != forwarded_proto:
        return False
    return True


def extract_cookie_token(cookie_header: str) -> str | None:
    """Extract the opaque session cookie token from a Cookie header."""
    if not cookie_header:
        return None
    cookie = SimpleCookie()
    try:
        cookie.load(cookie_header)
    except Exception:
        return None
    morsel = cookie.get(SESSION_COOKIE_NAME)
    return morsel.value if morsel and morsel.value else None


def build_session_cookie(raw_token: str, max_age: int, *, secure: bool) -> str:
    """Format a bounded HttpOnly, SameSite=Strict session cookie header value."""
    parts = [
        f"{SESSION_COOKIE_NAME}={raw_token}",
        "Path=/",
        "HttpOnly",
        "SameSite=Strict",
        f"Max-Age={max(0, int(max_age))}",
    ]
    if secure:
        parts.append("Secure")
    return "; ".join(parts)


def is_rate_limited(
    db: Database,
    ip_hash: str,
    *,
    now: int | None = None,
    window_seconds: int = 300,
    max_attempts: int = 5,
) -> bool:
    """Return True if the IP hash has exceeded failed login attempts within the active window."""
    ts = int(time.time()) if now is None else now
    with db.connect() as conn:
        row = conn.execute(
            "SELECT window_started_at, attempts FROM login_attempts WHERE ip_hash = ?",
            (ip_hash,),
        ).fetchone()
    if not row:
        return False
    if ts - int(row["window_started_at"]) >= window_seconds:
        return False
    return int(row["attempts"]) >= max_attempts


def record_failed_login(
    db: Database,
    ip_hash: str,
    *,
    now: int | None = None,
    window_seconds: int = 300,
) -> None:
    """Increment or reset the failed-attempt counter for an IP hash."""
    ts = int(time.time()) if now is None else now
    with db.connect() as conn:
        row = conn.execute(
            "SELECT window_started_at, attempts FROM login_attempts WHERE ip_hash = ?",
            (ip_hash,),
        ).fetchone()
        if not row or ts - int(row["window_started_at"]) >= window_seconds:
            conn.execute(
                """
                INSERT INTO login_attempts(ip_hash, window_started_at, attempts)
                VALUES(?, ?, 1)
                ON CONFLICT(ip_hash) DO UPDATE SET
                  window_started_at = excluded.window_started_at,
                  attempts = 1
                """,
                (ip_hash, ts),
            )
        else:
            conn.execute(
                "UPDATE login_attempts SET attempts = attempts + 1 WHERE ip_hash = ?",
                (ip_hash,),
            )


def clear_login_attempts(db: Database, ip_hash: str) -> None:
    """Clear login throttling state after a successful authentication."""
    with db.connect() as conn:
        conn.execute("DELETE FROM login_attempts WHERE ip_hash = ?", (ip_hash,))


def create_session(
    db: Database,
    *,
    now: int | None = None,
    ttl_seconds: int = 86_400,
) -> tuple[str, int]:
    """Create a new opaque session token and persist only its SHA-256 hash."""
    ts = int(time.time()) if now is None else now
    raw_token = secrets.token_urlsafe(32)
    token_hash = hash_sha256(raw_token)
    session_id = secrets.token_hex(16)
    expires_at = ts + ttl_seconds
    with db.connect() as conn:
        conn.execute(
            "INSERT INTO sessions(id, token_hash, created_at, expires_at) VALUES(?, ?, ?, ?)",
            (session_id, token_hash, ts, expires_at),
        )
    return raw_token, expires_at


def validate_session(
    db: Database,
    raw_token: str | None,
    *,
    now: int | None = None,
) -> dict[str, int | str] | None:
    """Validate an opaque session token against stored hashes and expiry."""
    if not raw_token:
        return None
    ts = int(time.time()) if now is None else now
    token_hash = hash_sha256(raw_token)
    with db.connect() as conn:
        row = conn.execute(
            "SELECT id, created_at, expires_at FROM sessions WHERE token_hash = ?",
            (token_hash,),
        ).fetchone()
        if not row:
            return None
        if int(row["expires_at"]) <= ts:
            conn.execute("DELETE FROM sessions WHERE id = ?", (row["id"],))
            return None
        return {
            "id": str(row["id"]),
            "created_at": int(row["created_at"]),
            "expires_at": int(row["expires_at"]),
        }


def delete_session(db: Database, raw_token: str | None) -> None:
    """Invalidate a session by deleting its hashed record."""
    if not raw_token:
        return
    token_hash = hash_sha256(raw_token)
    with db.connect() as conn:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
