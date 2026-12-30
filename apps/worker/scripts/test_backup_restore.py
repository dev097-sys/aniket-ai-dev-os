import sqlite3
import unittest

from verify_backup import verify_dump_text


class BackupRestoreTests(unittest.TestCase):
    def _valid_dump(self):
        tables = [
            "tasks", "memories", "sessions", "plans",
            "artifacts", "agent_runs", "evaluation_runs",
        ]
        return "\n".join(
            f"CREATE TABLE {name} (id TEXT PRIMARY KEY);" for name in tables
        ) + "\nINSERT INTO tasks (id) VALUES ('synthetic-task');"

    def test_restores_sql_dump_and_checks_integrity(self):
        result = verify_dump_text(self._valid_dump())
        self.assertEqual(result["integrity"], "ok")
        self.assertEqual(result["foreign_key_errors"], 0)
        self.assertTrue(result["required_tables_present"])

    def test_rejects_missing_required_tables(self):
        with self.assertRaisesRegex(ValueError, "required_tables_missing"):
            verify_dump_text("CREATE TABLE tasks (id TEXT);")

    def test_rejects_malformed_sql(self):
        with self.assertRaises(sqlite3.Error):
            verify_dump_text("CREATE TABLE unfinished (")

    def test_detects_foreign_key_violations(self):
        dump = """
        PRAGMA foreign_keys = OFF;
        CREATE TABLE parents (id TEXT PRIMARY KEY);
        CREATE TABLE children (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES parents(id));
        INSERT INTO children (id, parent_id) VALUES ('child', 'missing-parent');
        """
        with self.assertRaisesRegex(ValueError, "sqlite_foreign_key_check_failed"):
            verify_dump_text(dump, required_tables=())


if __name__ == "__main__":
    unittest.main()
