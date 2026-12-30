#!/usr/bin/env bash
# Local smoke test for ALLOWED_ORIGIN. Needs: npx wrangler dev --local --port 8787
# Reads ALLOWED_ORIGIN from .dev.vars. Sends no password.
set -u
BASE="${BASE:-http://localhost:8787}"
AO="$(grep '^ALLOWED_ORIGIN=' .dev.vars | cut -d= -f2-)"
pass=0; fail=0

check() {
  if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1))
  else echo "FAIL $1 (expected $2, got $3)"; fail=$((fail+1)); fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
JSON='Content-Type: application/json'

if [ -z "$AO" ]; then echo "SKIP ALLOWED_ORIGIN is not set in .dev.vars"; exit 0; fi

check "allowed origin passes origin check" 400 "$(code -X POST -H "Origin: $AO" -H "$JSON" -d '{bad' "$BASE/api/login")"
check "own origin still passes" 400 "$(code -X POST -H "Origin: $BASE" -H "$JSON" -d '{bad' "$BASE/api/login")"
check "stranger origin rejected" 403 "$(code -X POST -H 'Origin: http://evil.example' -H "$JSON" -d '{bad' "$BASE/api/login")"
check "lookalike origin rejected" 403 "$(code -X POST -H "Origin: $AO.evil.example" -H "$JSON" -d '{bad' "$BASE/api/login")"

echo "RESULT: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
