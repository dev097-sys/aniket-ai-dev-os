#!/usr/bin/env bash
# Read-only source and release-hygiene gate. Does not deploy or contact Cloudflare.
set -Eeuo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$WORKER_DIR/../.." && pwd)"
MIGRATIONS="$WORKER_DIR/migrations"

fail() { echo "FAIL $1" >&2; exit 1; }
pass() { echo "PASS $1"; }

command -v node >/dev/null 2>&1 || fail "Node.js is required"
command -v python3 >/dev/null 2>&1 || fail "Python 3 is required"

mapfile -t migration_files < <(find "$MIGRATIONS" -maxdepth 1 -type f -name '*.sql' -printf '%f\n' | sort)
[[ "${#migration_files[@]}" -gt 0 ]] || fail "No D1 migrations found"
expected=1
for name in "${migration_files[@]}"; do
  number="${name%%_*}"
  [[ "$number" =~ ^[0-9]{4}$ ]] || fail "Invalid migration filename: $name"
  want="$(printf '%04d' "$expected")"
  [[ "$number" == "$want" ]] || fail "Migration sequence gap: expected $want, found $number"
  expected=$((expected + 1))
done
pass "D1 migrations are sequential (${#migration_files[@]} files)"

for file in "$WORKER_DIR"/src/*.js "$WORKER_DIR"/src/*.mjs "$WORKER_DIR"/public/app.js; do
  [[ -f "$file" ]] || continue
  node --check "$file" >/dev/null
done
pass "Worker source and dashboard JavaScript syntax"

for file in "$SCRIPT_DIR"/*.sh; do
  bash -n "$file"
done
pass "All Worker shell scripts parse"

python3 -m py_compile "$SCRIPT_DIR/verify_backup.py" "$SCRIPT_DIR/test_backup_restore.py"
pass "Backup verifier Python syntax"

tracked_secrets="$(git -C "$REPO_ROOT" ls-files | grep -E '(^|/)\.dev\.vars($|\.)' || true)"
[[ -z "$tracked_secrets" ]] || fail "A .dev.vars file is tracked by Git"
pass "No tracked .dev.vars credential file"

grep -Eq 'd1 export .*--local|d1 export "\$DB_NAME" --local' "$SCRIPT_DIR/backup-local.sh" ||
  fail "Local backup must explicitly use Wrangler --local export"
! grep -Eq 'wrangler[^#]*deploy|wrangler[^#]*--remote|d1 export[^#]*--remote' "$SCRIPT_DIR/backup-local.sh" ||
  fail "Backup helper must not deploy or export a remote D1 database"
pass "Backup helper is local-only and contains no deploy/remote command"

echo "Release hygiene checks passed. No deployment or remote migration was performed."
