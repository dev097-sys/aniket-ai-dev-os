"""Tests for durable task persistence, idempotent claiming, retries, and recovery."""

from __future__ import annotations

from pathlib import Path
import queue
import tempfile
import unittest

from local_os.database import Database
from local_os.tasks import (
    ProviderRequest,
    ProviderResponse,
    ProviderUnavailableError,
    TaskService,
    TaskValidationError,
)


class _QuotaErrorProvider:
    def generate(self, request: ProviderRequest) -> ProviderResponse:
        raise ProviderUnavailableError("QUOTA_EXHAUSTED")


class _FailingProvider:
    def generate(self, request: ProviderRequest) -> ProviderResponse:
        raise RuntimeError("TRANSIENT_FAILURE")


class TaskTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db = Database(Path(self.tmpdir.name) / "tasks.sqlite3")
        self.db.init_schema()

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def test_create_task_persists_task_event_and_sent_outbox(self) -> None:
        q: queue.Queue[str] = queue.Queue()
        svc = TaskService(self.db, task_queue=q)
        created = svc.create_task(title="Check system", prompt="Run deterministic stub", now=1_000)

        self.assertEqual(created["status"], "QUEUED")
        self.assertEqual(q.get_nowait(), created["id"])

        with self.db.connect() as conn:
            outbox = conn.execute(
                "SELECT status, operation FROM sync_outbox WHERE entity_id = ?",
                (created["id"],),
            ).fetchone()
            self.assertEqual(outbox["status"], "SENT")
            self.assertEqual(outbox["operation"], "DISPATCH_QUEUE")

    def test_dispatch_failure_keeps_pending_outbox_for_recovery(self) -> None:
        def failing_dispatch(_: str) -> None:
            raise RuntimeError("QUEUE_DOWN")

        svc = TaskService(self.db, dispatch_fn=failing_dispatch)
        created = svc.create_task(title="Offline queue", prompt="Wait for recovery", now=1_000)

        with self.db.connect() as conn:
            outbox = conn.execute(
                "SELECT status FROM sync_outbox WHERE entity_id = ?",
                (created["id"],),
            ).fetchone()
            self.assertEqual(outbox["status"], "PENDING")

        # Recovery with healthy queue dispatches pending item
        recovered_queue: queue.Queue[str] = queue.Queue()
        recovery_svc = TaskService(self.db, task_queue=recovered_queue)
        recovered_ids = recovery_svc.recover_pending_work(now=1_010)
        self.assertIn(created["id"], recovered_ids)
        self.assertEqual(recovered_queue.get_nowait(), created["id"])

    def test_input_validation_rejects_invalid_payloads(self) -> None:
        svc = TaskService(self.db)
        with self.assertRaises(TaskValidationError):
            svc.create_task(title="   ", prompt="Valid prompt")
        with self.assertRaises(TaskValidationError):
            svc.create_task(title="Valid", prompt="Valid", priority=9)
        with self.assertRaises(TaskValidationError):
            svc.create_task(title="Valid", prompt="Valid", agent_type="swarm")

    def test_idempotent_claim_duplicate_skip_and_expired_lease_recovery(self) -> None:
        svc = TaskService(self.db, lease_seconds=30, max_attempts=2)
        created = svc.create_task(title="Lease test", prompt="Test leases", now=1_000)
        tid = created["id"]

        first_claim = svc.claim_task(tid, now=1_005)
        self.assertIsNotNone(first_claim)
        self.assertEqual(first_claim["attempt_count"], 1)

        # Duplicate claim while lease is active is skipped
        self.assertIsNone(svc.claim_task(tid, now=1_020))

        # After lease expiry (1005 + 30 = 1035), task can be reclaimed once
        second_claim = svc.claim_task(tid, now=1_040)
        self.assertIsNotNone(second_claim)
        self.assertEqual(second_claim["attempt_count"], 2)

        # After second lease expires at max_attempts=2, claim marks FAILED and returns None
        self.assertIsNone(svc.claim_task(tid, now=1_080))
        task = svc.get_task(tid)
        self.assertEqual(task["status"], "FAILED")
        self.assertEqual(task["error_code"], "MAX_ATTEMPTS_EXCEEDED")

    def test_run_task_completes_deterministically_and_skips_duplicate(self) -> None:
        svc = TaskService(self.db)
        created = svc.create_task(title="Stub run", prompt="Explain status", now=1_000)
        tid = created["id"]

        self.assertEqual(svc.run_task(tid, now=1_001), "COMPLETED")
        self.assertEqual(svc.run_task(tid, now=1_002), "SKIPPED")

        task = svc.get_task(tid)
        self.assertEqual(task["status"], "COMPLETED")
        self.assertEqual(task["model_provider"], "local-stub")
        self.assertIn("background worker", task["output_text"])

    def test_cancel_task_prevents_execution(self) -> None:
        svc = TaskService(self.db)
        created = svc.create_task(title="Cancel me", prompt="Do not run", now=1_000)
        tid = created["id"]

        outcome, payload = svc.cancel_task(tid, now=1_002)
        self.assertEqual(outcome, "OK")
        self.assertEqual(payload["status"], "CANCELLED")
        self.assertEqual(svc.run_task(tid, now=1_003), "SKIPPED")

    def test_provider_unavailable_sets_waiting_for_provider(self) -> None:
        svc = TaskService(self.db, provider=_QuotaErrorProvider())
        created = svc.create_task(title="Quota pause", prompt="Wait", now=1_000)
        self.assertEqual(svc.run_task(created["id"], now=1_001), "WAITING_FOR_PROVIDER")
        self.assertEqual(svc.get_task(created["id"])["status"], "WAITING_FOR_PROVIDER")

    def test_transient_failures_stop_at_max_attempts(self) -> None:
        svc = TaskService(self.db, provider=_FailingProvider(), max_attempts=2)
        created = svc.create_task(title="Retry bound", prompt="Fail twice", now=1_000)
        tid = created["id"]

        self.assertEqual(svc.run_task(tid, now=1_001), "RETRY_PENDING")
        self.assertEqual(svc.run_task(tid, now=1_002), "FAILED")
        self.assertEqual(svc.run_task(tid, now=1_003), "SKIPPED")


if __name__ == "__main__":
    unittest.main()
