"""Portable task lifecycle, replaceable provider port, and idempotent worker."""

from __future__ import annotations

from dataclasses import dataclass
import json
import queue
import time
from typing import Any, Callable, Protocol
import uuid

from .database import Database

TASK_STATUSES: frozenset[str] = frozenset(
    {
        "CREATED",
        "QUEUED",
        "RUNNING",
        "WAITING_FOR_APPROVAL",
        "WAITING_FOR_INPUT",
        "WAITING_FOR_PROVIDER",
        "VALIDATING",
        "COMPLETED",
        "RETRY_PENDING",
        "FAILED",
        "CANCELLED",
    }
)

CANCELLABLE_STATUSES: frozenset[str] = frozenset(
    {
        "CREATED",
        "QUEUED",
        "RETRY_PENDING",
        "WAITING_FOR_APPROVAL",
        "WAITING_FOR_INPUT",
        "WAITING_FOR_PROVIDER",
    }
)

ALLOWED_AGENT_TYPES: frozenset[str] = frozenset({"general"})
MAX_TITLE_LEN = 120
MAX_PROMPT_LEN = 12_000
MAX_OUTPUT_LEN = 40_000


class ProviderUnavailableError(Exception):
    """Raised when a model provider is unconfigured or rate-limited (no paid fallback)."""


@dataclass(frozen=True)
class ProviderRequest:
    """Normalized request passed to any model provider adapter."""

    task_id: str
    agent_type: str
    prompt: str


@dataclass(frozen=True)
class ProviderResponse:
    """Normalized response returned by a provider adapter."""

    provider_id: str
    model_id: str
    text: str


class ProviderPort(Protocol):
    """Replaceable model provider interface."""

    def generate(self, request: ProviderRequest) -> ProviderResponse:
        """Generate a bounded text response for a task."""


class DeterministicStubProvider:
    """Stage 1 local worker stub with zero external AI dependencies."""

    def generate(self, request: ProviderRequest) -> ProviderResponse:
        return ProviderResponse(
            provider_id="local-stub",
            model_id="deterministic-v1",
            text=(
                "Task reached the background worker successfully. "
                "(Stage 1 deterministic local worker; no external AI provider configured.)"
            ),
        )


class TaskValidationError(ValueError):
    """Raised when client-supplied task inputs violate server constraints."""


class TaskService:
    """Owns durable task state transitions, outbox dispatch, and idempotent execution."""

    def __init__(
        self,
        db: Database,
        *,
        provider: ProviderPort | None = None,
        task_queue: queue.Queue[str] | None = None,
        dispatch_fn: Callable[[str], None] | None = None,
        lease_seconds: int = 60,
        max_attempts: int = 3,
    ) -> None:
        self.db = db
        self.provider: ProviderPort = provider or DeterministicStubProvider()
        self.task_queue = task_queue if task_queue is not None else queue.Queue()
        self.dispatch_fn = dispatch_fn or self.task_queue.put
        self.lease_seconds = lease_seconds
        self.max_attempts = max_attempts

    def create_task(
        self,
        *,
        title: str,
        prompt: str,
        project_id: str | None = None,
        priority: int = 3,
        agent_type: str = "general",
        now: int | None = None,
    ) -> dict[str, Any]:
        """Validate, persist task + event + dispatch outbox atomically, and enqueue."""
        clean_title = title.strip()
        clean_prompt = prompt.strip()
        clean_agent = (agent_type or "general").strip()

        if not clean_title or len(clean_title) > MAX_TITLE_LEN:
            raise TaskValidationError("TITLE_INVALID")
        if not clean_prompt or len(clean_prompt) > MAX_PROMPT_LEN:
            raise TaskValidationError("PROMPT_INVALID")
        if not isinstance(priority, int) or priority < 1 or priority > 5:
            raise TaskValidationError("PRIORITY_INVALID")
        if clean_agent not in ALLOWED_AGENT_TYPES:
            raise TaskValidationError("AGENT_TYPE_INVALID")

        ts = int(time.time()) if now is None else now
        task_id = str(uuid.uuid4())
        outbox_id = str(uuid.uuid4())
        event_id = str(uuid.uuid4())
        outbox_payload = json.dumps({"taskId": task_id})

        with self.db.connect() as conn:
            conn.execute(
                """
                INSERT INTO tasks(
                  id, project_id, title, prompt, status, priority, agent_type,
                  attempt_count, created_at, updated_at
                ) VALUES(?, ?, ?, ?, 'QUEUED', ?, ?, 0, ?, ?)
                """,
                (task_id, project_id, clean_title, clean_prompt, priority, clean_agent, ts, ts),
            )
            conn.execute(
                """
                INSERT INTO task_events(id, task_id, event_type, details_json, created_at)
                VALUES(?, ?, 'QUEUED', ?, ?)
                """,
                (event_id, task_id, json.dumps({"agent_type": clean_agent}), ts),
            )
            conn.execute(
                """
                INSERT INTO sync_outbox(
                  id, entity_type, entity_id, operation, payload_json, status, created_at
                ) VALUES(?, 'task', ?, 'DISPATCH_QUEUE', ?, 'PENDING', ?)
                """,
                (outbox_id, task_id, outbox_payload, ts),
            )

        self._dispatch_outbox_item(outbox_id, task_id, ts)
        return {"id": task_id, "status": "QUEUED", "created_at": ts}

    def _dispatch_outbox_item(self, outbox_id: str, task_id: str, ts: int) -> bool:
        try:
            self.dispatch_fn(task_id)
        except Exception:
            with self.db.connect() as conn:
                conn.execute(
                    """
                    INSERT INTO task_events(id, task_id, event_type, details_json, created_at)
                    VALUES(?, ?, 'DISPATCH_DEFERRED', '{"reason":"QUEUE_SEND_FAILED"}', ?)
                    """,
                    (str(uuid.uuid4()), task_id, ts),
                )
            return False

        with self.db.connect() as conn:
            conn.execute(
                "UPDATE sync_outbox SET status = 'SENT', synced_at = ? WHERE id = ?",
                (ts, outbox_id),
            )
        return True

    def list_tasks(self, *, limit: int = 50) -> list[dict[str, Any]]:
        """Return recent tasks newest-first."""
        bounded = max(1, min(limit, 100))
        with self.db.connect() as conn:
            rows = conn.execute(
                """
                SELECT id, project_id, title, prompt, status, priority, agent_type,
                       model_provider, model_name, output_text, error_code, error_message,
                       attempt_count, created_at, started_at, completed_at, updated_at
                FROM tasks
                ORDER BY created_at DESC, rowid DESC
                LIMIT ?
                """,
                (bounded,),
            ).fetchall()
        return [dict(row) for row in rows]

    def get_task(self, task_id: str) -> dict[str, Any] | None:
        """Return one task and its latest 50 task_events, or None when absent."""
        with self.db.connect() as conn:
            row = conn.execute(
                """
                SELECT id, project_id, title, prompt, status, priority, agent_type,
                       model_provider, model_name, output_text, error_code, error_message,
                       attempt_count, lease_until, created_at, started_at, completed_at, updated_at
                FROM tasks WHERE id = ?
                """,
                (task_id,),
            ).fetchone()
            if not row:
                return None
            events = conn.execute(
                """
                SELECT id, event_type, details_json, created_at
                FROM task_events
                WHERE task_id = ?
                ORDER BY created_at ASC, rowid ASC
                LIMIT 50
                """,
                (task_id,),
            ).fetchall()
        task = dict(row)
        task["events"] = [dict(e) for e in events]
        return task

    def cancel_task(self, task_id: str, *, now: int | None = None) -> tuple[str, dict[str, Any]]:
        """Cancel a task if its current status permits cancellation."""
        ts = int(time.time()) if now is None else now
        with self.db.connect() as conn:
            row = conn.execute("SELECT id, status FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if not row:
                return "NOT_FOUND", {"error": "TASK_NOT_FOUND"}
            if row["status"] not in CANCELLABLE_STATUSES:
                return "CONFLICT", {"error": f"CANNOT_CANCEL_{row['status']}"}
            placeholders = ",".join("?" for _ in CANCELLABLE_STATUSES)
            cur = conn.execute(
                f"""
                UPDATE tasks
                SET status = 'CANCELLED', lease_until = NULL, updated_at = ?
                WHERE id = ? AND status IN ({placeholders})
                """,
                (ts, task_id, *sorted(CANCELLABLE_STATUSES)),
            )
            if cur.rowcount == 0:
                return "CONFLICT", {"error": "TASK_STATE_CHANGED"}
            conn.execute(
                """
                INSERT INTO task_events(id, task_id, event_type, details_json, created_at)
                VALUES(?, ?, 'CANCELLED', '{}', ?)
                """,
                (str(uuid.uuid4()), task_id, ts),
            )
        return "OK", {"id": task_id, "status": "CANCELLED", "updated_at": ts}

    def claim_task(self, task_id: str, *, now: int | None = None) -> dict[str, Any] | None:
        """Idempotently claim a QUEUED, RETRY_PENDING, or expired-lease RUNNING task."""
        ts = int(time.time()) if now is None else now
        lease_until = ts + self.lease_seconds
        with self.db.connect() as conn:
            cur = conn.execute(
                """
                UPDATE tasks
                SET status = 'RUNNING',
                    attempt_count = attempt_count + 1,
                    started_at = COALESCE(started_at, ?),
                    lease_until = ?,
                    updated_at = ?
                WHERE id = ?
                  AND (
                    status IN ('QUEUED', 'RETRY_PENDING')
                    OR (status = 'RUNNING' AND lease_until IS NOT NULL AND lease_until < ?)
                  )
                  AND attempt_count < ?
                """,
                (ts, lease_until, ts, task_id, ts, self.max_attempts),
            )
            if cur.rowcount == 0:
                row = conn.execute(
                    "SELECT status, attempt_count, lease_until FROM tasks WHERE id = ?",
                    (task_id,),
                ).fetchone()
                if (
                    row
                    and row["status"] == "RUNNING"
                    and row["lease_until"] is not None
                    and int(row["lease_until"]) < ts
                    and int(row["attempt_count"]) >= self.max_attempts
                ):
                    conn.execute(
                        """
                        UPDATE tasks
                        SET status = 'FAILED', error_code = 'MAX_ATTEMPTS_EXCEEDED',
                            error_message = 'Task exceeded maximum claim attempts.',
                            lease_until = NULL, updated_at = ?
                        WHERE id = ? AND status = 'RUNNING'
                        """,
                        (ts, task_id),
                    )
                    conn.execute(
                        """
                        INSERT INTO task_events(id, task_id, event_type, details_json, created_at)
                        VALUES(?, ?, 'FAILED', '{"reason":"MAX_ATTEMPTS_EXCEEDED"}', ?)
                        """,
                        (str(uuid.uuid4()), task_id, ts),
                    )
                return None

            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            conn.execute(
                """
                INSERT INTO task_events(id, task_id, event_type, details_json, created_at)
                VALUES(?, ?, 'CLAIMED', ?, ?)
                """,
                (
                    str(uuid.uuid4()),
                    task_id,
                    json.dumps({"attempt": int(row["attempt_count"]), "lease_until": lease_until}),
                    ts,
                ),
            )
            return dict(row)

    def run_task(self, task_id: str, *, now: int | None = None) -> str:
        """Claim and execute a single task through the configured ProviderPort."""
        ts = int(time.time()) if now is None else now
        claimed = self.claim_task(task_id, now=ts)
        if not claimed:
            return "SKIPPED"

        try:
            response = self.provider.generate(
                ProviderRequest(
                    task_id=task_id,
                    agent_type=str(claimed["agent_type"]),
                    prompt=str(claimed["prompt"]),
                )
            )
            output_text = (response.text or "").strip()
            if not output_text or len(output_text) > MAX_OUTPUT_LEN:
                raise RuntimeError("OUTPUT_VALIDATION_FAILED")
        except ProviderUnavailableError as exc:
            finish_ts = int(time.time()) if now is None else now
            code = str(exc)[:80] or "PROVIDER_UNAVAILABLE"
            with self.db.connect() as conn:
                conn.execute(
                    """
                    UPDATE tasks
                    SET status = 'WAITING_FOR_PROVIDER', error_code = ?,
                        error_message = 'Provider unavailable under zero-budget policy.',
                        lease_until = NULL, updated_at = ?
                    WHERE id = ? AND status = 'RUNNING'
                    """,
                    (code, finish_ts, task_id),
                )
                conn.execute(
                    """
                    INSERT INTO task_events(id, task_id, event_type, details_json, created_at)
                    VALUES(?, ?, 'WAITING_FOR_PROVIDER', ?, ?)
                    """,
                    (str(uuid.uuid4()), task_id, json.dumps({"error_code": code}), finish_ts),
                )
            return "WAITING_FOR_PROVIDER"
        except Exception as exc:
            finish_ts = int(time.time()) if now is None else now
            attempts = int(claimed["attempt_count"])
            next_status = "FAILED" if attempts >= self.max_attempts else "RETRY_PENDING"
            err_code = type(exc).__name__[:60]
            with self.db.connect() as conn:
                conn.execute(
                    """
                    UPDATE tasks
                    SET status = ?, error_code = ?, error_message = ?,
                        lease_until = NULL, updated_at = ?
                    WHERE id = ? AND status = 'RUNNING'
                    """,
                    (next_status, err_code, str(exc)[:240], finish_ts, task_id),
                )
                conn.execute(
                    """
                    INSERT INTO task_events(id, task_id, event_type, details_json, created_at)
                    VALUES(?, ?, ?, ?, ?)
                    """,
                    (str(uuid.uuid4()), task_id, next_status, json.dumps({"error_code": err_code}), finish_ts),
                )
            return next_status

        finish_ts = int(time.time()) if now is None else now
        with self.db.connect() as conn:
            cur = conn.execute(
                """
                UPDATE tasks
                SET status = 'COMPLETED',
                    model_provider = ?,
                    model_name = ?,
                    output_text = ?,
                    error_code = NULL,
                    error_message = NULL,
                    lease_until = NULL,
                    completed_at = ?,
                    updated_at = ?
                WHERE id = ? AND status = 'RUNNING'
                """,
                (
                    response.provider_id,
                    response.model_id,
                    output_text,
                    finish_ts,
                    finish_ts,
                    task_id,
                ),
            )
            if cur.rowcount == 0:
                return "SKIPPED"
            conn.execute(
                """
                INSERT INTO task_events(id, task_id, event_type, details_json, created_at)
                VALUES(?, ?, 'COMPLETED', ?, ?)
                """,
                (
                    str(uuid.uuid4()),
                    task_id,
                    json.dumps({"provider": response.provider_id, "model": response.model_id}),
                    finish_ts,
                ),
            )
        return "COMPLETED"

    def recover_pending_work(self, *, now: int | None = None, expire_all_running: bool = False) -> list[str]:
        """Recover pending outbox dispatches and interrupted/expired-lease RUNNING tasks."""
        ts = int(time.time()) if now is None else now
        enqueued_ids: list[str] = []

        with self.db.connect() as conn:
            if expire_all_running:
                stale_running = conn.execute(
                    "SELECT id, attempt_count FROM tasks WHERE status = 'RUNNING'"
                ).fetchall()
            else:
                stale_running = conn.execute(
                    "SELECT id, attempt_count FROM tasks WHERE status = 'RUNNING' AND lease_until IS NOT NULL AND lease_until < ?",
                    (ts,),
                ).fetchall()

            for row in stale_running:
                tid = str(row["id"])
                if int(row["attempt_count"]) >= self.max_attempts:
                    conn.execute(
                        """
                        UPDATE tasks SET status = 'FAILED', error_code = 'MAX_ATTEMPTS_EXCEEDED',
                            error_message = 'Task exceeded maximum recovery attempts.',
                            lease_until = NULL, updated_at = ?
                        WHERE id = ? AND status = 'RUNNING'
                        """,
                        (ts, tid),
                    )
                    conn.execute(
                        """
                        INSERT INTO task_events(id, task_id, event_type, details_json, created_at)
                        VALUES(?, ?, 'FAILED', '{"reason":"RECOVERY_MAX_ATTEMPTS"}', ?)
                        """,
                        (str(uuid.uuid4()), tid, ts),
                    )
                else:
                    conn.execute(
                        """
                        UPDATE tasks SET status = 'RETRY_PENDING', lease_until = NULL, updated_at = ?
                        WHERE id = ? AND status = 'RUNNING'
                        """,
                        (ts, tid),
                    )
                    conn.execute(
                        """
                        INSERT INTO task_events(id, task_id, event_type, details_json, created_at)
                        VALUES(?, ?, 'RECOVERY_REQUEUED', '{}', ?)
                        """,
                        (str(uuid.uuid4()), tid, ts),
                    )
                    enqueued_ids.append(tid)

            pending_outbox = conn.execute(
                """
                SELECT id, entity_id FROM sync_outbox
                WHERE entity_type = 'task' AND operation = 'DISPATCH_QUEUE' AND status = 'PENDING'
                ORDER BY created_at ASC
                """
            ).fetchall()

        for row in pending_outbox:
            if self._dispatch_outbox_item(str(row["id"]), str(row["entity_id"]), ts):
                if str(row["entity_id"]) not in enqueued_ids:
                    enqueued_ids.append(str(row["entity_id"]))

        with self.db.connect() as conn:
            queued_rows = conn.execute(
                "SELECT id FROM tasks WHERE status IN ('QUEUED', 'RETRY_PENDING') ORDER BY created_at ASC"
            ).fetchall()
        for row in queued_rows:
            tid = str(row["id"])
            if tid not in enqueued_ids:
                try:
                    self.dispatch_fn(tid)
                    enqueued_ids.append(tid)
                except Exception:
                    pass

        return enqueued_ids
