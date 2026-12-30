import { json } from "./security.js";

export const EVALUATOR_VERSION = "deterministic-v1";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_OUTPUT_CHARS = 50000;

export function evaluateTaskRecord(task) {
  const output = typeof task?.output_text === "string" ? task.output_text : "";
  const checks = [
    {
      id: "task_completed",
      severity: "hard",
      passed: task?.status === "COMPLETED",
      detail: task?.status === "COMPLETED" ? "Task reached COMPLETED." : "Task status is not COMPLETED.",
    },
    {
      id: "output_present",
      severity: "hard",
      passed: output.trim().length > 0,
      detail: output.trim().length > 0 ? "Output is non-empty." : "No output text was saved.",
    },
    {
      id: "output_within_limit",
      severity: "hard",
      passed: output.length <= MAX_OUTPUT_CHARS,
      detail: output.length <= MAX_OUTPUT_CHARS ? "Output is within the configured character limit." : "Output exceeds the configured limit.",
    },
    {
      id: "provider_metadata_present",
      severity: "warning",
      passed: Boolean(task?.model_provider && task?.model_name),
      detail: task?.model_provider && task?.model_name ? "Provider metadata is present." : "Provider metadata is incomplete.",
    },
    {
      id: "minimum_substance",
      severity: "warning",
      passed: output.trim().length >= 120,
      detail: output.trim().length >= 120 ? "Output exceeds the minimum substance heuristic." : "Output is short; owner review is recommended.",
    },
  ];
  const hardFailure = checks.some((check) => check.severity === "hard" && !check.passed);
  const warningFailure = checks.some((check) => check.severity === "warning" && !check.passed);
  const passedCount = checks.filter((check) => check.passed).length;
  return {
    evaluator_version: EVALUATOR_VERSION,
    status: hardFailure ? "FAIL" : warningFailure ? "WARN" : "PASS",
    score: Math.round((passedCount / checks.length) * 100),
    checks,
    limitations: "Deterministic completeness and integrity checks only. This evaluation does not verify factual accuracy, source quality, legal compliance or suitability for use.",
  };
}

function methodNotAllowed(allow) {
  return json({ error: "method_not_allowed" }, 405, { Allow: allow });
}

export async function handleEvaluationsRoute(request, env, url) {
  const path = url.pathname;
  const db = env.aniket_ai_os_db;

  if (path === "/api/evaluations") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    for (const key of url.searchParams.keys()) {
      if (key !== "limit" && key !== "status") return json({ error: "unknown_query_parameter" }, 400);
    }
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? 25 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return json({ error: "invalid_limit" }, 400);
    const status = url.searchParams.get("status");
    if (status !== null && !["PASS", "WARN", "FAIL"].includes(status)) return json({ error: "invalid_status" }, 400);
    const result = status
      ? await db.prepare(
        "SELECT id, task_id, evaluator_version, status, score, created_at FROM evaluation_runs WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?",
      ).bind(status, limit).all()
      : await db.prepare(
        "SELECT id, task_id, evaluator_version, status, score, created_at FROM evaluation_runs ORDER BY created_at DESC, id DESC LIMIT ?",
      ).bind(limit).all();
    return json({ evaluations: result.results || [], limit });
  }

  if (path.startsWith("/api/evaluations/tasks/")) {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const taskId = path.slice("/api/evaluations/tasks/".length);
    if (!UUID_RE.test(taskId)) return json({ error: "not_found" }, 404);
    const task = await db.prepare(
      "SELECT id, status, model_provider, model_name, output_text, error_code FROM tasks WHERE id = ?",
    ).bind(taskId).first();
    if (!task) return json({ error: "not_found" }, 404);
    const evaluation = evaluateTaskRecord(task);
    const id = crypto.randomUUID();
    const now = Math.floor(Date.now() / 1000);
    await db.prepare(
      "INSERT INTO evaluation_runs (id, task_id, evaluator_version, status, score, checks_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(
      id, taskId, evaluation.evaluator_version, evaluation.status, evaluation.score,
      JSON.stringify({ checks: evaluation.checks, limitations: evaluation.limitations }), now,
    ).run();
    return json({ evaluation: { id, task_id: taskId, ...evaluation, created_at: now } }, 201);
  }

  const id = path.slice("/api/evaluations/".length);
  if (!UUID_RE.test(id)) return json({ error: "not_found" }, 404);
  if (request.method !== "GET") return methodNotAllowed("GET");
  const row = await db.prepare(
    "SELECT id, task_id, evaluator_version, status, score, checks_json, created_at FROM evaluation_runs WHERE id = ?",
  ).bind(id).first();
  if (!row) return json({ error: "not_found" }, 404);
  let details = {};
  try { details = JSON.parse(row.checks_json); } catch {}
  return json({ evaluation: { ...row, ...details } });
}
