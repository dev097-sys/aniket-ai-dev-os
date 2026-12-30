#!/usr/bin/env bash
# Local recovery-sweep smoke test. It runs without a Gemini key and verifies re-dispatch + fail-closed consumption.
# Needs: wrangler dev --local --port 8787 --test-scheduled. Plants three UUID tasks in LOCAL D1 and cleans them up.
set -Eeuo pipefail
BASE="${BASE:-http://localhost:8787}"
WRANGLER_BIN="${WRANGLER_BIN:-wrangler}"
DB=aniket-ai-os-db
if [[ -f .dev.vars ]] && grep -q '^GEMINI_API_KEY=' .dev.vars; then
  echo "ERROR: refusing to run the recovery-sweep smoke test with a Gemini key; this test must never make a live model request."
  exit 2
fi
PERSIST_ARGS=()
if [[ -n "${WRANGLER_PERSIST_TO:-}" ]]; then
  PERSIST_ARGS+=(--persist-to "$WRANGLER_PERSIST_TO")
fi
pass=0; fail=0
check() {
  if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1))
  else echo "FAIL $1 (expected $2, got ${3:-<empty>})"; fail=$((fail+1)); fi
}
sql() {
  "$WRANGLER_BIN" d1 execute "$DB" --local "${PERSIST_ARGS[@]}" --json --command "$1"
}
val() {
  local output
  output="$(sql "$1")"
  printf '%s' "$output" | node -e '
    let s = "";
    process.stdin.on("data", d => s += d);
    process.stdin.on("end", () => {
      try {
        const root = JSON.parse(s);
        function find(value) {
          if (Array.isArray(value)) {
            for (const item of value) { const found = find(item); if (found !== undefined) return found; }
          } else if (value && typeof value === "object") {
            if (Object.prototype.hasOwnProperty.call(value, "r")) return value.r;
            for (const item of Object.values(value)) { const found = find(item); if (found !== undefined) return found; }
          }
          return undefined;
        }
        const result = find(root);
        if (result !== undefined && result !== null) process.stdout.write(String(result));
      } catch { process.exitCode = 2; }
    });
  '
}
uuid() { cat /proc/sys/kernel/random/uuid; }

A=$(uuid); B=$(uuid); C=$(uuid); D=$(uuid); N=$(date +%s)
cleanup() {
  sql "DELETE FROM sync_outbox WHERE id IN ('smk-ob-b','smk-ob-c'); DELETE FROM task_events WHERE task_id IN ('$A','$B','$C','$D'); DELETE FROM tasks WHERE id IN ('$A','$B','$C','$D');" >/dev/null || true
}
trap cleanup EXIT

ins() { sql "INSERT INTO tasks (id,title,prompt,status,created_at,updated_at) VALUES ('$1','sweep smoke','synthetic smoke prompt','QUEUED',$2,$2);" >/dev/null; }
ins_running() { sql "INSERT INTO tasks (id,title,prompt,status,attempt_count,lease_until,created_at,updated_at) VALUES ('$1','expired lease smoke','synthetic expired lease prompt','RUNNING',1,$2,$3,$2);" >/dev/null; }
ob() { sql "INSERT INTO sync_outbox (id,entity_type,entity_id,operation,payload_json,status,created_at) VALUES ('$1','task','$2','DISPATCH_QUEUE',json_object('taskId','$2'),'PENDING',$3);" >/dev/null; }
ins "$A" $((N-700))
ins "$B" "$N"; ob smk-ob-b "$B" $((N-120))
ins "$C" "$N"; ob smk-ob-c "$C" "$N"
ins_running "$D" $((N-700)) "$N"

check "fixture A inserted" 1 "$(val "SELECT COUNT(*) AS r FROM tasks WHERE id='$A';")"
check "fixture B inserted" 1 "$(val "SELECT COUNT(*) AS r FROM tasks WHERE id='$B';")"
check "fixture C inserted" 1 "$(val "SELECT COUNT(*) AS r FROM tasks WHERE id='$C';")"
check "fixture D expired lease inserted" 1 "$(val "SELECT COUNT(*) AS r FROM tasks WHERE id='$D' AND status='RUNNING' AND lease_until < $N;")"
check "fixture outbox rows inserted" 2 "$(val "SELECT COUNT(*) AS r FROM sync_outbox WHERE id IN ('smk-ob-b','smk-ob-c');")"

check "scheduled endpoint" 200 "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/__scheduled?cron=*%2F5+*+*+*+*")"

sa=""; sb=""; sd=""
for i in $(seq 1 15); do
  sa=$(val "SELECT status AS r FROM tasks WHERE id='$A';")
  sb=$(val "SELECT status AS r FROM tasks WHERE id='$B';")
  sd=$(val "SELECT status AS r FROM tasks WHERE id='$D';")
  [ "$sa" = FAILED ] && [ "$sb" = FAILED ] && [ "$sd" = FAILED ] && break
  sleep 2
done
check "A (stuck QUEUED 700 s) re-dispatched and failed closed" FAILED "$sa"
check "B (PENDING outbox 120 s) re-dispatched and failed closed" FAILED "$sb"
check "D (expired RUNNING lease) re-dispatched and failed closed" FAILED "$sd"
check "A missing-key failure classified" AUTHENTICATION "$(val "SELECT error_code AS r FROM tasks WHERE id='$A';")"
check "B missing-key failure classified" AUTHENTICATION "$(val "SELECT error_code AS r FROM tasks WHERE id='$B';")"
check "D missing-key failure classified" AUTHENTICATION "$(val "SELECT error_code AS r FROM tasks WHERE id='$D';")"
check "A claimed event recorded" 1 "$(val "SELECT COUNT(*) AS r FROM task_events WHERE task_id='$A' AND event_type='claimed';")"
check "B claimed event recorded" 1 "$(val "SELECT COUNT(*) AS r FROM task_events WHERE task_id='$B' AND event_type='claimed';")"
check "A failed event recorded" 1 "$(val "SELECT COUNT(*) AS r FROM task_events WHERE task_id='$A' AND event_type='failed';")"
check "B failed event recorded" 1 "$(val "SELECT COUNT(*) AS r FROM task_events WHERE task_id='$B' AND event_type='failed';")"
check "D claimed event recorded" 1 "$(val "SELECT COUNT(*) AS r FROM task_events WHERE task_id='$D' AND event_type='claimed';")"
check "D failed event recorded" 1 "$(val "SELECT COUNT(*) AS r FROM task_events WHERE task_id='$D' AND event_type='failed';")"
check "B outbox marked SENT" SENT "$(val "SELECT status AS r FROM sync_outbox WHERE id='smk-ob-b';")"
check "C (fresh outbox) left PENDING" PENDING "$(val "SELECT status AS r FROM sync_outbox WHERE id='smk-ob-c';")"
check "C (fresh task) still QUEUED" QUEUED "$(val "SELECT status AS r FROM tasks WHERE id='$C';")"

echo "RESULT: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
