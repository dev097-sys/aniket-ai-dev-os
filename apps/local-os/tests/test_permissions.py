"""Tests for backend-enforced permission boundaries and approval gates."""

from __future__ import annotations

from pathlib import Path
import tempfile
import unittest

from local_os.database import Database
from local_os.permissions import PermissionManager
from local_os.tasks import TaskService


class PermissionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db = Database(Path(self.tmpdir.name) / "perms.sqlite3")
        self.db.init_schema()
        self.tasks = TaskService(self.db)
        self.perms = PermissionManager(self.db, approval_ttl_seconds=120)
        self.task_id = self.tasks.create_task(title="Perm test", prompt="Check gating", now=1_000)["id"]

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def test_internal_reads_and_writes_are_allowed_and_audited(self) -> None:
        dec = self.perms.evaluate_action(
            task_id=self.task_id,
            action_type="save_draft",
            category="WRITE_INTERNAL",
            summary="Save local draft",
            now=1_005,
        )
        self.assertTrue(dec.allowed)
        self.assertEqual(dec.status, "ALLOWED")

    def test_security_and_financial_actions_are_blocked_by_policy(self) -> None:
        sec = self.perms.evaluate_action(
            task_id=self.task_id,
            action_type="rotate_password",
            category="SECURITY_CHANGE",
            summary="Attempt password change via prompt",
            payload={"approved": True},  # Must never bypass backend check
            now=1_005,
        )
        self.assertFalse(sec.allowed)
        self.assertEqual(sec.status, "BLOCKED")

        fin = self.perms.evaluate_action(
            task_id=self.task_id,
            action_type="upgrade_plan",
            category="FINANCIAL",
            summary="Enable paid subscription",
            now=1_006,
        )
        self.assertFalse(fin.allowed)
        self.assertEqual(fin.status, "BLOCKED")
        self.assertEqual(fin.reason, "FINANCIAL_ACTIONS_BLOCKED_ZERO_BUDGET")

    def test_external_write_pauses_task_and_requires_explicit_owner_approval(self) -> None:
        dec = self.perms.evaluate_action(
            task_id=self.task_id,
            action_type="send_email",
            category="EXTERNAL_WRITE",
            summary="Send summary email",
            now=1_005,
        )
        self.assertFalse(dec.allowed)
        self.assertEqual(dec.status, "PENDING_APPROVAL")
        self.assertIsNotNone(dec.approval_id)
        self.assertEqual(self.tasks.get_task(self.task_id)["status"], "WAITING_FOR_APPROVAL")

        # Cannot execute before approval
        self.assertFalse(
            self.perms.is_approved_for_execution(
                approval_id=dec.approval_id,
                expected_action_type="send_email",
                now=1_010,
            )
        )

        outcome, result = self.perms.decide_approval(
            approval_id=dec.approval_id,
            decision="APPROVE",
            note="Verified by owner",
            now=1_015,
        )
        self.assertEqual(outcome, "OK")
        self.assertEqual(result["status"], "APPROVED")

        # Valid for matching action before expiry
        self.assertTrue(
            self.perms.is_approved_for_execution(
                approval_id=dec.approval_id,
                expected_action_type="send_email",
                now=1_020,
            )
        )
        # Action mismatch or expiry is rejected
        self.assertFalse(
            self.perms.is_approved_for_execution(
                approval_id=dec.approval_id,
                expected_action_type="delete_database",
                now=1_020,
            )
        )
        self.assertFalse(
            self.perms.is_approved_for_execution(
                approval_id=dec.approval_id,
                expected_action_type="send_email",
                now=1_200,
            )
        )

    def test_expired_pending_approval_cannot_be_approved(self) -> None:
        dec = self.perms.evaluate_action(
            task_id=self.task_id,
            action_type="delete_record",
            category="DESTRUCTIVE",
            summary="Delete archive",
            now=1_000,
        )
        outcome, payload = self.perms.decide_approval(
            approval_id=dec.approval_id,
            decision="APPROVE",
            now=1_200,  # > 1000 + 120 TTL
        )
        self.assertEqual(outcome, "CONFLICT")
        self.assertEqual(payload["error"], "APPROVAL_IS_EXPIRED")


if __name__ == "__main__":
    unittest.main()
