"""Tests for SQLite schema initialization and D1-compatible constraints."""

from __future__ import annotations

from pathlib import Path
import sqlite3
import tempfile
import unittest

from local_os.database import Database


class DatabaseTests(unittest.TestCase):
    def test_init_schema_creates_all_expected_tables_idempotently(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            db = Database(Path(tmpdir) / "test.sqlite3")
            db.init_schema()
            db.init_schema()  # Idempotent second run

            with db.connect() as conn:
                rows = conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
                ).fetchall()
                tables = {r["name"] for r in rows}

                expected = {
                    "projects",
                    "tasks",
                    "task_events",
                    "memories",
                    "approvals",
                    "skills",
                    "artifacts",
                    "sessions",
                    "login_attempts",
                    "sync_outbox",
                }
                self.assertTrue(expected.issubset(tables))

                fk_enabled = conn.execute("PRAGMA foreign_keys").fetchone()[0]
                self.assertEqual(fk_enabled, 1)

    def test_foreign_key_constraint_prevents_orphan_event(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            db = Database(Path(tmpdir) / "fk.sqlite3")
            db.init_schema()
            with self.assertRaises(sqlite3.IntegrityError):
                with db.connect() as conn:
                    conn.execute(
                        """
                        INSERT INTO task_events(id, task_id, event_type, details_json, created_at)
                        VALUES('e1', 'missing-task', 'CREATED', '{}', 1000)
                        """
                    )


if __name__ == "__main__":
    unittest.main()
