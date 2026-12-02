#!/usr/bin/env bash
# Local smoke test for the recovery sweep. Needs: wrangler dev --local --port 8787 --test-scheduled
# Plants three UUID tasks in the LOCAL D1, fires the cron handler, checks the outcome, then deletes them.
set -u
BASE="${BASE:-http://localhost:8787}"
WRANGLER_BIN="${WRANGLER_BIN:-wrangler}"
DB=aniket_ai_os_db
pass=0; fail=0
check() {
  if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1))
  else echo "FAIL $1 (expected $2, got $3)"; fail=$((fail+1)); fi
}
sql() { "$WRANGLER_BIN" d1 execute "$DB" --local --command "$1" 2>&1; }
val() { sql "$1" | grep '"r"' | head -n 1 | sed 's/.*: "\(.*\)"/\1/'; }
uuid() { cat /proc/sys/kernel/random/uuid; }

A=$(uuid); B=$(uuid); C=$(uuid); N=$(date +%s)
cleanup() {
  sql "DELETE FROM sync_outbox WHERE id IN ('smk-ob-b','smk-ob-c'); DELETE FROM task_events WHERE task_id IN ('$A','$B','$C'); DELETE FROM tasks WHERE id IN ('$A','$B','$C');" > /dev/null
}
trap cleanup EXIT

ins() { sql "INSERT INTO tasks (id,title,prompt,status,created_at,updated_at) VALUES ('$1','sweep smoke','x','QUEUED',$2,$2);" > /dev/null; }
ob() { sql "INSERT INTO sync_outbox (id,entity_type,entity_id,operation,payload_json,status,created_at) VALUES ('$1','task','$2','DISPATCH_QUEUE',json_object('taskId','$2'),'PENDING',$3);" > /dev/null; }
ins "$A" $((N-700))
ins "$B" "$N"; ob smk-ob-b "$B" $((N-120))
ins "$C" "$N"; ob smk-ob-c "$C" "$N"

check "scheduled endpoint" 200 "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/__scheduled?cron=*%2F5+*+*+*+*")"

sa=""; sb=""
for i in $(seq 1 15); do
  sa=$(val "SELECT status AS r FROM tasks WHERE id='$A';")
  sb=$(val "SELECT status AS r FROM tasks WHERE id='$B';")
  [ "$sa" = COMPLETED ] && [ "$sb" = COMPLETED ] && break
  sleep 2
done
check "A (stuck QUEUED 700 s) completed" COMPLETED "$sa"
check "B (PENDING outbox 120 s) completed" COMPLETED "$sb"
check "B outbox marked SENT" SENT "$(val "SELECT status AS r FROM sync_outbox WHERE id='smk-ob-b';")"
check "C (fresh outbox) left PENDING" PENDING "$(val "SELECT status AS r FROM sync_outbox WHERE id='smk-ob-c';")"
check "C (fresh task) still QUEUED" QUEUED "$(val "SELECT status AS r FROM tasks WHERE id='$C';")"

echo "RESULT: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
