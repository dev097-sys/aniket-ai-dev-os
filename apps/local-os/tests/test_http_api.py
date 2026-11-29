"""End-to-end HTTP API tests against an ephemeral local server."""

from __future__ import annotations

import http.client
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest

from local_os.config import Config
from local_os.server import create_runtime


class HttpApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.config = Config(
            host="127.0.0.1",
            port=0,
            db_path=Path(self.tmpdir.name) / "api.sqlite3",
            web_dir=Path(__file__).resolve().parent.parent / "web",
            app_password="test-owner-password-123",
        )
        self.runtime = create_runtime(self.config)
        self.host, self.port = self.runtime.address
        self.server_thread = threading.Thread(
            target=self.runtime.http_server.serve_forever,
            daemon=True,
        )
        self.server_thread.start()
        self.origin = f"http://{self.host}:{self.port}"

    def tearDown(self) -> None:
        self.runtime.shutdown()
        self.server_thread.join(timeout=2.0)
        self.tmpdir.cleanup()

    def _request(
        self,
        method: str,
        path: str,
        *,
        body: dict | None = None,
        cookie: str | None = None,
        origin: str | None = None,
    ) -> tuple[int, http.client.HTTPResponse, str]:
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        headers: dict[str, str] = {}
        payload: bytes | None = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if cookie:
            headers["Cookie"] = cookie
        if origin is not None:
            headers["Origin"] = origin
        conn.request(method, path, body=payload, headers=headers)
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8")
        conn.close()
        return resp.status, resp, raw

    def test_health_and_static_assets_are_public(self) -> None:
        status, _, raw = self._request("GET", "/api/health")
        self.assertEqual(status, 200)
        data = json.loads(raw)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["mode"], "local-python")

        for asset in ("/", "/style.css", "/app.js"):
            st, _, _ = self._request("GET", asset)
            self.assertEqual(st, 200)

    def test_private_routes_require_session_and_same_origin(self) -> None:
        for path in ("/api/me", "/api/tasks", "/api/approvals"):
            status, _, _ = self._request("GET", path)
            self.assertEqual(status, 401)

        # Cross-origin login rejected
        status, _, raw = self._request(
            "POST",
            "/api/login",
            body={"password": self.config.app_password},
            origin="https://evil.example",
        )
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(raw)["error"], "ORIGIN_REJECTED")

    def test_full_auth_task_approval_and_logout_flow(self) -> None:
        # Login
        status, resp, raw = self._request(
            "POST",
            "/api/login",
            body={"password": self.config.app_password},
            origin=self.origin,
        )
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(raw)["authenticated"])
        set_cookie = resp.getheader("Set-Cookie")
        self.assertIsNotNone(set_cookie)
        self.assertIn("HttpOnly", set_cookie)
        self.assertIn("SameSite=Strict", set_cookie)
        cookie_pair = set_cookie.split(";", 1)[0]

        # Reject forbidden client-supplied lifecycle fields
        bad_status, _, bad_raw = self._request(
            "POST",
            "/api/tasks",
            body={"title": "Spoof", "prompt": "Bypass", "status": "COMPLETED"},
            cookie=cookie_pair,
            origin=self.origin,
        )
        self.assertEqual(bad_status, 400)
        self.assertEqual(json.loads(bad_raw)["error"], "FORBIDDEN_TASK_FIELDS")

        # Create real task and wait for deterministic worker completion
        create_status, _, create_raw = self._request(
            "POST",
            "/api/tasks",
            body={"title": "Audit test task", "prompt": "Verify worker lifecycle", "priority": 2},
            cookie=cookie_pair,
            origin=self.origin,
        )
        self.assertEqual(create_status, 202)
        task_id = json.loads(create_raw)["task"]["id"]

        task_data = None
        for _ in range(30):
            st, _, detail_raw = self._request("GET", f"/api/tasks/{task_id}", cookie=cookie_pair)
            self.assertEqual(st, 200)
            task_data = json.loads(detail_raw)["task"]
            if task_data["status"] == "COMPLETED":
                break
            time.sleep(0.05)

        self.assertIsNotNone(task_data)
        self.assertEqual(task_data["status"], "COMPLETED")
        self.assertEqual(task_data["model_provider"], "local-stub")
        self.assertGreaterEqual(len(task_data["events"]), 2)

        # Create a pending approval through PermissionManager and approve it via HTTP
        decision = self.runtime.context.permissions.evaluate_action(
            task_id=task_id,
            action_type="publish_note",
            category="EXTERNAL_WRITE",
            summary="Mock external publish",
        )
        self.assertEqual(decision.status, "PENDING_APPROVAL")

        appr_status, _, appr_raw = self._request(
            "POST",
            f"/api/approvals/{decision.approval_id}",
            body={"decision": "APPROVE", "note": "Looks safe"},
            cookie=cookie_pair,
            origin=self.origin,
        )
        self.assertEqual(appr_status, 200)
        self.assertEqual(json.loads(appr_raw)["status"], "APPROVED")

        # Unknown API route returns 404 when authenticated
        nf_status, _, _ = self._request("GET", "/api/does-not-exist", cookie=cookie_pair)
        self.assertEqual(nf_status, 404)

        # Logout invalidates session
        lo_status, _, _ = self._request("POST", "/api/logout", cookie=cookie_pair, origin=self.origin)
        self.assertEqual(lo_status, 200)
        after_status, _, _ = self._request("GET", "/api/tasks", cookie=cookie_pair)
        self.assertEqual(after_status, 401)


if __name__ == "__main__":
    unittest.main()
