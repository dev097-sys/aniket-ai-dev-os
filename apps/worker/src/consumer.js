// Queue consumer: idempotent task claiming + deterministic no-AI worker.
// Status names come ONLY from TASK_STATUSES in tasks.js.
import { TASK_STATUSES } from "./tasks.js";

const MAX_ATTEMPTS = 5; // after this, the task FAILEDs for good
const LEASE_SECONDS = 300; // 5-minute claim lease

// Validate against the shared list: never spell a status differently.
function st(name) {
  const i = TASK_STATUSES.indexOf(name);
  if (i < 0) throw new Error("unknown status: " + name);
  return TASK_STATUSES[i];
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

// Claim atomically: only QUEUED/RETRY_PENDING, or RUNNING with an expired
// lease, may transition to RUNNING. Returns true when THIS caller won.
async function claimTask(db, taskId) {
  const now = nowSec();
  const res = await db
    .prepare(
      `UPDATE tasks SET status = ?, attempt_count = attempt_count + 1,
         started_at = COALESCE(started_at, ?), lease_until = ?, updated_at = ?
       WHERE id = ? AND (
         status IN (?, ?) OR (status = ? AND (lease_until IS NULL OR lease_until < ?))
       )`
    )
    .bind(
      st("RUNNING"),
      now,
      now + LEASE_SECONDS,
      now,
      taskId,
      st("QUEUED"),
      st("RETRY_PENDING"),
      st("RUNNING"),
      now
    )
    .run();
  return res.meta.changes === 1;
}

async function addEvent(db, taskId, eventType, details = {}) {
  await db
    .prepare(
      "INSERT INTO task_events (id, task_id, event_type, details_json, created_at) VALUES (?, ?, ?, ?, ?)"
    )
    .bind(crypto.randomUUID(), taskId, eventType, JSON.stringify(details), nowSec())
    .run();
}

// Deterministic worker: no model call, always succeeds.
async function runTask(db, taskId) {
  const now = nowSec();
  await db.batch([
    db
      .prepare(
        `UPDATE tasks SET status = ?, completed_at = ?, lease_until = NULL,
           output_text = ?, updated_at = ? WHERE id = ?`
      )
      .bind(st("COMPLETED"), now, "Task reached the background worker successfully.", now, taskId),
    db
      .prepare(
        "INSERT INTO task_events (id, task_id, event_type, details_json, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .bind(crypto.randomUUID(), taskId, "completed", "{}", now),
  ]);
}

// Move to FAILED permanently once the attempt limit is spent.
async function failTask(db, taskId, reason) {
  const now = nowSec();
  await db.batch([
    db
      .prepare("UPDATE tasks SET status = ?, error_code = ?, lease_until = NULL, updated_at = ? WHERE id = ?")
      .bind(st("FAILED"), reason, now, taskId),
    db
      .prepare(
        "INSERT INTO task_events (id, task_id, event_type, details_json, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .bind(crypto.randomUUID(), taskId, "failed", JSON.stringify({ reason }), now),
  ]);
}

async function handleOne(msg, db) {
  const taskId = msg.body && msg.body.taskId;
  if (typeof taskId !== "string" || taskId.length !== 36) {
    msg.ack(); // malformed message: ack so it never comes back
    return;
  }
  let claimed = false;
  try {
    claimed = await claimTask(db, taskId);
    if (!claimed) {
      msg.ack(); // duplicate for a running/completed task: skip safely
      return;
    }
    const row = await db.prepare("SELECT attempt_count FROM tasks WHERE id = ?").bind(taskId).first();
    if (row && row.attempt_count > MAX_ATTEMPTS) {
      await failTask(db, taskId, "attempt_limit_reached");
      msg.ack();
      return;
    }
    await addEvent(db, taskId, "claimed", { attempt: row ? row.attempt_count : 1 });
    await runTask(db, taskId);
    msg.ack(); // ack only after state is persisted
  } catch (err) {
    // Release the lease so a healthy consumer can retry the task.
    const now = nowSec();
    await db
      .prepare("UPDATE tasks SET status = ?, lease_until = NULL, updated_at = ? WHERE id = ? AND status = ?")
      .bind(st("RETRY_PENDING"), now, taskId, st("RUNNING"))
      .run();
    console.error("queue error:", err && err.name);
    msg.retry();
  }
}

export async function handleTaskQueue(batch, env) {
  const db = env.aniket_ai_os_db;
  await Promise.all(batch.messages.map((m) => handleOne(m, db)));
}
