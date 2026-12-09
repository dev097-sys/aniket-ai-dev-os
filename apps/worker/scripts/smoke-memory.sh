#!/usr/bin/env bash
# Memory API smoke test. Uses only synthetic test content and never calls an AI provider.
# Needs: local Worker on BASE and wrangler D1 CLI. Reads APP_PASSWORD without printing it.
set -Eeuo pipefail
BASE="${BASE:-http://127.0.0.1:8787}"
WRANGLER_BIN="${WRANGLER_BIN:-wrangler}"
DB=aniket-ai-os-db
PERSIST_ARGS=()
if [[ -n "${WRANGLER_PERSIST_TO:-}" ]]; then
  PERSIST_ARGS+=(--persist-to "$WRANGLER_PERSIST_TO")
fi
PW="$(sed -n 's/^APP_PASSWORD=//p' .dev.vars | head -n1 | tr -d "\"'")"
JAR="$(mktemp)"; BODY="$(mktemp)"
trap 'rm -f "$JAR" "$BODY"' EXIT
pass=0; fail=0
check() {
  if [[ "$2" == "$3" ]]; then echo "PASS $1 ($3)"; pass=$((pass+1))
  else echo "FAIL $1 (expected $2, got ${3:-<empty>})"; fail=$((fail+1)); fi
}
code() { curl -s -o "$BODY" -w '%{http_code}' "$@"; }
json_post() { curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$1" "$BASE/api/memories"; }
sql_value() {
  "$WRANGLER_BIN" d1 execute "$DB" --local "${PERSIST_ARGS[@]}" --json --command "$1" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const x=JSON.parse(s);function f(v){if(Array.isArray(v)){for(const a of v){const z=f(a);if(z!==undefined)return z;}}else if(v&&typeof v==="object"){if("r" in v)return v.r;for(const a of Object.values(v)){const z=f(a);if(z!==undefined)return z;}}}const v=f(x);if(v!==undefined)process.stdout.write(String(v));}catch(e){process.exitCode=2;}});'
}
check "list without session" 401 "$(code "$BASE/api/memories")"
check "create without session" 401 "$(code -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d '{"kind":"PROJECT","content":"synthetic unauthenticated test"}' "$BASE/api/memories")"
check "login" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -c "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "{\"password\":\"$PW\"}" "$BASE/api/login")"
check "cross-origin create blocked" 403 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H 'Origin: http://evil.example' -H 'Content-Type: application/json' -d '{"kind":"PROJECT","content":"synthetic blocked test"}' "$BASE/api/memories")"

check "create confirmed memory" 201 "$(json_post '{"kind":"PROJECT","memory_key":"smoke-memory","content":"Synthetic memory about queue orchestration.","source_ref":"https://example.test/smoke","provenance":"USER","confidence":1}')"
ID="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).memory.id)}catch(e){}})' < "$BODY")"
[[ -n "$ID" ]] && { echo "PASS response includes memory id"; pass=$((pass+1)); } || { echo "FAIL response includes memory id"; fail=$((fail+1)); }
grep -q '"status":"CONFIRMED"' "$BODY" && { echo "PASS default status is CONFIRMED"; pass=$((pass+1)); } || { echo "FAIL default status"; fail=$((fail+1)); }

check "search matching content" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" "$BASE/api/memories?q=queue")"
grep -q "$ID" "$BODY" && { echo "PASS search returns created memory"; pass=$((pass+1)); } || { echo "FAIL search returns created memory"; fail=$((fail+1)); }
check "get one memory" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" "$BASE/api/memories/$ID")"
grep -q '"source_ref":"https://example.test/smoke"' "$BODY" && { echo "PASS source reference preserved"; pass=$((pass+1)); } || { echo "FAIL source reference preserved"; fail=$((fail+1)); }

check "unknown field rejected" 400 "$(json_post '{"kind":"PROJECT","content":"synthetic","password":"not-a-real-secret"}')"
check "secret-like content rejected" 400 "$(json_post '{"kind":"PROJECT","content":"api_key=abcdef1234567890"}')"
check "invalid status rejected" 400 "$(json_post '{"kind":"PROJECT","content":"synthetic","status":"ACTIVE"}')"
check "oversized content rejected" 400 "$(json_post "{\"kind\":\"PROJECT\",\"content\":\"$(printf 'x%.0s' {1..8001})\"}")"
check "invalid search limit rejected" 400 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" "$BASE/api/memories?limit=500")"
check "malformed id not found" 404 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" "$BASE/api/memories/not-a-uuid")"

check "delete without session" 401 "$(curl -s -o "$BODY" -w '%{http_code}' -H "Origin: $BASE" -X DELETE "$BASE/api/memories/$ID")"
check "delete with owner session" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X DELETE -H "Origin: $BASE" "$BASE/api/memories/$ID")"
check "deleted memory no longer retrievable" 404 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" "$BASE/api/memories/$ID")"
check "deletion audit retained" 1 "$(sql_value "SELECT COUNT(*) AS r FROM memory_events WHERE memory_id='$ID' AND event_type='DELETED';")"

echo "RESULT: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
