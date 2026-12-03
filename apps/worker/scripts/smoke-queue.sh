#!/usr/bin/env bash
# Local queue smoke test. It deliberately runs WITHOUT a Gemini key; provider success is covered by fake-provider unit tests.
# Needs: npx wrangler dev --local --port 8787. Reads the password from .dev.vars and never prints it.
set -u
BASE="${BASE:-http://localhost:8787}"
if grep -q '^GEMINI_API_KEY=' .dev.vars 2>/dev/null; then
  echo "ERROR: refusing to run the queue smoke test with a Gemini key; this test must never make a live model request."
  exit 2
fi
PW="$(grep '^APP_PASSWORD=' .dev.vars | cut -d= -f2-)"
JAR="$(mktemp)"; BODY="$(mktemp)"
trap 'rm -f "$JAR" "$BODY"' EXIT
pass=0; fail=0
check() {
  if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1))
  else echo "FAIL $1 (expected $2, got $3)"; fail=$((fail+1)); fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
JSON='Content-Type: application/json'
OR="Origin: $BASE"
A="-b $JAR"

check "list without session" 401 "$(code "$BASE/api/tasks")"
check "create without session" 401 "$(code -X POST -H "$OR" -H "$JSON" -d '{"title":"t","prompt":"p"}' "$BASE/api/tasks")"
check "login" 200 "$(code -c "$JAR" -X POST -H "$OR" -H "$JSON" -d "{\"password\":\"$PW\"}" "$BASE/api/login")"
check "create cross-origin" 403 "$(code $A -X POST -H 'Origin: http://evil.example' -H "$JSON" -d '{"title":"t","prompt":"p"}' "$BASE/api/tasks")"
check "create without Origin" 403 "$(code $A -X POST -H "$JSON" -d '{"title":"t","prompt":"p"}' "$BASE/api/tasks")"

check "create valid" 201 "$(curl -s -o "$BODY" -w '%{http_code}' $A -X POST -H "$OR" -H "$JSON" -d '{"title":"smoke test","prompt":"hello"}' "$BASE/api/tasks")"
ID="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log(j.id||(j.task&&j.task.id)||"")}catch(e){console.log("")}})' < "$BODY")"
[ -n "$ID" ] && echo "PASS got task id" && pass=$((pass+1)) || { echo "FAIL no task id in create response"; fail=$((fail+1)); }
grep -q '"dispatched":true' "$BODY" && { echo "PASS dispatched true"; pass=$((pass+1)); } || { echo "FAIL dispatched not true"; fail=$((fail+1)); }

check "list" 200 "$(curl -s -o "$BODY" -w '%{http_code}' $A "$BASE/api/tasks")"
grep -q "$ID" "$BODY" && { echo "PASS list contains task"; pass=$((pass+1)); } || { echo "FAIL list missing task"; fail=$((fail+1)); }

st=""
for i in $(seq 1 25); do
  curl -s -o "$BODY" $A "$BASE/api/tasks/$ID"
  if grep -q '"FAILED"' "$BODY"; then st=FAILED; break; fi
  sleep 1
done
check "consumer safely fails closed without Gemini secret (polled up to 25s)" FAILED "${st:-not_failed}"
grep -q '"error_code":"AUTHENTICATION"' "$BODY" && { echo "PASS missing-key error is classified"; pass=$((pass+1)); } || { echo "FAIL missing-key error classification absent"; fail=$((fail+1)); }
grep -q '"claimed"' "$BODY" && { echo "PASS claimed event"; pass=$((pass+1)); } || { echo "FAIL no claimed event"; fail=$((fail+1)); }
grep -q '"failed"' "$BODY" && { echo "PASS failed event"; pass=$((pass+1)); } || { echo "FAIL no failed event"; fail=$((fail+1)); }

check "empty title" 400 "$(code $A -X POST -H "$OR" -H "$JSON" -d '{"title":"  ","prompt":"p"}' "$BASE/api/tasks")"
check "status field rejected" 400 "$(code $A -X POST -H "$OR" -H "$JSON" -d '{"title":"t","prompt":"p","status":"COMPLETED"}' "$BASE/api/tasks")"
check "unknown field rejected" 400 "$(code $A -X POST -H "$OR" -H "$JSON" -d '{"title":"t","prompt":"p","x":1}' "$BASE/api/tasks")"
check "malformed JSON" 400 "$(code $A -X POST -H "$OR" -H "$JSON" -d '{bad' "$BASE/api/tasks")"
check "unknown id" 404 "$(code $A "$BASE/api/tasks/00000000-0000-4000-8000-000000000000")"
check "malformed id" 404 "$(code $A "$BASE/api/tasks/nope")"
check "logout" 200 "$(code $A -X POST -H "$OR" "$BASE/api/logout")"

echo "RESULT: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
