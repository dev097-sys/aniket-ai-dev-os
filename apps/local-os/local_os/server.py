"""Standard-library HTTP server, session guard, and API router."""

from __future__ import annotations

from dataclasses import dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
from pathlib import Path
import queue
import threading
import time
from typing import Any
from urllib.parse import urlparse

from .auth import (
    build_session_cookie,
    clear_login_attempts,
    compute_ip_hmac,
    create_session,
    delete_session,
    extract_client_ip,
    extract_cookie_token,
    is_https_request,
    is_rate_limited,
    is_same_origin,
    record_failed_login,
    validate_session,
    verify_password,
)
from .config import Config
from .database import Database
from .permissions import PermissionManager
from .tasks import ProviderPort, TaskService, TaskValidationError

STATIC_FILES: dict[str, str] = {
    "/": "index.html",
    "/style.css": "style.css",
    "/app.js": "app.js",
}

FORBIDDEN_CLIENT_TASK_FIELDS = frozenset(
    {
        "id",
        "status",
        "output_text",
        "output_json",
        "attempt_count",
        "lease_until",
        "model_provider",
        "model_name",
        "created_at",
        "started_at",
        "completed_at",
        "updated_at",
    }
)


@dataclass
class AppContext:
    """Shared server dependencies injected into request handlers."""

    config: Config
    db: Database
    tasks: TaskService
    permissions: PermissionManager


def _worker_loop(tasks: TaskService, task_queue: queue.Queue[str | None], stop_event: threading.Event) -> None:
    while not stop_event.is_set():
        task_id = task_queue.get()
        try:
            if task_id is None or stop_event.is_set():
                return
            tasks.run_task(task_id)
        finally:
            task_queue.task_done()


def make_handler(ctx: AppContext) -> type[BaseHTTPRequestHandler]:
    """Build a request handler class bound to an AppContext."""

    class RequestHandler(BaseHTTPRequestHandler):
        server_version = "AniketPersonalAIOS/0.1"

        def log_message(self, format: str, *args: Any) -> None:
            # Never log request bodies, passwords, cookies, or prompts.
            path_only = urlparse(self.path).path if hasattr(self, "path") else "-"
            status_code = args[1] if len(args) > 1 else "-"
            print(f"[local-os] {getattr(self, 'command', '-')} {path_only} -> {status_code}")

        def _send_json(
            self,
            status: int,
            payload: dict[str, Any],
            *,
            extra_headers: list[tuple[str, str]] | None = None,
            no_store: bool = True,
        ) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            if no_store:
                self.send_header("Cache-Control", "no-store")
            for key, value in extra_headers or []:
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)

        def _serve_static(self, filename: str) -> None:
            file_path = (ctx.config.web_dir / filename).resolve()
            web_root = ctx.config.web_dir.resolve()
            if web_root not in file_path.parents or not file_path.is_file():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "STATIC_NOT_FOUND"})
                return
            body = file_path.read_bytes()
            ctype = mimetypes.guess_type(str(file_path))[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype == "application/javascript":
                ctype = f"{ctype}; charset=utf-8"
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(body)

        def _read_json_body(self) -> dict[str, Any]:
            raw_len = self.headers.get("Content-Length", "").strip()
            try:
                length = int(raw_len)
            except ValueError as exc:
                raise ValueError("INVALID_CONTENT_LENGTH") from exc
            if length <= 0 or length > ctx.config.max_body_bytes:
                raise ValueError("INVALID_BODY_SIZE")
            raw = self.rfile.read(length)
            try:
                parsed = json.loads(raw.decode("utf-8"))
            except Exception as exc:
                raise ValueError("MALFORMED_JSON") from exc
            if not isinstance(parsed, dict):
                raise ValueError("JSON_OBJECT_REQUIRED")
            return parsed

        def _require_session(self) -> dict[str, int | str] | None:
            token = extract_cookie_token(self.headers.get("Cookie", ""))
            session = validate_session(ctx.db, token, now=int(time.time()))
            if not session:
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "AUTH_REQUIRED"})
                return None
            return session

        def _require_same_origin(self) -> bool:
            if not is_same_origin(self.headers):
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "ORIGIN_REJECTED"})
                return False
            return True

        def do_GET(self) -> None:  # noqa: N802
            route = urlparse(self.path).path

            if route in STATIC_FILES:
                self._serve_static(STATIC_FILES[route])
                return

            if route == "/api/health":
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "status": "ok",
                        "app": "ANIKET PERSONAL AI OS",
                        "mode": "local-python",
                        "time": int(time.time()),
                    },
                )
                return

            if route == "/api/me":
                token = extract_cookie_token(self.headers.get("Cookie", ""))
                session = validate_session(ctx.db, token, now=int(time.time()))
                if not session:
                    self._send_json(HTTPStatus.UNAUTHORIZED, {"authenticated": False})
                    return
                self._send_json(
                    HTTPStatus.OK,
                    {"authenticated": True, "expires_at": session["expires_at"]},
                )
                return

            if not route.startswith("/api/"):
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "NOT_FOUND"})
                return

            if not self._require_session():
                return

            if route == "/api/tasks":
                self._send_json(HTTPStatus.OK, {"tasks": ctx.tasks.list_tasks()})
                return

            if route.startswith("/api/tasks/"):
                task_id = route.removeprefix("/api/tasks/").strip("/")
                if not task_id or "/" in task_id:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "NOT_FOUND"})
                    return
                task = ctx.tasks.get_task(task_id)
                if not task:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "TASK_NOT_FOUND"})
                    return
                self._send_json(HTTPStatus.OK, {"task": task})
                return

            if route == "/api/approvals":
                self._send_json(
                    HTTPStatus.OK,
                    {"approvals": ctx.permissions.list_approvals(now=int(time.time()))},
                )
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "NOT_FOUND"})

        def do_POST(self) -> None:  # noqa: N802
            route = urlparse(self.path).path
            if not route.startswith("/api/"):
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "NOT_FOUND"})
                return

            if not self._require_same_origin():
                return

            if route == "/api/login":
                self._handle_login()
                return

            if route == "/api/logout":
                self._handle_logout()
                return

            if not self._require_session():
                return

            if route == "/api/tasks":
                self._handle_create_task()
                return

            if route.startswith("/api/tasks/") and route.endswith("/cancel"):
                task_id = route.removeprefix("/api/tasks/").removesuffix("/cancel").strip("/")
                if not task_id or "/" in task_id:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "NOT_FOUND"})
                    return
                outcome, payload = ctx.tasks.cancel_task(task_id)
                status = (
                    HTTPStatus.OK
                    if outcome == "OK"
                    else HTTPStatus.NOT_FOUND
                    if outcome == "NOT_FOUND"
                    else HTTPStatus.CONFLICT
                )
                self._send_json(status, payload)
                return

            if route.startswith("/api/approvals/"):
                approval_id = route.removeprefix("/api/approvals/").strip("/")
                if not approval_id or "/" in approval_id:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "NOT_FOUND"})
                    return
                self._handle_decide_approval(approval_id)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "NOT_FOUND"})

        def _handle_login(self) -> None:
            if not ctx.config.app_password:
                self._send_json(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    {"error": "OWNER_PASSWORD_NOT_CONFIGURED"},
                )
                return

            now = int(time.time())
            client_ip = extract_client_ip(self.headers, self.client_address[0])
            ip_hash = compute_ip_hmac(client_ip, ctx.config.app_password)

            if is_rate_limited(
                ctx.db,
                ip_hash,
                now=now,
                window_seconds=ctx.config.login_window_seconds,
                max_attempts=ctx.config.login_max_attempts,
            ):
                self._send_json(HTTPStatus.TOO_MANY_REQUESTS, {"error": "TOO_MANY_LOGIN_ATTEMPTS"})
                return

            try:
                body = self._read_json_body()
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return

            provided = body.get("password")
            if not isinstance(provided, str) or not verify_password(ctx.config.app_password, provided):
                record_failed_login(
                    ctx.db,
                    ip_hash,
                    now=now,
                    window_seconds=ctx.config.login_window_seconds,
                )
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "INVALID_CREDENTIALS"})
                return

            clear_login_attempts(ctx.db, ip_hash)
            raw_token, expires_at = create_session(
                ctx.db,
                now=now,
                ttl_seconds=ctx.config.session_ttl_seconds,
            )
            cookie = build_session_cookie(
                raw_token,
                ctx.config.session_ttl_seconds,
                secure=is_https_request(self.headers),
            )
            self._send_json(
                HTTPStatus.OK,
                {"authenticated": True, "expires_at": expires_at},
                extra_headers=[("Set-Cookie", cookie)],
            )

        def _handle_logout(self) -> None:
            token = extract_cookie_token(self.headers.get("Cookie", ""))
            delete_session(ctx.db, token)
            expired_cookie = build_session_cookie(
                "",
                0,
                secure=is_https_request(self.headers),
            )
            self._send_json(
                HTTPStatus.OK,
                {"authenticated": False},
                extra_headers=[("Set-Cookie", expired_cookie)],
            )

        def _handle_create_task(self) -> None:
            try:
                body = self._read_json_body()
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return

            if FORBIDDEN_CLIENT_TASK_FIELDS.intersection(body.keys()):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "FORBIDDEN_TASK_FIELDS"})
                return

            title = body.get("title")
            prompt = body.get("prompt")
            priority = body.get("priority", 3)
            agent_type = body.get("agent_type", "general")
            project_id = body.get("project_id")

            if not isinstance(title, str) or not isinstance(prompt, str):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "TITLE_AND_PROMPT_MUST_BE_STRINGS"})
                return
            if not isinstance(agent_type, str) or (project_id is not None and not isinstance(project_id, str)):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "INVALID_TASK_METADATA"})
                return

            try:
                created = ctx.tasks.create_task(
                    title=title,
                    prompt=prompt,
                    project_id=project_id,
                    priority=priority,
                    agent_type=agent_type,
                )
            except TaskValidationError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return

            self._send_json(HTTPStatus.ACCEPTED, {"task": created})

        def _handle_decide_approval(self, approval_id: str) -> None:
            try:
                body = self._read_json_body()
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return

            decision = body.get("decision")
            note = body.get("note", "")
            if not isinstance(decision, str) or not isinstance(note, str):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "INVALID_APPROVAL_PAYLOAD"})
                return

            outcome, payload = ctx.permissions.decide_approval(
                approval_id=approval_id,
                decision=decision,
                note=note,
            )
            status_map = {
                "OK": HTTPStatus.OK,
                "INVALID_DECISION": HTTPStatus.BAD_REQUEST,
                "NOT_FOUND": HTTPStatus.NOT_FOUND,
                "CONFLICT": HTTPStatus.CONFLICT,
            }
            self._send_json(status_map.get(outcome, HTTPStatus.BAD_REQUEST), payload)

    return RequestHandler


@dataclass
class ServerRuntime:
    """Owns the live HTTP server, background worker thread, and clean shutdown."""

    http_server: ThreadingHTTPServer
    context: AppContext
    stop_event: threading.Event
    worker_thread: threading.Thread

    @property
    def address(self) -> tuple[str, int]:
        host, port = self.http_server.server_address[:2]
        return str(host), int(port)

    def shutdown(self) -> None:
        """Stop HTTP serving and terminate the background worker cleanly."""
        self.stop_event.set()
        self.http_server.shutdown()
        self.http_server.server_close()
        self.context.tasks.task_queue.put(None)  # type: ignore[arg-type]
        self.worker_thread.join(timeout=2.0)


def create_runtime(config: Config, *, provider: ProviderPort | None = None) -> ServerRuntime:
    """Initialize SQLite schema, recover pending work, and start worker + HTTP server."""
    db = Database(config.db_path)
    db.init_schema()

    task_queue: queue.Queue[str | None] = queue.Queue()
    tasks = TaskService(
        db,
        provider=provider,
        task_queue=task_queue,  # type: ignore[arg-type]
        lease_seconds=config.task_lease_seconds,
        max_attempts=config.max_task_attempts,
    )
    permissions = PermissionManager(db, approval_ttl_seconds=config.approval_ttl_seconds)
    tasks.recover_pending_work(expire_all_running=True)

    ctx = AppContext(config=config, db=db, tasks=tasks, permissions=permissions)
    stop_event = threading.Event()
    worker_thread = threading.Thread(
        target=_worker_loop,
        args=(tasks, task_queue, stop_event),
        daemon=True,
        name="personal-os-worker",
    )
    worker_thread.start()

    ThreadingHTTPServer.allow_reuse_address = True
    http_server = ThreadingHTTPServer((config.host, config.port), make_handler(ctx))
    return ServerRuntime(
        http_server=http_server,
        context=ctx,
        stop_event=stop_event,
        worker_thread=worker_thread,
    )
