#!/usr/bin/env bash
# M19-M20 specialist ledger, deterministic evaluation and aggregate diagnostics.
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
sql_exec() { "$WRANGLER_BIN" d1 execute "$DB" --local "${PERSIST_ARGS[@]}" --command "$1" >/dev/null; }
sql_value() {
  "$WRANGLER_BIN" d1 execute "$DB" --local "${PERSIST_ARGS[@]}" --json --command "$1" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const x=JSON.parse(s);function f(v){if(Array.isArray(v)){for(const a of v){const z=f(a);if(z!==undefined)return z;}}else if(v&&typeof v==="object"){if("r" in v)return v.r;for(const a of Object.values(v)){const z=f(a);if(z!==undefined)return z;}}}const v=f(x);if(v!==undefined)process.stdout.write(String(v));}catch(e){process.exitCode=2;}});'
}
check "login" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -c "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "{\"password\":\"$PW\"}" "$BASE/api/login")"
check "agent registry" 200 "$(code -b "$JAR" "$BASE/api/agents")"
for role in general research study coding; do
  grep -q "\"id\":\"$role\"" "$BODY" && { echo "PASS registered role $role"; pass=$((pass+1)); } || { echo "FAIL registered role $role"; fail=$((fail+1)); }
done
grep -q '"shell_access":false' "$BODY" && grep -q '"unrestricted_network":false' "$BODY" && { echo "PASS agent profiles do not grant shell/network"; pass=$((pass+1)); } || { echo "FAIL agent capability limits"; fail=$((fail+1)); }

TASK_RESPONSE="$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d '{"title":"M19 synthetic study-role test","prompt":"Synthetic prompt for agent ledger test; no personal data.","agent_type":"study"}' "$BASE/api/tasks")"
check "create task with specialist role" 201 "$TASK_RESPONSE"
TASK_ID="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).id||""))' < "$BODY")"
RUN_ID="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).agent_run_id||""))' < "$BODY")"
[[ -n "$TASK_ID" && -n "$RUN_ID" ]] && { echo "PASS durable agent run ID returned"; pass=$((pass+1)); } || { echo "FAIL agent run ID returned"; fail=$((fail+1)); }
check "agent run detail API" 200 "$(code -b "$JAR" "$BASE/api/agents/runs/$RUN_ID")"
grep -q '"agent_type":"study"' "$BODY" && { echo "PASS run is bound to study specialist"; pass=$((pass+1)); } || { echo "FAIL run specialist binding"; fail=$((fail+1)); }
check "agent run list API" 200 "$(code -b "$JAR" "$BASE/api/agents/runs?limit=10")"
grep -q "$RUN_ID" "$BODY" && { echo "PASS run appears in ledger"; pass=$((pass+1)); } || { echo "FAIL run appears in ledger"; fail=$((fail+1)); }

SUCCESS_ID="$(node -e 'console.log(require("crypto").randomUUID())')"
SHORT_ID="$(node -e 'console.log(require("crypto").randomUUID())')"
NOW="$(date +%s)"
OUTPUT="Synthetic output for deterministic evaluation. This deliberately contains more than one hundred and twenty characters so the integrity and completeness heuristic can pass without making any factual accuracy claim."
sql_exec "INSERT INTO tasks (id, title, prompt, status, priority, agent_type, model_provider, model_name, output_text, created_at, updated_at) VALUES ('$SUCCESS_ID','Synthetic completed evaluation','Synthetic prompt only','COMPLETED',3,'general','fake-provider','fake-model','$OUTPUT',$NOW,$NOW);"
sql_exec "INSERT INTO tasks (id, title, prompt, status, priority, agent_type, output_text, created_at, updated_at) VALUES ('$SHORT_ID','Synthetic warning evaluation','Synthetic prompt only','COMPLETED',3,'general','Short output',$NOW,$NOW);"
check "run complete-task evaluation" 201 "$(code -b "$JAR" -X POST -H "Origin: $BASE" "$BASE/api/evaluations/tasks/$SUCCESS_ID")"
grep -q '"status":"PASS"' "$BODY" && grep -q '"score":100' "$BODY" && { echo "PASS deterministic success result"; pass=$((pass+1)); } || { echo "FAIL deterministic success result"; fail=$((fail+1)); }
EVAL_ID="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).evaluation.id||""))' < "$BODY")"
check "evaluation detail API" 200 "$(code -b "$JAR" "$BASE/api/evaluations/$EVAL_ID")"
grep -q 'does not verify factual accuracy' "$BODY" && { echo "PASS evaluation limitations are explicit"; pass=$((pass+1)); } || { echo "FAIL evaluation limitations"; fail=$((fail+1)); }
check "short output produces warning" 201 "$(code -b "$JAR" -X POST -H "Origin: $BASE" "$BASE/api/evaluations/tasks/$SHORT_ID")"
grep -q '"status":"WARN"' "$BODY" && { echo "PASS short output is not falsely labelled accurate"; pass=$((pass+1)); } || { echo "FAIL short output warning"; fail=$((fail+1)); }
check "evaluation history list" 200 "$(code -b "$JAR" "$BASE/api/evaluations?limit=10")"
check "aggregate diagnostics" 200 "$(code -b "$JAR" "$BASE/api/diagnostics")"
grep -q '"data_is_aggregate_only":true' "$BODY" && ! grep -q '"prompt"' "$BODY" && { echo "PASS diagnostics expose aggregate counts only"; pass=$((pass+1)); } || { echo "FAIL diagnostics privacy boundary"; fail=$((fail+1)); }
echo "RESULT: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
