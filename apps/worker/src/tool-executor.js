import { getToolDefinition, validateToolInput } from "./tool-registry.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();
const LEASE_SECONDS = 120;

function escapeLike(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function safeErrorCode(error) {
  const allowed = new Set([
    "tool_not_available", "tool_capability_denied", "invalid_tool_input",
    "task_not_found", "tool_output_budget_exceeded", "dependency_not_completed",
    "plan_step_claim_conflict", "tool_execution_failed",
  ]);
  return error && allowed.has(error.code) ? error.code : "tool_execution_failed";
}

export async function executeReadOnlyTool(env, toolId, input) {
  const tool = getToolDefinition(toolId);
  if (!tool || !tool.enabled) throw Object.assign(new Error("tool_not_available"), { code: "tool_not_available" });
  if (tool.capability !== "READ_INTERNAL" || tool.side_effects || tool.network_access) {
    throw Object.assign(new Error("tool_capability_denied"), { code: "tool_capability_denied" });
  }
  const checked = validateToolInput(toolId, input);
  if (checked.error) throw Object.assign(new Error(checked.error), { code: "invalid_tool_input" });
  const db = env.aniket_ai_os_db;
  let data;

  if (toolId === "tasks.list") {
    const { limit, status } = checked.value;
    const sql = status
      ? "SELECT id, title, status, priority, agent_type, created_at, updated_at FROM tasks WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?"
      : "SELECT id, title, status, priority, agent_type, created_at, updated_at FROM tasks ORDER BY created_at DESC, id DESC LIMIT ?";
    const result = status
      ? await db.prepare(sql).bind(status, limit).all()
      : await db.prepare(sql).bind(limit).all();
    data = { tasks: result.results || [] };
  } else if (toolId === "tasks.get") {
    const row = await db.prepare(
      "SELECT id, title, status, priority, agent_type, output_text, error_code, created_at, updated_at " +
      "FROM tasks WHERE id = ?",
    ).bind(checked.value.task_id).first();
    if (!row) throw Object.assign(new Error("task_not_found"), { code: "task_not_found" });
    data = {
      task: {
        ...row,
        output_text: typeof row.output_text === "string" ? row.output_text.slice(0, 1200) : null,
      },
    };
  } else if (toolId === "memories.search") {
    const pattern = "%" + escapeLike(checked.value.query) + "%";
    const result = await db.prepare(
      "SELECT id, kind, memory_key, substr(content, 1, 900) AS content, provenance, confidence, updated_at " +
      "FROM memories WHERE status = 'CONFIRMED' AND (content LIKE ? ESCAPE '\\' OR memory_key LIKE ? ESCAPE '\\') " +
      "ORDER BY updated_at DESC, id DESC LIMIT ?",
    ).bind(pattern, pattern, checked.value.limit).all();
    data = { memories: result.results || [] };
  } else {
    throw Object.assign(new Error("tool_not_available"), { code: "tool_not_available" });
  }

  const result = {
    tool_id: tool.id,
    tool_version: tool.version,
    capability: tool.capability,
    data,
  };
  const outputBytes = encoder.encode(JSON.stringify(result)).byteLength;
  if (outputBytes > tool.max_output_bytes) {
    throw Object.assign(new Error("tool_output_budget_exceeded"), { code: "tool_output_budget_exceeded" });
  }
  return result;
}

async function getPlanSnapshot(db, planId) {
  const plan = await db.prepare(
    "SELECT id, version, goal, status, budget_json, total_steps, created_at, updated_at, completed_at, failure_code " +
    "FROM plans WHERE id = ?",
  ).bind(planId).first();
  if (!plan) return null;
  const result = await db.prepare(
    "SELECT id, step_key, step_order, tool_id, input_json, depends_on_json, status, result_json, error_code, created_at, started_at, completed_at " +
    "FROM plan_steps WHERE plan_id = ? ORDER BY step_order ASC",
  ).bind(planId).all();
  const parse = (raw, fallback) => {
    try { return JSON.parse(raw); } catch { return fallback; }
  };
  return {
    ...plan,
    budget: parse(plan.budget_json, {}),
    steps: (result.results || []).map((step) => ({
      id: step.step_key,
      row_id: step.id,
      step_key: step.step_key,
      step_order: step.step_order,
      tool_id: step.tool_id,
      input: parse(step.input_json, {}),
      depends_on: parse(step.depends_on_json, []),
      status: step.status,
      result: step.result_json ? parse(step.result_json, null) : null,
      error_code: step.error_code,
      created_at: step.created_at,
      started_at: step.started_at,
      completed_at: step.completed_at,
    })),
  };
}

async function recordPlanEvent(db, planId, eventType, details, now) {
  await db.prepare(
    "INSERT INTO plan_events (id, plan_id, event_type, details_json, created_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(crypto.randomUUID(), planId, eventType, JSON.stringify(details), now).run();
}

export async function executePlan(env, planId) {
  if (typeof planId !== "string" || !UUID_RE.test(planId)) {
    return { http_status: 404, error: "not_found" };
  }
  const db = env.aniket_ai_os_db;
  const now = Math.floor(Date.now() / 1000);
  const leaseToken = crypto.randomUUID();
  const lease = await db.prepare(
    "UPDATE plans SET status = 'RUNNING', lease_token = ?1, lease_until = ?2, updated_at = ?3, failure_code = NULL " +
    "WHERE id = ?4 AND (status IN ('READY', 'PAUSED') OR (status = 'RUNNING' AND lease_until <= ?3))",
  ).bind(leaseToken, now + LEASE_SECONDS, now, planId).run();

  if (lease.meta?.changes !== 1) {
    const existing = await getPlanSnapshot(db, planId);
    if (!existing) return { http_status: 404, error: "not_found" };
    if (existing.status === "COMPLETED") return { http_status: 200, plan: existing, replayed: true };
    return { http_status: 409, error: "plan_busy_or_not_runnable", status: existing.status };
  }

  // A stale RUNNING step is safe to retry because this registry contains only
  // deterministic reads. A failed step is also explicitly retryable by resuming.
  await db.prepare(
    "UPDATE plan_steps SET status = 'PENDING', started_at = NULL WHERE plan_id = ?1 AND status = 'RUNNING' " +
    "AND EXISTS (SELECT 1 FROM plans WHERE plans.id = plan_steps.plan_id AND plans.lease_token = ?2)",
  ).bind(planId, leaseToken).run();
  await db.prepare(
    "UPDATE plan_steps SET status = 'PENDING', started_at = NULL, error_code = NULL " +
    "WHERE plan_id = ?1 AND status = 'FAILED' " +
    "AND EXISTS (SELECT 1 FROM plans WHERE plans.id = plan_steps.plan_id AND plans.lease_token = ?2)",
  ).bind(planId, leaseToken).run();

  let snapshot = await getPlanSnapshot(db, planId);
  if (!snapshot) return { http_status: 404, error: "not_found" };
  const completed = new Set(snapshot.steps.filter((step) => step.status === "COMPLETED").map((step) => step.step_key));
  const executionStartedAt = Date.now();
  const maxExecutionMs = Math.max(1, Number(snapshot.budget?.max_execution_seconds) || 120) * 1000;

  for (const step of snapshot.steps) {
    if (step.status === "COMPLETED") continue;
    if (Date.now() - executionStartedAt >= maxExecutionMs) {
      const budgetAt = Math.floor(Date.now() / 1000);
      await db.prepare(
        "UPDATE plans SET status = 'PAUSED', lease_token = NULL, lease_until = NULL, failure_code = 'plan_execution_budget_exceeded', updated_at = ?1 WHERE id = ?2 AND lease_token = ?3",
      ).bind(budgetAt, planId, leaseToken).run();
      await recordPlanEvent(db, planId, "PLAN_BUDGET_EXCEEDED", { budget_seconds: maxExecutionMs / 1000 }, budgetAt);
      return { http_status: 200, plan: await getPlanSnapshot(db, planId) };
    }
    if (step.depends_on.some((dependency) => !completed.has(dependency))) {
      const failure = "dependency_not_completed";
      await db.prepare(
        "UPDATE plan_steps SET status = 'FAILED', error_code = ?1, completed_at = ?2 " +
        "WHERE id = ?3 AND plan_id = ?4 AND EXISTS (SELECT 1 FROM plans WHERE plans.id = plan_steps.plan_id AND plans.lease_token = ?5)",
      ).bind(failure, Math.floor(Date.now() / 1000), step.row_id, planId, leaseToken).run();
      await db.prepare(
        "UPDATE plans SET status = 'PAUSED', lease_token = NULL, lease_until = NULL, failure_code = ?1, updated_at = ?2 WHERE id = ?3 AND lease_token = ?4",
      ).bind(failure, Math.floor(Date.now() / 1000), planId, leaseToken).run();
      await recordPlanEvent(db, planId, "STEP_FAILED", { step_id: step.step_key, error_code: failure }, Math.floor(Date.now() / 1000));
      return { http_status: 200, plan: await getPlanSnapshot(db, planId) };
    }

    const stepNow = Math.floor(Date.now() / 1000);
    const heartbeat = await db.prepare(
      "UPDATE plans SET lease_until = ?1, updated_at = ?2 WHERE id = ?3 AND lease_token = ?4",
    ).bind(stepNow + LEASE_SECONDS, stepNow, planId, leaseToken).run();
    if (heartbeat.meta?.changes !== 1) {
      return { http_status: 409, error: "plan_lease_lost" };
    }
    const claim = await db.prepare(
      "UPDATE plan_steps SET status = 'RUNNING', started_at = ?1, error_code = NULL " +
      "WHERE id = ?2 AND plan_id = ?3 AND status = 'PENDING' " +
      "AND EXISTS (SELECT 1 FROM plans WHERE plans.id = plan_steps.plan_id AND plans.lease_token = ?4)",
    ).bind(stepNow, step.row_id, planId, leaseToken).run();
    if (claim.meta?.changes !== 1) {
      await db.prepare(
        "UPDATE plans SET status = 'PAUSED', lease_token = NULL, lease_until = NULL, failure_code = 'plan_step_claim_conflict', updated_at = ?1 WHERE id = ?2 AND lease_token = ?3",
      ).bind(stepNow, planId, leaseToken).run();
      return { http_status: 409, error: "plan_step_claim_conflict" };
    }

    try {
      const result = await executeReadOnlyTool(env, step.tool_id, step.input);
      const completedStep = await db.prepare(
        "UPDATE plan_steps SET status = 'COMPLETED', result_json = ?1, error_code = NULL, completed_at = ?2 " +
        "WHERE id = ?3 AND plan_id = ?4 AND status = 'RUNNING' " +
        "AND EXISTS (SELECT 1 FROM plans WHERE plans.id = plan_steps.plan_id AND plans.lease_token = ?5)",
      ).bind(JSON.stringify(result), Math.floor(Date.now() / 1000), step.row_id, planId, leaseToken).run();
      if (completedStep.meta?.changes !== 1) {
        return { http_status: 409, error: "plan_lease_lost" };
      }
      completed.add(step.step_key);
    } catch (error) {
      const code = safeErrorCode(error);
      const failedAt = Math.floor(Date.now() / 1000);
      const failedStep = await db.prepare(
        "UPDATE plan_steps SET status = 'FAILED', error_code = ?1, completed_at = ?2 " +
        "WHERE id = ?3 AND plan_id = ?4 AND status = 'RUNNING' " +
        "AND EXISTS (SELECT 1 FROM plans WHERE plans.id = plan_steps.plan_id AND plans.lease_token = ?5)",
      ).bind(code, failedAt, step.row_id, planId, leaseToken).run();
      if (failedStep.meta?.changes !== 1) {
        return { http_status: 409, error: "plan_lease_lost" };
      }
      await db.prepare(
        "UPDATE plans SET status = 'PAUSED', lease_token = NULL, lease_until = NULL, failure_code = ?1, updated_at = ?2 WHERE id = ?3 AND lease_token = ?4",
      ).bind(code, failedAt, planId, leaseToken).run();
      await recordPlanEvent(db, planId, "STEP_FAILED", { step_id: step.step_key, tool_id: step.tool_id, error_code: code }, failedAt);
      return { http_status: 200, plan: await getPlanSnapshot(db, planId) };
    }
  }

  const completedAt = Math.floor(Date.now() / 1000);
  const completedPlan = await db.prepare(
    "UPDATE plans SET status = 'COMPLETED', completed_at = ?1, updated_at = ?1, lease_token = NULL, lease_until = NULL, failure_code = NULL WHERE id = ?2 AND lease_token = ?3",
  ).bind(completedAt, planId, leaseToken).run();
  // Losing the lease at the final transition must never emit a false completion event.
  if (completedPlan.meta?.changes !== 1) {
    return { http_status: 409, error: "plan_lease_lost" };
  }
  await recordPlanEvent(db, planId, "PLAN_COMPLETED", { completed_steps: snapshot.steps.length }, completedAt);
  return { http_status: 200, plan: await getPlanSnapshot(db, planId) };
}
