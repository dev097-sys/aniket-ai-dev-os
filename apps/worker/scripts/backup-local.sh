#!/usr/bin/env bash
# Local-only D1 export. There is deliberately no --remote option in this script.
set -Eeuo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$WORKER_DIR"

WRANGLER_BIN="${WRANGLER_BIN:-wrangler}"
DB_NAME="aniket-ai-os-db"
OUT_DIR="${1:-$WORKER_DIR/backups}"
command -v "$WRANGLER_BIN" >/dev/null 2>&1 || {
  echo "ERROR: Wrangler not found." >&2
  exit 127
}
command -v python3 >/dev/null 2>&1 || {
  echo "ERROR: Python 3 is required for restore verification." >&2
  exit 127
}

umask 077
mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_FILE="$OUT_DIR/aniket-ai-os-local-$STAMP-$$.sql"
if [[ -e "$BACKUP_FILE" ]]; then
  echo "ERROR: backup destination already exists." >&2
  exit 2
fi

echo "Exporting only the local Wrangler D1 database '$DB_NAME'..."
"$WRANGLER_BIN" d1 export "$DB_NAME" --local --output "$BACKUP_FILE"
[[ -s "$BACKUP_FILE" ]] || {
  rm -f "$BACKUP_FILE"
  echo "ERROR: Wrangler produced an empty backup." >&2
  exit 1
}
chmod 600 "$BACKUP_FILE"

echo "Restoring the SQL dump into an isolated temporary SQLite database for verification..."
python3 scripts/verify_backup.py "$BACKUP_FILE"
python3 - "$BACKUP_FILE" <<'PY'
import hashlib
import pathlib
import sys

path = pathlib.Path(sys.argv[1])
digest = hashlib.sha256(path.read_bytes()).hexdigest()
print(f"Backup verified: {path}")
print(f"Size bytes: {path.stat().st_size}")
print(f"SHA-256: {digest}")
print("The original D1 database was not modified.")
PY
