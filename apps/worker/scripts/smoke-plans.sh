#!/usr/bin/env bash
# End-to-end smoke for M13-M15 using the isolated local D1 started by ci-smoke.sh.
set -u
BASE="${BASE:-http://127.0.0.1:18787}"
PW="$(grep '^APP_PASSWORD=' .dev.vars | cut -d= -f2-)"
JAR="$(mktemp)"
trap 'rm -f "$JAR"' EXIT
pass=0; fail=0
check() {
  if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1))
  else echo "FAIL $1 (expected $2, got $3)"; fail=$((fail+1)); fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
JSON='Content-Type: application/json'
LOGIN="$(curl -s -o /dev/null -c "$JAR" -w '%{http_code}' -X POST -H "Origin: $BASE" -H "$JSON" -d "{\"password\":\"$PW\"}" "$BASE/api/login")"
check "login for tool/planner suite" 200 "$LOGIN"

MANIFEST="$(curl -s -b "$JAR" "$BASE/api/tools")"
if echo "$MANIFEST" | grep -q '"memories.search"' && echo "$MANIFEST" | grep -q '"tasks.get"'; then
  echo "PASS authenticated capability manifest"; pass=$((pass+1))
else echo "FAIL authenticated capability manifest"; fail=$((fail+1)); fi
check "tool manifest refuses write methods" 405 "$(code -X POST -b "$JAR" -H "Origin: $BASE" "$BASE/api/tools")"

BAD_PLAN='{"goal":"Try shell","steps":[{"id":"shell","tool_id":"shell.exec","input":{"command":"whoami"}}]}'
check "arbitrary shell proposal rejected" 400 "$(code -X POST -b "$JAR" -H "Origin: $BASE" -H "$JSON" -d "$BAD_PLAN" "$BASE/api/plans")"
FORWARD_PLAN='{"goal":"Forward dependency","steps":[{"id":"first","tool_id":"tasks.list","input":{},"depends_on":["later"]},{"id":"later","tool_id":"tasks.list","input":{}}]}'
check "forward dependency rejected" 400 "$(code -X POST -b "$JAR" -H "Origin: $BASE" -H "$JSON" -d "$FORWARD_PLAN" "$BASE/api/plans")"

PLAN_BODY='{"goal":"Inspect tasks and search confirmed study memories","steps":[{"id":"tasks","tool_id":"tasks.list","input":{"limit":5}},{"id":"memories","tool_id":"memories.search","input":{"query":"study","limit":3},"depends_on":["tasks"]}]}'
PLAN_RESPONSE="$(curl -s -b "$JAR" -H "Origin: $BASE" -H "$JSON" -d "$PLAN_BODY" -X POST "$BASE/api/plans")"
PLAN_ID="$(printf '%s' "$PLAN_RESPONSE" | sed -n 's/.*"id":"\([0-9a-f-]*\)".*/\1/p' | head -1)"
if [ -n "$PLAN_ID" ]; then echo "PASS plan persisted with generated ID"; pass=$((pass+1))
else echo "FAIL plan persisted with generated ID"; fail=$((fail+1)); echo "$PLAN_RESPONSE"; fi
PLAN_GET="$(curl -s -b "$JAR" "$BASE/api/plans/$PLAN_ID")"
if echo "$PLAN_GET" | grep -q '"status":"READY"' && echo "$PLAN_GET" | grep -q '"depends_on":\["tasks"\]'; then
  echo "PASS plan is inspectable with ordered dependencies"; pass=$((pass+1))
else echo "FAIL plan is inspectable with ordered dependencies"; fail=$((fail+1)); fi

RUN_CODE="$(code -X POST -b "$JAR" -H "Origin: $BASE" "$BASE/api/plans/$PLAN_ID/run")"
check "read-only plan execution accepted" 200 "$RUN_CODE"
DONE="$(curl -s -b "$JAR" "$BASE/api/plans/$PLAN_ID")"
if echo "$DONE" | grep -q '"status":"COMPLETED"' && [ "$(echo "$DONE" | grep -o '"status":"COMPLETED"' | wc -l)" -ge 2 ]; then
  echo "PASS every plan step completed"; pass=$((pass+1))
else echo "FAIL every plan step completed"; fail=$((fail+1)); fi
REPLAY="$(code -X POST -b "$JAR" -H "Origin: $BASE" "$BASE/api/plans/$PLAN_ID/run")"
check "completed plan replay is idempotent" 200 "$REPLAY"

echo "RESULT: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
