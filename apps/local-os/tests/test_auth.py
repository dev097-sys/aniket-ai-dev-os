"""Tests for session hashing, login rate limiting, cookies, and same-origin checks."""

from __future__ import annotations

from pathlib import Path
import tempfile
import unittest

from local_os.auth import (
    build_session_cookie,
    clear_login_attempts,
    compute_ip_hmac,
    create_session,
    delete_session,
    extract_cookie_token,
    is_rate_limited,
    is_same_origin,
    record_failed_login,
    validate_session,
    verify_password,
)
from local_os.database import Database


class AuthTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db = Database(Path(self.tmpdir.name) / "auth.sqlite3")
        self.db.init_schema()

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def test_password_verification(self) -> None:
        self.assertTrue(verify_password("super-secret-pass", "super-secret-pass"))
        self.assertFalse(verify_password("super-secret-pass", "wrong-pass"))
        self.assertFalse(verify_password("", ""))

    def test_session_stores_hash_only_and_expires(self) -> None:
        raw_token, expires_at = create_session(self.db, now=1_000, ttl_seconds=60)
        self.assertEqual(expires_at, 1_060)

        with self.db.connect() as conn:
            row = conn.execute("SELECT token_hash FROM sessions").fetchone()
            self.assertIsNotNone(row)
            self.assertNotEqual(row["token_hash"], raw_token)
            self.assertEqual(len(row["token_hash"]), 64)

        self.assertIsNotNone(validate_session(self.db, raw_token, now=1_059))
        self.assertIsNone(validate_session(self.db, raw_token, now=1_060))

    def test_delete_session_invalidates_token(self) -> None:
        raw_token, _ = create_session(self.db, now=1_000, ttl_seconds=600)
        self.assertIsNotNone(validate_session(self.db, raw_token, now=1_010))
        delete_session(self.db, raw_token)
        self.assertIsNone(validate_session(self.db, raw_token, now=1_010))

    def test_login_rate_limiting_uses_hmac_not_raw_ip(self) -> None:
        client_ip = "203.0.113.42"
        ip_hash = compute_ip_hmac(client_ip, "owner-secret")
        self.assertNotIn(client_ip, ip_hash)

        for _ in range(4):
            record_failed_login(self.db, ip_hash, now=2_000, window_seconds=300)
            self.assertFalse(is_rate_limited(self.db, ip_hash, now=2_005, window_seconds=300, max_attempts=5))

        record_failed_login(self.db, ip_hash, now=2_010, window_seconds=300)
        self.assertTrue(is_rate_limited(self.db, ip_hash, now=2_020, window_seconds=300, max_attempts=5))
        # Window expiration clears block
        self.assertFalse(is_rate_limited(self.db, ip_hash, now=2_301, window_seconds=300, max_attempts=5))

        clear_login_attempts(self.db, ip_hash)
        self.assertFalse(is_rate_limited(self.db, ip_hash, now=2_020, window_seconds=300, max_attempts=5))

    def test_same_origin_and_proxy_headers(self) -> None:
        self.assertTrue(is_same_origin({"Host": "127.0.0.1:8765", "Origin": "http://127.0.0.1:8765"}))
        self.assertTrue(
            is_same_origin(
                {
                    "Host": "127.0.0.1:8765",
                    "X-Forwarded-Host": "8765-cs-demo.cloudshell.dev",
                    "X-Forwarded-Proto": "https",
                    "Origin": "https://8765-cs-demo.cloudshell.dev",
                }
            )
        )
        self.assertFalse(is_same_origin({"Host": "127.0.0.1:8765"}))
        self.assertFalse(is_same_origin({"Host": "127.0.0.1:8765", "Origin": "https://evil.example"}))

    def test_cookie_building_and_extraction(self) -> None:
        cookie = build_session_cookie("tok123", 300, secure=True)
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Strict", cookie)
        self.assertIn("Secure", cookie)
        self.assertEqual(extract_cookie_token("aniket_pos_session=tok123; other=1"), "tok123")


if __name__ == "__main__":
    unittest.main()
