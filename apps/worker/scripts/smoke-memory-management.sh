#!/usr/bin/env bash
# M16/M17 owner memory management and offline sync smoke tests; synthetic records only.
set -Eeuo pipefail
BASE="${BASE:-http://127.0.0.1:18787}"
WRANGLER_BIN="${WRANGLER_BIN:-wrangler}"
DB=aniket-ai-os-db
PERSIST_ARGS=()
if [[ -n "${WRANGLER_PERSIST_TO:-}" ]]; then PERSIST_ARGS+=(--persist-to "$WRANGLER_PERSIST_TO"); fi
PW="$(sed -n 's/^APP_PASSWORD=//p' .dev.vars | head -n1)"
JAR="$(mktemp)"; BODY="$(mktemp)"
trap 'rm -f "$JAR" "$BODY"' EXIT
pass=0; fail=0
check() {
  if [[ "$2" == "$3" ]]; then echo "PASS $1 ($3)"; pass=$((pass+1));
  else echo "FAIL $1 (expected $2, got ${3:-<empty>})"; fail=$((fail+1)); fi
}
code() { curl -s -o "$BODY" -w '%{http_code}' "$@"; }
sql_value() {
  "$WRANGLER_BIN" d1 execute "$DB" --local "${PERSIST_ARGS[@]}" --json --command "$1" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const x=JSON.parse(s);function f(v){if(Array.isArray(v)){for(const a of v){const z=f(a);if(z!==undefined)return z;}}else if(v&&typeof v==="object"){if("r" in v)return v.r;for(const a of Object.values(v)){const z=f(a);if(z!==undefined)return z;}}}const v=f(x);if(v!==undefined)process.stdout.write(String(v));}catch(e){process.exitCode=2;}});'
}
json_post() { curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$1" "$BASE/api/memories"; }

check "login" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -c "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "{\"password\":\"$PW\"}" "$BASE/api/login")"
check "create first synthetic memory" 201 "$(json_post '{"kind":"PROJECT","memory_key":"m16-first","content":"Synthetic first record for pagination and revision testing.","provenance":"USER","confidence":1}')"
ID1="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).memory.id)}catch(e){}})' < "$BODY")"
[[ -n "$ID1" ]] || { echo "FAIL first memory id"; exit 1; }
check "new memory starts at revision 1" 1 "$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).memory.version))' < "$BODY")"
check "create second synthetic memory" 201 "$(json_post '{"kind":"PROJECT","memory_key":"m16-second","content":"Synthetic second record for pagination testing.","provenance":"USER","confidence":1}')"
ID2="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).memory.id)}catch(e){}})' < "$BODY")"
[[ -n "$ID2" ]] || { echo "FAIL second memory id"; exit 1; }

PATCH_BODY='{"expected_version":1,"content":"Synthetic first record updated by owner."}'
check "owner memory patch succeeds" 200 "$(code -b "$JAR" -X PATCH -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$PATCH_BODY" "$BASE/api/memories/$ID1")"
check "owner edit increments revision" 2 "$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).memory.version))' < "$BODY")"
STALE_PATCH='{"expected_version":1,"content":"This stale edit must not overwrite the owner update."}'
check "stale owner edit is rejected" 409 "$(code -b "$JAR" -X PATCH -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$STALE_PATCH" "$BASE/api/memories/$ID1")"
grep -q '"version":2' "$BODY" && { echo "PASS stale patch returns server revision"; pass=$((pass+1)); } || { echo "FAIL stale patch server revision"; fail=$((fail+1)); }

check "export first page" 200 "$(code -b "$JAR" "$BASE/api/memories/export?limit=1")"
CURSOR="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).next_cursor||""))' < "$BODY")"
[[ -n "$CURSOR" ]] && { echo "PASS export returns continuation cursor"; pass=$((pass+1)); } || { echo "FAIL export continuation cursor"; fail=$((fail+1)); }
check "export second page" 200 "$(code -b "$JAR" "$BASE/api/memories/export?limit=1&cursor=$CURSOR")"
[[ "$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).memories.length))' < "$BODY")" == "1" ]] && { echo "PASS export cursor returns next record"; pass=$((pass+1)); } || { echo "FAIL export cursor next record"; fail=$((fail+1)); }

check "delete first synthetic memory" 200 "$(code -b "$JAR" -X DELETE -H "Origin: $BASE" "$BASE/api/memories/$ID1")"
check "delete second synthetic memory" 200 "$(code -b "$JAR" -X DELETE -H "Origin: $BASE" "$BASE/api/memories/$ID2")"

# Offline UPSERT -> replay -> operation-id collision -> stale-version conflict -> DELETE -> replay.
check "create sync fixture" 201 "$(json_post '{"kind":"PROJECT","memory_key":"m17-sync","content":"Synthetic sync fixture before offline update.","provenance":"USER","confidence":1}')"
SYNC_ID="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).memory.id))' < "$BODY")"
OP1="$(node -e 'console.log(require("crypto").randomUUID())')"
SYNC_BODY="{\"operations\":[{\"operation_id\":\"$OP1\",\"action\":\"UPSERT\",\"memory_id\":\"$SYNC_ID\",\"base_version\":1,\"memory\":{\"kind\":\"PROJECT\",\"memory_key\":\"m17-sync\",\"content\":\"Synthetic offline update applied once.\",\"provenance\":\"USER\",\"confidence\":1,\"status\":\"CONFIRMED\"}}]}"
check "offline upsert applies" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$SYNC_BODY" "$BASE/api/sync/memories")"
grep -q '"applied":true' "$BODY" && { echo "PASS sync upsert applied"; pass=$((pass+1)); } || { echo "FAIL sync upsert applied"; fail=$((fail+1)); }
check "sync upsert increments revision" 2 "$(sql_value "SELECT version AS r FROM memories WHERE id='$SYNC_ID';")"
check "replayed offline operation is idempotent" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$SYNC_BODY" "$BASE/api/sync/memories")"
grep -q '"replayed":true' "$BODY" && { echo "PASS duplicate delivery returns receipt"; pass=$((pass+1)); } || { echo "FAIL duplicate delivery receipt"; fail=$((fail+1)); }
REUSED_BODY="${SYNC_BODY/Synthetic offline update applied once/Synthetic different content}"
check "operation id cannot be reused for different content" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$REUSED_BODY" "$BASE/api/sync/memories")"
grep -q 'operation_id_reused' "$BODY" && { echo "PASS changed payload is rejected"; pass=$((pass+1)); } || { echo "FAIL changed payload rejection"; fail=$((fail+1)); }
OP2="$(node -e 'console.log(require("crypto").randomUUID())')"
STALE_BODY="{\"operations\":[{\"operation_id\":\"$OP2\",\"action\":\"UPSERT\",\"memory_id\":\"$SYNC_ID\",\"base_version\":1,\"memory\":{\"kind\":\"PROJECT\",\"memory_key\":\"m17-sync\",\"content\":\"Stale device content.\",\"provenance\":\"USER\",\"confidence\":1,\"status\":\"CONFIRMED\"}}]}"
check "stale device update returns conflict" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$STALE_BODY" "$BASE/api/sync/memories")"
grep -q '"version_conflict"' "$BODY" && grep -q '"version":2' "$BODY" && { echo "PASS conflict includes current server revision"; pass=$((pass+1)); } || { echo "FAIL conflict includes server revision"; fail=$((fail+1)); }
OP3="$(node -e 'console.log(require("crypto").randomUUID())')"
DELETE_BODY="{\"operations\":[{\"operation_id\":\"$OP3\",\"action\":\"DELETE\",\"memory_id\":\"$SYNC_ID\",\"base_version\":2}]}"
check "offline delete applies with expected revision" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$DELETE_BODY" "$BASE/api/sync/memories")"
check "sync delete removes memory" 0 "$(sql_value "SELECT COUNT(*) AS r FROM memories WHERE id='$SYNC_ID';")"
check "offline delete replay is idempotent" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$DELETE_BODY" "$BASE/api/sync/memories")"
grep -q '"replayed":true' "$BODY" && { echo "PASS delete replay returns receipt"; pass=$((pass+1)); } || { echo "FAIL delete replay receipt"; fail=$((fail+1)); }

echo "RESULT: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
