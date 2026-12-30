#!/usr/bin/env bash
# Run the full Worker smoke suite against an isolated local D1 database.
# Requires: Node.js, Wrangler (4.169.1), curl, and bash.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$WORKER_DIR"

WRANGLER_BIN="${WRANGLER_BIN:-wrangler}"
PORT="${PORT:-18787}"
BASE="${BASE:-http://127.0.0.1:$PORT}"
DB_NAME="aniket-ai-os-db"
CI_APP_PASSWORD="${CI_APP_PASSWORD:-ci-only-test-password-not-for-production-2026}"
ALLOWED_ORIGIN="${ALLOWED_ORIGIN:-http://localhost:$PORT}"

command -v "$WRANGLER_BIN" >/dev/null 2>&1 || {
  echo "ERROR: Wrangler not found. Install Wrangler 4.169.1 or set WRANGLER_BIN."
  exit 127
}
command -v curl >/dev/null 2>&1 || {
  echo "ERROR: curl is required."
  exit 127
}

# Never overwrite a developer's local credentials.
if [[ -e .dev.vars ]]; then
  echo "ERROR: apps/worker/.dev.vars already exists."
  echo "Move it temporarily, or run this suite in a clean worktree."
  exit 2
fi

PERSIST_DIR="$(mktemp -d)"
LOG_FILE="$(mktemp)"
WRANGLER_PID=""

cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$WRANGLER_PID" ]] && kill -0 "$WRANGLER_PID" 2>/dev/null; then
    kill "$WRANGLER_PID" 2>/dev/null || true
    wait "$WRANGLER_PID" 2>/dev/null || true
  fi
  rm -f .dev.vars
  rm -rf "$PERSIST_DIR"
  if [[ $status -ne 0 ]]; then
    echo
    echo "---- Wrangler log (failure) ----"
    cat "$LOG_FILE" || true
  fi
  rm -f "$LOG_FILE"
  exit "$status"
}
trap cleanup EXIT

umask 077
printf 'APP_PASSWORD=%s\nALLOWED_ORIGIN=%s\n' "$CI_APP_PASSWORD" "$ALLOWED_ORIGIN" > .dev.vars

export WRANGLER_SEND_METRICS=false
export NO_D1_WARNING=true
# Keep direct D1 CLI assertions on the same isolated database as Wrangler dev.
export WRANGLER_PERSIST_TO="$PERSIST_DIR"

echo "Applying migrations to an isolated local D1 database..."
"$WRANGLER_BIN" d1 migrations apply "$DB_NAME" --local --persist-to "$PERSIST_DIR"

echo "Starting the Worker on $BASE..."
"$WRANGLER_BIN" dev --local --port "$PORT" --test-scheduled --persist-to "$PERSIST_DIR" > "$LOG_FILE" 2>&1 &
WRANGLER_PID=$!

ready=0
for attempt in $(seq 1 45); do
  if curl --silent --show-error --fail "$BASE/api/health" >/dev/null 2>&1; then
    ready=1
    break
  fi
  if ! kill -0 "$WRANGLER_PID" 2>/dev/null; then
    echo "ERROR: Wrangler exited before becoming healthy."
    break
  fi
  sleep 1
done

if [[ "$ready" -ne 1 ]]; then
  echo "ERROR: Worker did not become healthy within 45 seconds."
  exit 1
fi

export BASE
echo "Running origin-validation smoke tests..."
bash scripts/smoke-origin.sh
echo "Running task API smoke tests..."
bash scripts/smoke-tasks.sh "$BASE"
echo "Running memory API smoke tests..."
bash scripts/smoke-memory.sh
echo "Running approval API smoke tests..."
bash scripts/smoke-approvals.sh
echo "Running tool registry, planner and read-only executor smoke tests..."
bash scripts/smoke-plans.sh
echo "Running queue-consumer smoke tests..."
bash scripts/smoke-queue.sh
echo "Running scheduled recovery-sweep smoke tests..."
bash scripts/smoke-sweep.sh
echo "Running authentication and credential-lifecycle smoke tests..."
bash scripts/smoke-auth.sh
echo "Running memory editing, export and offline sync smoke tests..."
bash scripts/smoke-memory-management.sh
echo "Running bounded artifact workspace smoke tests..."
bash scripts/smoke-artifacts.sh
echo "Running specialist roles, evaluation and diagnostics smoke tests..."
bash scripts/smoke-agents-evaluations.sh

echo "All Worker smoke suites passed."
