#!/usr/bin/env python3
"""Restore a Wrangler D1 SQL export into a temporary SQLite database and verify it."""
from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
from pathlib import Path
from typing import Iterable

REQUIRED_TABLES = {
    "tasks",
    "memories",
    "sessions",
    "plans",
    "artifacts",
    "agent_runs",
    "evaluation_runs",
}
MAX_DUMP_BYTES = 300 * 1024 * 1024


def verify_dump_text(sql_dump: str, required_tables: Iterable[str] = REQUIRED_TABLES) -> dict:
    if not isinstance(sql_dump, str) or not sql_dump.strip():
        raise ValueError("empty_sql_dump")

    with tempfile.TemporaryDirectory(prefix="aniket-ai-os-restore-") as directory:
        database = Path(directory) / "restore.sqlite"
        connection = sqlite3.connect(database)
        try:
            connection.execute("PRAGMA foreign_keys = ON")
            connection.executescript(sql_dump)
            connection.commit()

            integrity = [row[0] for row in connection.execute("PRAGMA integrity_check")]
            if integrity != ["ok"]:
                raise ValueError("sqlite_integrity_check_failed")

            foreign_key_errors = list(connection.execute("PRAGMA foreign_key_check"))
            if foreign_key_errors:
                raise ValueError("sqlite_foreign_key_check_failed")

            tables = {
                row[0]
                for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            missing = sorted(set(required_tables) - tables)
            if missing:
                raise ValueError("required_tables_missing:" + ",".join(missing))

            return {
                "integrity": "ok",
                "foreign_key_errors": 0,
                "table_count": len(tables),
                "required_tables_present": len(missing) == 0,
            }
        finally:
            connection.close()


def verify_dump_file(path: Path) -> dict:
    if not path.is_file():
        raise FileNotFoundError("backup_file_not_found")
    size = path.stat().st_size
    if size <= 0 or size > MAX_DUMP_BYTES:
        raise ValueError("backup_size_out_of_bounds")
    dump = path.read_text(encoding="utf-8")
    result = verify_dump_text(dump)
    result["size_bytes"] = size
    return result


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("Usage: verify_backup.py <local-d1-export.sql>", file=sys.stderr)
        return 2
    try:
        result = verify_dump_file(Path(argv[1]))
    except Exception as error:  # CLI boundary: return a safe class/code, not dump contents.
        print(json.dumps({"verified": False, "error": type(error).__name__ + ":" + str(error)}))
        return 1
    print(json.dumps({"verified": True, **result}, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
