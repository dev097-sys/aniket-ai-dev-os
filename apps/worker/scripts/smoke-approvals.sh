#!/usr/bin/env bash
# Authenticated cloud approval API smoke tests against isolated local D1.
# Uses synthetic tasks/actions only; never executes the proposed action or calls an AI provider.
set -Eeuo pipefail
BASE="${BASE:-http://127.0.0.1:8787}"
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
post_proposal() {
  curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST \
    -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$1" "$BASE/api/approvals"
}
sql_exec() {
  "$WRANGLER_BIN" d1 execute "$DB" --local "${PERSIST_ARGS[@]}" --command "$1" >/dev/null
}
sql_value() {
  "$WRANGLER_BIN" d1 execute "$DB" --local "${PERSIST_ARGS[@]}" --json --command "$1" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const x=JSON.parse(s);function f(v){if(Array.isArray(v)){for(const a of v){const z=f(a);if(z!==undefined)return z;}}else if(v&&typeof v==="object"){if("r" in v)return v.r;for(const a of Object.values(v)){const z=f(a);if(z!==undefined)return z;}}}const v=f(x);if(v!==undefined)process.stdout.write(String(v));}catch(e){process.exitCode=2;}});'
}
seed_task() {
  local id now
  id="$(node -e 'console.log(require("crypto").randomUUID())')"
  now="$(date +%s)"
  sql_exec "INSERT INTO tasks (id, title, prompt, status, priority, agent_type, created_at, updated_at) VALUES ('$id','Approval smoke task','Synthetic test prompt','QUEUED',3,'general',$now,$now);"
  echo "$id"
}

check "list without session" 401 "$(code "$BASE/api/approvals")"
check "decision without session" 401 "$(code -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d '{"decision":"APPROVE"}' "$BASE/api/approvals/123e4567-e89b-42d3-a456-426614174000")"
check "login" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -c "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d "{\"password\":\"$PW\"}" "$BASE/api/login")"

TASK1="$(seed_task)"
BASE_PROPOSAL="{\"task_id\":\"$TASK1\",\"action_type\":\"send_email\",\"category\":\"EXTERNAL_WRITE\",\"summary\":\"Send a synthetic approval test message.\",\"payload\":{\"draft\":\"Synthetic text only.\"}}"
check "cross-origin proposal blocked" 403 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H 'Origin: http://evil.example' -H 'Content-Type: application/json' -d "$BASE_PROPOSAL" "$BASE/api/approvals")"

SECURITY_BODY="{\"task_id\":\"$TASK1\",\"action_type\":\"change_security_policy\",\"category\":\"SECURITY_CHANGE\",\"summary\":\"Synthetic blocked security action.\"}"
check "security change blocked" 403 "$(post_proposal "$SECURITY_BODY")"
grep -q '"status":"BLOCKED"' "$BODY" && { echo "PASS blocked response explicit"; pass=$((pass+1)); } || { echo "FAIL blocked response explicit"; fail=$((fail+1)); }
FINANCE_BODY="{\"task_id\":\"$TASK1\",\"action_type\":\"enable_paid_service\",\"category\":\"FINANCIAL\",\"summary\":\"Synthetic blocked paid action.\"}"
check "financial action blocked" 403 "$(post_proposal "$FINANCE_BODY")"
EXTERNAL_READ_BODY="{\"task_id\":\"$TASK1\",\"action_type\":\"search_web\",\"category\":\"EXTERNAL_READ\",\"summary\":\"Synthetic external-read test.\"}"
check "unallowlisted external read blocked" 403 "$(post_proposal "$EXTERNAL_READ_BODY")"
check "caller cannot supply approval flag" 400 "$(post_proposal "{\"task_id\":\"$TASK1\",\"action_type\":\"send_email\",\"category\":\"EXTERNAL_WRITE\",\"summary\":\"Test\",\"approved\":true}")"

check "external write creates pending approval" 201 "$(post_proposal "$BASE_PROPOSAL")"
APPROVAL1="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).approval.id||"")}catch(e){}})' < "$BODY")"
[[ -n "$APPROVAL1" ]] && { echo "PASS approval id returned"; pass=$((pass+1)); } || { echo "FAIL approval id returned"; fail=$((fail+1)); }
check "task pauses for approval" WAITING_FOR_APPROVAL "$(sql_value "SELECT status AS r FROM tasks WHERE id='$TASK1';")"
check "approval record pending" PENDING "$(sql_value "SELECT status AS r FROM approvals WHERE id='$APPROVAL1';")"
check "approval request event saved" 1 "$(sql_value "SELECT COUNT(*) AS r FROM task_events WHERE task_id='$TASK1' AND event_type='APPROVAL_REQUESTED';")"
check "waiting checkpoint persisted" 1 "$(sql_value "SELECT COUNT(*) AS r FROM tasks WHERE id='$TASK1' AND checkpoint_json LIKE '%WAITING_FOR_APPROVAL%';")"
check "pending list contains approval" 200 "$(code -b "$JAR" "$BASE/api/approvals?status=PENDING")"
grep -q "$APPROVAL1" "$BODY" && { echo "PASS pending list returns requested approval"; pass=$((pass+1)); } || { echo "FAIL pending list returns requested approval"; fail=$((fail+1)); }
check "cross-origin decision blocked" 403 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H 'Origin: http://evil.example' -H 'Content-Type: application/json' -d '{"decision":"APPROVE"}' "$BASE/api/approvals/$APPROVAL1")"
check "owner approval recorded" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d '{"decision":"APPROVE","note":"Synthetic owner test approval"}' "$BASE/api/approvals/$APPROVAL1")"
grep -q '"status":"APPROVED"' "$BODY" && { echo "PASS approval decision state returned"; pass=$((pass+1)); } || { echo "FAIL approval decision state returned"; fail=$((fail+1)); }
grep -q '"task_status":"QUEUED"' "$BODY" && { echo "PASS approved task queued for resume"; pass=$((pass+1)); } || { echo "FAIL approved task queued for resume"; fail=$((fail+1)); }
check "resume outbox persisted" 1 "$(sql_value "SELECT COUNT(*) AS r FROM sync_outbox WHERE entity_id='$TASK1' AND operation='DISPATCH_QUEUE';")"
check "workflow resumed event saved" 1 "$(sql_value "SELECT COUNT(*) AS r FROM task_events WHERE task_id='$TASK1' AND event_type='WORKFLOW_RESUMED';")"
check "duplicate decision rejected" 409 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d '{"decision":"APPROVE"}' "$BASE/api/approvals/$APPROVAL1")"
check "decision audit event saved" 1 "$(sql_value "SELECT COUNT(*) AS r FROM task_events WHERE task_id='$TASK1' AND event_type='APPROVAL_APPROVED';")"

TASK2="$(seed_task)"
BASE_PROPOSAL2="{\"task_id\":\"$TASK2\",\"action_type\":\"delete_archive\",\"category\":\"DESTRUCTIVE\",\"summary\":\"Synthetic expiry test.\"}"
check "second approval created" 201 "$(post_proposal "$BASE_PROPOSAL2")"
APPROVAL2="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).approval.id||"")}catch(e){}})' < "$BODY")"
sql_exec "UPDATE approvals SET expires_at=$(($(date +%s)-1)) WHERE id='$APPROVAL2';"
check "expired approval cannot be approved" 409 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d '{"decision":"APPROVE"}' "$BASE/api/approvals/$APPROVAL2")"
check "expired approval state persisted" EXPIRED "$(sql_value "SELECT status AS r FROM approvals WHERE id='$APPROVAL2';")"

TASK3="$(seed_task)"
BASE_PROPOSAL3="{\"task_id\":\"$TASK3\",\"action_type\":\"delete_temp_file\",\"category\":\"DESTRUCTIVE\",\"summary\":\"Synthetic rejection test.\"}"
check "third approval created" 201 "$(post_proposal "$BASE_PROPOSAL3")"
APPROVAL3="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).approval.id||"")}catch(e){}})' < "$BODY")"
check "owner rejection recorded" 200 "$(curl -s -o "$BODY" -w '%{http_code}' -b "$JAR" -X POST -H "Origin: $BASE" -H 'Content-Type: application/json' -d '{"decision":"REJECT","note":"Synthetic rejection test"}' "$BASE/api/approvals/$APPROVAL3")"
check "rejection state persisted" REJECTED "$(sql_value "SELECT status AS r FROM approvals WHERE id='$APPROVAL3';")"
check "rejected task cancelled" CANCELLED "$(sql_value "SELECT status AS r FROM tasks WHERE id='$TASK3';")"
check "workflow cancelled event saved" 1 "$(sql_value "SELECT COUNT(*) AS r FROM task_events WHERE task_id='$TASK3' AND event_type='WORKFLOW_CANCELLED';")"

echo "RESULT: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
