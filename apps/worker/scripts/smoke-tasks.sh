#!/usr/bin/env bash
# Task-route smoke test. Run from apps/worker with the local Worker on :8787.
# Usage: ./scripts/smoke-tasks.sh [BASE]
# Reads APP_PASSWORD from .dev.vars itself; never prints it.
set -u
BASE="${1:-http://localhost:8787}"
JAR="$(mktemp)"; HDR="$(mktemp)"; RESP="$(mktemp)"
trap 'rm -f "$JAR" "$HDR" "$RESP"' EXIT
PW="$(sed -n 's/^APP_PASSWORD=//p' .dev.vars | head -n1 | tr -d "\"'")"
pass=0; fail=0

check() { # check label expected actual
  if [ "$3" = "$2" ]; then echo "PASS $1 ($3)"; pass=$((pass+1))
  else echo "FAIL $1 (got $3, want $2)"; fail=$((fail+1)); fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
post() { # post body... -> status, body saved to $RESP
  curl -s -o "$RESP" -w '%{http_code}' -b "$JAR" -X POST \
    -H "Origin: ${ORIGIN:-$BASE}" -H 'Content-Type: application/json' "$@"
}

# --- unauthenticated access -------------------------------------------------
check "tasks without session" 401 "$(code "$BASE/api/tasks")"

# --- login (same as smoke-auth.sh) ------------------------------------------
LOGIN="$(curl -s -o /dev/null -D "$HDR" -c "$JAR" -w '%{http_code}' -X POST \
  -H "Origin: $BASE" -H 'Content-Type: application/json' \
  -d "{\"password\":\"$PW\"}" "$BASE/api/login")"
check "login" 200 "$LOGIN"
grep -qi '^set-cookie:' "$HDR" || { echo "FATAL: no session cookie, aborting"; exit 2; }

# --- same-origin guard on POST ----------------------------------------------
check "create cross-origin" 403 "$(ORIGIN=http://evil.example post -d '{"title":"x","prompt":"y"}' "$BASE/api/tasks")"
check "create without Origin" 403 "$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" -X POST -H 'Content-Type: application/json' -d '{"title":"x","prompt":"y"}' "$BASE/api/tasks")"

# --- valid create -------------------------------------------------------------
ST="$(post -d '{"title":"  Smoke task  ","prompt":"Smoke test prompt body","priority":3}' "$BASE/api/tasks")"
check "create valid task" 201 "$ST"
ID="$(grep -o '"id":"[0-9a-f-]\{36\}' "$RESP" | head -n1 | sed 's/.*"id":"//')"
[ -n "$ID" ] || echo "NOTE: could not read task id from create response"

# --- list ---------------------------------------------------------------------
ST="$(curl -s -o "$RESP" -w '%{http_code}' -b "$JAR" "$BASE/api/tasks")"
check "list tasks" 200 "$ST"
if [ -n "$ID" ] && grep -q "\"id\":\"$ID\"" "$RESP"; then
  echo "PASS list contains new task"; pass=$((pass+1))
else
  echo "FAIL list contains new task"; fail=$((fail+1))
fi
if grep -q '"prompt"' "$RESP"; then
  echo "FAIL list leaks prompt"; fail=$((fail+1))
else
  echo "PASS list has no prompt field"; pass=$((pass+1))
fi

# --- get one ------------------------------------------------------------------
ST="$(curl -s -o "$RESP" -w '%{http_code}' -b "$JAR" "$BASE/api/tasks/$ID")"
check "get one task" 200 "$ST"
if grep -q '"events"' "$RESP"; then
  echo "PASS get one has events"; pass=$((pass+1))
else
  echo "FAIL get one has no events"; fail=$((fail+1))
fi

# --- invalid payloads (each must be 400, nothing saved) -----------------------
check "empty title" 400 "$(post -d '{"title":"","prompt":"y"}' "$BASE/api/tasks")"
check "missing prompt" 400 "$(post -d '{"title":"x"}' "$BASE/api/tasks")"
check "priority 6" 400 "$(post -d '{"title":"x","prompt":"y","priority":6}' "$BASE/api/tasks")"
check "forbidden status field" 400 "$(post -d '{"title":"x","prompt":"y","status":"COMPLETED"}' "$BASE/api/tasks")"
check "malformed JSON" 400 "$(post -d '{not json' "$BASE/api/tasks")"

# --- unknown id / wrong method -------------------------------------------------
check "unknown id" 404 "$(code -b "$JAR" "$BASE/api/tasks/00000000-0000-4000-8000-000000000000")"
check "POST to /:id" 405 "$(post -d '{}' "$BASE/api/tasks/$ID")"

echo "RESULT: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
