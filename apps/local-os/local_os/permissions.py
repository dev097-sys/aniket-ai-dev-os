"""Backend-enforced permission manager and approval gates."""

from __future__ import annotations

from dataclasses import dataclass
import json
import time
from typing import Any
import uuid

from .database import Database

POLICY_MAP: dict[str, str] = {
    "READ_INTERNAL": "ALLOW",
    "WRITE_INTERNAL": "ALLOW",
    "EXTERNAL_READ": "ALLOW_ALLOWLISTED",
    "EXTERNAL_WRITE": "REQUIRE_APPROVAL",
    "DESTRUCTIVE": "REQUIRE_APPROVAL",
    "SECURITY_CHANGE": "BLOCK",
    "FINANCIAL": "BLOCK",
}

ALLOWED_EXTERNAL_READ_ACTIONS: frozenset[str] = frozenset()
VALID_APPROVAL_DECISIONS = frozenset({"APPROVE", "REJECT"})


@dataclass(frozen=True)
class PermissionDecision:
    """Result of backend policy evaluation for a proposed action."""

    allowed: bool
    status: str  # ALLOWED | PENDING_APPROVAL | BLOCKED
    category: str
    reason: str
    approval_id: str | None = None


def _record_task_event(
    conn: Any,
    task_id: str | None,
    event_type: str,
    details: dict[str, Any],
    ts: int,
) -> None:
    if not task_id:
        return
    conn.execute(
        """
        INSERT INTO task_events(id, task_id, event_type, details_json, created_at)
        VALUES(?, ?, ?, ?, ?)
        """,
        (str(uuid.uuid4()), task_id, event_type, json.dumps(details)[:2000], ts),
    )


def _expire_stale_approvals(conn: Any, ts: int) -> None:
    rows = conn.execute(
        "SELECT id, payload_json, requested_at FROM approvals WHERE status = 'PENDING'"
    ).fetchall()
    for row in rows:
        try:
            payload = json.loads(row["payload_json"])
        except Exception:
            payload = {}
        expires_at = int(payload.get("expires_at", int(row["requested_at"]) + 3600))
        if ts > expires_at:
            conn.execute(
                "UPDATE approvals SET status = 'EXPIRED', decided_at = ? WHERE id = ? AND status = 'PENDING'",
                (ts, row["id"]),
            )


class PermissionManager:
    """Enforces action boundaries in Python code independently of model prompts."""

    def __init__(self, db: Database, *, approval_ttl_seconds: int = 3600) -> None:
        self.db = db
        self.approval_ttl_seconds = approval_ttl_seconds

    def evaluate_action(
        self,
        *,
        task_id: str | None,
        action_type: str,
        category: str,
        summary: str,
        payload: dict[str, Any] | None = None,
        requested_by: str = "agent",
        now: int | None = None,
    ) -> PermissionDecision:
        """Evaluate an action against policy; never trusts caller-supplied approval flags."""
        ts = int(time.time()) if now is None else now
        clean_action = action_type.strip()[:80]
        rule = POLICY_MAP.get(category)

        if not clean_action or rule is None:
            return PermissionDecision(
                allowed=False,
                status="BLOCKED",
                category=category,
                reason="UNKNOWN_ACTION_OR_CATEGORY",
            )

        if rule == "BLOCK":
            reason = (
                "FINANCIAL_ACTIONS_BLOCKED_ZERO_BUDGET"
                if category == "FINANCIAL"
                else "SECURITY_CHANGES_REQUIRE_DIRECT_OWNER_ACTION"
            )
            with self.db.connect() as conn:
                _record_task_event(
                    conn,
                    task_id,
                    "ACTION_BLOCKED",
                    {"action_type": clean_action, "category": category, "reason": reason},
                    ts,
                )
            return PermissionDecision(
                allowed=False,
                status="BLOCKED",
                category=category,
                reason=reason,
            )

        if rule == "ALLOW_ALLOWLISTED" and clean_action not in ALLOWED_EXTERNAL_READ_ACTIONS:
            with self.db.connect() as conn:
                _record_task_event(
                    conn,
                    task_id,
                    "ACTION_BLOCKED",
                    {
                        "action_type": clean_action,
                        "category": category,
                        "reason": "EXTERNAL_READ_NOT_ALLOWLISTED",
                    },
                    ts,
                )
            return PermissionDecision(
                allowed=False,
                status="BLOCKED",
                category=category,
                reason="EXTERNAL_READ_NOT_ALLOWLISTED",
            )

        if rule == "REQUIRE_APPROVAL":
            if not task_id:
                return PermissionDecision(
                    allowed=False,
                    status="BLOCKED",
                    category=category,
                    reason="TASK_ID_REQUIRED_FOR_APPROVAL",
                )
            approval_id = str(uuid.uuid4())
            expires_at = ts + self.approval_ttl_seconds
            safe_payload = {
                "category": category,
                "summary": summary.strip()[:300],
                "requested_by": requested_by.strip()[:60],
                "expires_at": expires_at,
                "input": payload or {},
            }
            serialized = json.dumps(safe_payload, ensure_ascii=False)[:4000]
            with self.db.connect() as conn:
                conn.execute(
                    """
                    INSERT INTO approvals(id, task_id, action_type, payload_json, status, requested_at)
                    VALUES(?, ?, ?, ?, 'PENDING', ?)
                    """,
                    (approval_id, task_id, clean_action, serialized, ts),
                )
                conn.execute(
                    "UPDATE tasks SET status = 'WAITING_FOR_APPROVAL', lease_until = NULL, updated_at = ? WHERE id = ?",
                    (ts, task_id),
                )
                _record_task_event(
                    conn,
                    task_id,
                    "APPROVAL_REQUESTED",
                    {
                        "approval_id": approval_id,
                        "action_type": clean_action,
                        "category": category,
                        "expires_at": expires_at,
                    },
                    ts,
                )
            return PermissionDecision(
                allowed=False,
                status="PENDING_APPROVAL",
                category=category,
                reason="OWNER_APPROVAL_REQUIRED",
                approval_id=approval_id,
            )

        with self.db.connect() as conn:
            _record_task_event(
                conn,
                task_id,
                "ACTION_ALLOWED",
                {"action_type": clean_action, "category": category},
                ts,
            )
        return PermissionDecision(
            allowed=True,
            status="ALLOWED",
            category=category,
            reason="POLICY_ALLOWED",
        )

    def list_approvals(self, *, limit: int = 50, now: int | None = None) -> list[dict[str, Any]]:
        """List recent approval records after expiring stale pending requests."""
        ts = int(time.time()) if now is None else now
        bounded_limit = max(1, min(limit, 100))
        with self.db.connect() as conn:
            _expire_stale_approvals(conn, ts)
            rows = conn.execute(
                """
                SELECT a.id, a.task_id, a.action_type, a.payload_json, a.status,
                       a.requested_at, a.decided_at, a.decision_note,
                       t.title AS task_title
                FROM approvals a
                LEFT JOIN tasks t ON t.id = a.task_id
                ORDER BY a.requested_at DESC
                LIMIT ?
                """,
                (bounded_limit,),
            ).fetchall()

        results: list[dict[str, Any]] = []
        for row in rows:
            try:
                parsed = json.loads(row["payload_json"])
            except Exception:
                parsed = {}
            results.append(
                {
                    "id": row["id"],
                    "task_id": row["task_id"],
                    "task_title": row["task_title"],
                    "action_type": row["action_type"],
                    "category": parsed.get("category", "UNKNOWN"),
                    "summary": parsed.get("summary", ""),
                    "expires_at": parsed.get("expires_at"),
                    "status": row["status"],
                    "requested_at": row["requested_at"],
                    "decided_at": row["decided_at"],
                    "decision_note": row["decision_note"],
                }
            )
        return results

    def decide_approval(
        self,
        *,
        approval_id: str,
        decision: str,
        note: str = "",
        now: int | None = None,
    ) -> tuple[str, dict[str, Any]]:
        """Record an owner APPROVE or REJECT decision for a valid pending approval."""
        ts = int(time.time()) if now is None else now
        if decision not in VALID_APPROVAL_DECISIONS:
            return "INVALID_DECISION", {"error": "INVALID_DECISION"}

        clean_note = note.strip()[:300]
        with self.db.connect() as conn:
            _expire_stale_approvals(conn, ts)
            row = conn.execute(
                "SELECT id, task_id, action_type, status FROM approvals WHERE id = ?",
                (approval_id,),
            ).fetchone()
            if not row:
                return "NOT_FOUND", {"error": "APPROVAL_NOT_FOUND"}
            if row["status"] != "PENDING":
                return "CONFLICT", {"error": f"APPROVAL_IS_{row['status']}"}

            new_status = "APPROVED" if decision == "APPROVE" else "REJECTED"
            conn.execute(
                """
                UPDATE approvals
                SET status = ?, decided_at = ?, decision_note = ?
                WHERE id = ? AND status = 'PENDING'
                """,
                (new_status, ts, clean_note, approval_id),
            )
            _record_task_event(
                conn,
                row["task_id"],
                f"APPROVAL_{new_status}",
                {"approval_id": approval_id, "action_type": row["action_type"]},
                ts,
            )
        return "OK", {"id": approval_id, "status": new_status, "decided_at": ts}

    def is_approved_for_execution(
        self,
        *,
        approval_id: str,
        expected_action_type: str,
        now: int | None = None,
    ) -> bool:
        """Recheck immediately before execution that an approval is APPROVED and unexpired."""
        ts = int(time.time()) if now is None else now
        with self.db.connect() as conn:
            row = conn.execute(
                "SELECT action_type, payload_json, status, requested_at FROM approvals WHERE id = ?",
                (approval_id,),
            ).fetchone()
        if not row or row["status"] != "APPROVED" or row["action_type"] != expected_action_type:
            return False
        try:
            payload = json.loads(row["payload_json"])
        except Exception:
            return False
        expires_at = int(payload.get("expires_at", int(row["requested_at"]) + self.approval_ttl_seconds))
        return ts <= expires_at
