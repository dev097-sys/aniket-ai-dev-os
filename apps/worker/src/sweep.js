// Recovery sweep (cron). Re-sends dispatch messages that were never sent or were lost.
// Safe to repeat: the consumer's atomic claim skips tasks that are running or finished.
import { TASK_STATUSES } from "./tasks.js";

const BATCH = 5; // max re-sends per source per run (protects the free-tier queue budget)
const OUTBOX_AGE = 60; // seconds before a PENDING outbox row is retried
const STUCK_AGE = 600; // seconds a task may sit QUEUED before it is re-sent
const EXPIRED_LEASE_COOLDOWN = 60; // seconds between recovery dispatch attempts

function st(name) {
  const i = TASK_STATUSES.indexOf(name);
  if (i < 0) throw new Error("unknown status: " + name);
  return TASK_STATUSES[i];
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

export async function sweepTasks(env) {
  const db = env.aniket_ai_os_db;
  const queue = env.aniket_ai_os_tasks;
  if (!db || !queue) {
    console.error("sweep: binding missing");
    return { outbox: 0, stuck: 0, expired: 0 };
  }
  const now = nowSec();
  let outbox = 0;
  let stuck = 0;
  let expired = 0;

  // Offline operation receipts are retained for 90 days. Older queued edits
  // still fail safely through memory-version compare-and-swap after expiry.
  try {
    const cleanup = await db.prepare(
      "DELETE FROM sync_operations WHERE created_at < ?",
    ).bind(now - 90 * 24 * 60 * 60).run();
    if (cleanup.meta?.changes) {
      console.log("sweep: expired offline sync receipts=" + cleanup.meta.changes);
    }
  } catch (error) {
    console.error("sweep sync receipt cleanup failed:", error && error.name);
  }

  // 1) Sends that failed at creation time (outbox still PENDING).
  const pending = await db
    .prepare(
      "SELECT id, entity_id FROM sync_outbox WHERE status = 'PENDING' AND operation = 'DISPATCH_QUEUE' AND entity_type = 'task' AND created_at < ? ORDER BY created_at LIMIT ?"
    )
    .bind(now - OUTBOX_AGE, BATCH)
    .all();
  for (const row of pending.results || []) {
    try {
      await queue.send({ taskId: row.entity_id });
      await db
        .prepare("UPDATE sync_outbox SET status = 'SENT', synced_at = ? WHERE id = ?")
        .bind(now, row.id)
        .run();
      await db
        .prepare("UPDATE tasks SET updated_at = ? WHERE id = ? AND status = ?")
        .bind(now, row.entity_id, st("QUEUED"))
        .run();
      outbox++;
    } catch (err) {
      console.error("sweep outbox send failed:", err && err.name);
    }
  }

  // 2) Messages sent but never consumed (task still QUEUED after STUCK_AGE).
  const rows = await db
    .prepare("SELECT id FROM tasks WHERE status = ? AND updated_at < ? ORDER BY updated_at LIMIT ?")
    .bind(st("QUEUED"), now - STUCK_AGE, BATCH)
    .all();
  for (const row of rows.results || []) {
    try {
      await queue.send({ taskId: row.id });
      // Bump updated_at so this task is not re-sent again until STUCK_AGE passes.
      await db
        .prepare("UPDATE tasks SET updated_at = ? WHERE id = ? AND status = ?")
        .bind(now, row.id, st("QUEUED"))
        .run();
      stuck++;
    } catch (err) {
      console.error("sweep stuck send failed:", err && err.name);
    }
  }

  // 3) A worker may have died after claiming a task. Re-dispatch only while
  // the same RUNNING lease is still expired; the conditional update is a CAS
  // guard against a concurrent reclaim/lease renewal. It also throttles repeats.
  const expiredRows = await db
    .prepare(
      "SELECT id FROM tasks WHERE status = ? AND lease_until IS NOT NULL AND lease_until < ? AND updated_at < ? ORDER BY lease_until LIMIT ?"
    )
    .bind(
      st("RUNNING"),
      now,
      now - EXPIRED_LEASE_COOLDOWN,
      BATCH
    )
    .all();
  for (const row of expiredRows.results || []) {
    try {
      const marked = await db
        .prepare(
          "UPDATE tasks SET updated_at = ? WHERE id = ? AND status = ? AND lease_until IS NOT NULL AND lease_until < ? AND updated_at < ?"
        )
        .bind(
          now,
          row.id,
          st("RUNNING"),
          now,
          now - EXPIRED_LEASE_COOLDOWN
        )
        .run();
      if (marked.meta?.changes !== 1) continue;

      await queue.send({ taskId: row.id });
      expired++;
    } catch (err) {
      console.error("sweep expired-lease send failed:", err && err.name);
    }
  }

  console.log("sweep: outbox=" + outbox + " stuck=" + stuck + " expired=" + expired);
  return { outbox, stuck, expired };
}
