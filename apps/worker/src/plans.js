import { json, readJsonBody } from "./security.js";
import { validatePlanProposal } from "./planner.js";
import { executePlan } from "./tool-executor.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PLAN_BODY_BYTES = 32 * 1024;
const MAX_LIST_LIMIT = 20;

function methodNotAllowed(allow) {
  return json({ error: "method_not_allowed" }, 405, { Allow: allow });
}

function parseJson(raw, fallback) {
  try { return JSON.parse(raw); } catch { return fallback; }
}

async function getPlan(db, id) {
  const plan = await db.prepare(
    "SELECT id, version, goal, status, budget_json, total_steps, created_at, updated_at, completed_at, failure_code " +
    "FROM plans WHERE id = ?",
  ).bind(id).first();
  if (!plan) return null;
  const result = await db.prepare(
    "SELECT id, step_key, step_order, tool_id, input_json, depends_on_json, status, result_json, error_code, created_at, started_at, completed_at " +
    "FROM plan_steps WHERE plan_id = ? ORDER BY step_order ASC",
  ).bind(id).all();
  return {
    id: plan.id,
    version: plan.version,
    goal: plan.goal,
    status: plan.status,
    budget: parseJson(plan.budget_json, {}),
    total_steps: plan.total_steps,
    created_at: plan.created_at,
    updated_at: plan.updated_at,
    completed_at: plan.completed_at,
    failure_code: plan.failure_code,
    steps: (result.results || []).map((step) => ({
      id: step.step_key,
      step_order: step.step_order,
      tool_id: step.tool_id,
      input: parseJson(step.input_json, {}),
      depends_on: parseJson(step.depends_on_json, []),
      status: step.status,
      result: step.result_json ? parseJson(step.result_json, null) : null,
      error_code: step.error_code,
      created_at: step.created_at,
      started_at: step.started_at,
      completed_at: step.completed_at,
    })),
  };
}

async function createPlan(request, env) {
  const body = await readJsonBody(request, MAX_PLAN_BODY_BYTES);
  if (body.error === "too_large") return json({ error: "payload_too_large" }, 413);
  if (body.error) return json({ error: "bad_request" }, 400);
  const checked = validatePlanProposal(body.data);
  if (checked.error) return json({ error: checked.error }, 400);

  const db = env.aniket_ai_os_db;
  const planId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const plan = checked.value;
  const statements = [
    db.prepare(
      "INSERT INTO plans (id, version, goal, status, budget_json, total_steps, created_at, updated_at) " +
      "VALUES (?1, ?2, ?3, 'READY', ?4, ?5, ?6, ?6)",
    ).bind(planId, plan.version, plan.goal, JSON.stringify(plan.budget), plan.steps.length, now),
  ];
  for (let index = 0; index < plan.steps.length; index++) {
    const step = plan.steps[index];
    statements.push(db.prepare(
      "INSERT INTO plan_steps (id, plan_id, step_key, step_order, tool_id, input_json, depends_on_json, status, created_at) " +
      "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'PENDING', ?8)",
    ).bind(
      crypto.randomUUID(),
      planId,
      step.step_id,
      index + 1,
      step.tool_id,
      JSON.stringify(step.input),
      JSON.stringify(step.depends_on),
      now,
    ));
  }
  statements.push(db.prepare(
    "INSERT INTO plan_events (id, plan_id, event_type, details_json, created_at) VALUES (?1, ?2, 'PLAN_CREATED', ?3, ?4)",
  ).bind(crypto.randomUUID(), planId, JSON.stringify({ steps: plan.steps.length, version: plan.version }), now));
  await db.batch(statements);
  return json({ plan: await getPlan(db, planId) }, 201);
}

async function listPlans(url, db) {
  for (const key of url.searchParams.keys()) {
    if (key !== "limit") return json({ error: "unknown_query_parameter" }, 400);
  }
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null ? 10 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    return json({ error: "invalid_limit" }, 400);
  }
  const result = await db.prepare(
    "SELECT id, version, goal, status, total_steps, created_at, updated_at, completed_at, failure_code " +
    "FROM plans ORDER BY created_at DESC, id DESC LIMIT ?",
  ).bind(limit).all();
  return json({ plans: result.results || [], limit });
}

async function cancelPlan(db, id) {
  const now = Math.floor(Date.now() / 1000);
  const result = await db.prepare(
    "UPDATE plans SET status = 'CANCELLED', updated_at = ?1, lease_token = NULL, lease_until = NULL " +
    "WHERE id = ?2 AND status IN ('READY', 'PAUSED')",
  ).bind(now, id).run();
  if (result.meta?.changes !== 1) {
    const plan = await getPlan(db, id);
    return plan
      ? json({ error: "plan_not_cancellable", status: plan.status }, 409)
      : json({ error: "not_found" }, 404);
  }
  await db.prepare(
    "INSERT INTO plan_events (id, plan_id, event_type, details_json, created_at) VALUES (?1, ?2, 'PLAN_CANCELLED', '{}', ?3)",
  ).bind(crypto.randomUUID(), id, now).run();
  return json({ cancelled: true, id });
}

export async function handlePlansRoute(request, env, url) {
  const db = env.aniket_ai_os_db;
  const path = url.pathname;
  if (path === "/api/plans") {
    if (request.method === "GET") return listPlans(url, db);
    if (request.method === "POST") return createPlan(request, env);
    return methodNotAllowed("GET, POST");
  }

  const suffix = path.slice("/api/plans/".length);
  const pieces = suffix.split("/");
  const id = pieces[0];
  if (!UUID_RE.test(id)) return json({ error: "not_found" }, 404);
  if (pieces.length === 1) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const plan = await getPlan(db, id);
    return plan ? json({ plan }) : json({ error: "not_found" }, 404);
  }
  if (pieces.length !== 2) return json({ error: "not_found" }, 404);
  if (pieces[1] === "run") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const result = await executePlan(env, id);
    const status = result.http_status || 200;
    const { http_status, ...payload } = result;
    return json(payload, status);
  }
  if (pieces[1] === "cancel") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return cancelPlan(db, id);
  }
  return json({ error: "not_found" }, 404);
}
