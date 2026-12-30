// Queue consumer: idempotent task claiming + server-side model execution.
import { TASK_STATUSES } from "./tasks.js";
import { invokeProvider, ProviderError } from "./provider-contract.mjs";
import { createGeminiProvider } from "./gemini-provider.mjs";
import { isApprovedForExecution } from "./permissions.js";
import { buildApprovalResumeContext, parseWorkflowCheckpoint } from "./workflow.js";
import { retrieveRelevantMemoryContext } from "./memory-context.js";
import { getAgentProfile, buildAgentContext } from "./agent-registry.js";

const MAX_ATTEMPTS = 5; // after this, the task FAILEDs for good
const LEASE_SECONDS = 300; // 5-minute claim lease
const MODEL_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_TOKENS = 1024;

function st(name) {
  const i = TASK_STATUSES.indexOf(name);
  if (i < 0) throw new Error("unknown status: " + name);
  return TASK_STATUSES[i];
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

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
      st("RUNNING"), now, now + LEASE_SECONDS, now, taskId,
      st("QUEUED"), st("RETRY_PENDING"), st("RUNNING"), now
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

async function setAgentRunStatus(db, taskId, status, details = {}) {
  const now = nowSec();
  const terminal = status === "COMPLETED" || status === "FAILED";
  await db.batch([
    db.prepare(
      "UPDATE agent_runs SET status = ?, started_at = CASE WHEN ? = 'RUNNING' THEN COALESCE(started_at, ?) ELSE started_at END, completed_at = CASE WHEN ? IN ('COMPLETED', 'FAILED') THEN ? ELSE completed_at END, updated_at = ? WHERE task_id = ?",
    ).bind(status, status, now, status, now, now, taskId),
    db.prepare(
      "INSERT INTO agent_run_events (id, agent_run_id, event_type, details_json, created_at) SELECT ?, id, ?, ?, ? FROM agent_runs WHERE task_id = ? AND changes() = 1",
    ).bind(crypto.randomUUID(), status, JSON.stringify(details), now, taskId),
  ]);
}


async function runTask(db, taskId, provider, attempt) {
  const task = await db
    .prepare("SELECT agent_type, prompt, checkpoint_json FROM tasks WHERE id = ?")
    .bind(taskId)
    .first();
  if (!task) throw new ProviderError("INVALID_REQUEST", "Task record is unavailable");

  const profile = getAgentProfile(task.agent_type);
  if (!profile) throw new ProviderError("INVALID_REQUEST", "Specialist role is unavailable");

  let checkpointContext;
  if (task.checkpoint_json) {
    const parsed = parseWorkflowCheckpoint(task.checkpoint_json);
    if (parsed.error || !parsed.value || parsed.value.state !== "OWNER_APPROVED") {
      throw new ProviderError("INVALID_REQUEST", "Workflow checkpoint is invalid or not approved");
    }
    const checkpoint = parsed.value;
    const approved = await isApprovedForExecution(db, checkpoint.approval_id, checkpoint.action.action_type);
    if (!approved) {
      throw new ProviderError("INVALID_REQUEST", "Owner approval is missing, mismatched, or expired");
    }
    checkpointContext = buildApprovalResumeContext(checkpoint);
  }

  let memoryContext = "";
  try {
    memoryContext = await retrieveRelevantMemoryContext(db, task.prompt);
  } catch (error) {
    // Memory is an enhancement, not a reason to lose an otherwise runnable task.
    // Log only the error class; never log stored memory content or the task prompt.
    console.error("memory context unavailable:", error && error.name);
  }
  const contextParts = [buildAgentContext(task.agent_type), checkpointContext, memoryContext].filter(Boolean);
  const boundedContext = contextParts.join("\n\n").slice(0, profile.budget.max_context_chars);
  const result = await invokeProvider(provider, {
    taskType: task.agent_type,
    prompt: task.prompt,
    context: boundedContext,
    maxOutputTokens: Math.min(MAX_OUTPUT_TOKENS, profile.budget.max_output_tokens),
    timeoutMs: Math.min(MODEL_TIMEOUT_MS, profile.budget.timeout_ms),
  });

  const now = nowSec();
  await db.batch([
    db
      .prepare(
        `UPDATE tasks SET status = ?, model_provider = ?, model_name = ?, output_text = ?,
           error_code = NULL, error_message = NULL, completed_at = ?, lease_until = NULL,
           updated_at = ? WHERE id = ? AND status = ? AND attempt_count = ?`
      )
      .bind(
        st("COMPLETED"), result.providerId, result.modelId, result.text,
        now, now, taskId, st("RUNNING"), attempt
      ),
    db
      .prepare(
        "INSERT INTO task_events (id, task_id, event_type, details_json, created_at) SELECT ?, ?, ?, ?, ? WHERE changes() = 1"
      )
      .bind(
        crypto.randomUUID(), taskId, "completed",
        JSON.stringify({
          providerId: result.providerId,
          modelId: result.modelId,
          ...(result.usage ? { usage: result.usage } : {}),
        }),
        now
      ),
    db.prepare(
      "UPDATE agent_runs SET status = 'COMPLETED', completed_at = ?, updated_at = ? WHERE task_id = ? AND EXISTS (SELECT 1 FROM tasks WHERE tasks.id = agent_runs.task_id AND tasks.status = ? AND tasks.attempt_count = ?)",
    ).bind(now, now, taskId, st("COMPLETED"), attempt),
    db.prepare(
      "INSERT INTO agent_run_events (id, agent_run_id, event_type, details_json, created_at) SELECT ?, id, 'COMPLETED', ?, ? FROM agent_runs WHERE task_id = ? AND changes() = 1",
    ).bind(crypto.randomUUID(), JSON.stringify({ provider: result.providerId, model: result.modelId }), now, taskId),
  ]);
}

async function failTask(db, taskId, reason, message = "Task could not be completed", attempt) {
  const now = nowSec();
  const results = await db.batch([
    db
      .prepare(
        "UPDATE tasks SET status = ?, error_code = ?, error_message = ?, lease_until = NULL, updated_at = ? WHERE id = ? AND status = ? AND attempt_count = ?"
      )
      .bind(st("FAILED"), reason, message, now, taskId, st("RUNNING"), attempt),
    db
      .prepare(
        "INSERT INTO task_events (id, task_id, event_type, details_json, created_at) SELECT ?, ?, ?, ?, ? WHERE changes() = 1"
      )
      .bind(crypto.randomUUID(), taskId, "failed", JSON.stringify({ reason }), now),
    db.prepare(
      "UPDATE agent_runs SET status = 'FAILED', completed_at = ?, updated_at = ? WHERE task_id = ? AND EXISTS (SELECT 1 FROM tasks WHERE tasks.id = agent_runs.task_id AND tasks.status = ? AND tasks.attempt_count = ?)",
    ).bind(now, now, taskId, st("FAILED"), attempt),
    db.prepare(
      "INSERT INTO agent_run_events (id, agent_run_id, event_type, details_json, created_at) SELECT ?, id, 'FAILED', ?, ? FROM agent_runs WHERE task_id = ? AND changes() = 1",
    ).bind(crypto.randomUUID(), JSON.stringify({ reason }), now, taskId),
  ]);
  return results[0]?.meta?.changes === 1;
}

async function scheduleRetry(db, taskId, reason, message, attempt) {
  const now = nowSec();
  const results = await db.batch([
    db
      .prepare(
        "UPDATE tasks SET status = ?, error_code = ?, error_message = ?, lease_until = NULL, updated_at = ? WHERE id = ? AND status = ? AND attempt_count = ?"
      )
      .bind(st("RETRY_PENDING"), reason, message, now, taskId, st("RUNNING"), attempt),
    db
      .prepare(
        "INSERT INTO task_events (id, task_id, event_type, details_json, created_at) SELECT ?, ?, ?, ?, ? WHERE changes() = 1"
      )
      .bind(
        crypto.randomUUID(), taskId, "retry_scheduled",
        JSON.stringify({ reason, attempt }), now
      ),
    db.prepare(
      "UPDATE agent_runs SET status = 'RETRY_PENDING', updated_at = ? WHERE task_id = ? AND EXISTS (SELECT 1 FROM tasks WHERE tasks.id = agent_runs.task_id AND tasks.status = ? AND tasks.attempt_count = ?)",
    ).bind(now, taskId, st("RETRY_PENDING"), attempt),
    db.prepare(
      "INSERT INTO agent_run_events (id, agent_run_id, event_type, details_json, created_at) SELECT ?, id, 'RETRY_PENDING', ?, ? FROM agent_runs WHERE task_id = ? AND changes() = 1",
    ).bind(crypto.randomUUID(), JSON.stringify({ reason, attempt }), now, taskId),
  ]);
  return results[0]?.meta?.changes === 1;
}

async function handleOne(msg, db, provider) {
  const taskId = msg.body && msg.body.taskId;
  if (typeof taskId !== "string" || taskId.length !== 36) {
    msg.ack();
    return;
  }

  let claimedAttempt = null;
  try {
    const claimed = await claimTask(db, taskId);
    if (!claimed) {
      msg.ack();
      return;
    }
    const row = await db.prepare("SELECT attempt_count FROM tasks WHERE id = ?").bind(taskId).first();
    claimedAttempt = row?.attempt_count ?? null;
    if (claimedAttempt !== null && claimedAttempt > MAX_ATTEMPTS) {
      await failTask(db, taskId, "attempt_limit_reached", "Maximum task attempts reached", claimedAttempt);
      msg.ack();
      return;
    }
    await addEvent(db, taskId, "claimed", { attempt: claimedAttempt ?? 1 });
    await setAgentRunStatus(db, taskId, "RUNNING", { attempt: claimedAttempt ?? 1 });
    await runTask(db, taskId, provider, claimedAttempt);
    msg.ack();
  } catch (err) {
    if (claimedAttempt === null) {
      console.error("queue error before claim:", err && err.name);
      msg.retry();
      return;
    }

    if (err instanceof ProviderError && !err.retryable) {
      await failTask(db, taskId, err.category, err.message, claimedAttempt);
      msg.ack();
      return;
    }

    const reason = err instanceof ProviderError ? err.category : "WORKER_ERROR";
    const safeMessage = err instanceof ProviderError
      ? err.message
      : "Task processing failed unexpectedly";
    const rescheduled = await scheduleRetry(db, taskId, reason, safeMessage, claimedAttempt);
    console.error("queue error:", err && err.name);
    if (rescheduled) msg.retry();
    else msg.ack(); // A newer attempt or terminal transition now owns the task.
  }
}

export async function handleTaskQueue(batch, env, options = {}) {
  const db = env.aniket_ai_os_db;
  // Production uses only the server-side Worker secret. This optional provider
  // argument exists for unit tests; there is no runtime fake-provider mode.
  const provider = options.provider ?? createGeminiProvider({ apiKey: env.GEMINI_API_KEY });
  await Promise.all(batch.messages.map((message) => handleOne(message, db, provider)));
}
