import { json } from "./security.js";
import { listAgentProfiles, getAgentProfile } from "./agent-registry.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function methodNotAllowed(allow) {
  return json({ error: "method_not_allowed" }, 405, { Allow: allow });
}

export async function handleAgentsRoute(request, env, url) {
  const path = url.pathname;
  if (path === "/api/agents") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return json({ agents: listAgentProfiles() });
  }

  if (path === "/api/agents/runs") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    for (const key of url.searchParams.keys()) {
      if (key !== "limit" && key !== "status") return json({ error: "unknown_query_parameter" }, 400);
    }
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? 25 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return json({ error: "invalid_limit" }, 400);
    const status = url.searchParams.get("status");
    const validStatuses = new Set(["QUEUED", "RUNNING", "RETRY_PENDING", "COMPLETED", "FAILED"]);
    if (status !== null && !validStatuses.has(status)) return json({ error: "invalid_status" }, 400);
    const result = status
      ? await env.aniket_ai_os_db.prepare(
        "SELECT r.id, r.task_id, r.agent_type, r.status, r.budget_json, r.created_at, r.started_at, r.completed_at, r.updated_at, t.title AS task_title FROM agent_runs r JOIN tasks t ON t.id = r.task_id WHERE r.status = ? ORDER BY r.created_at DESC, r.id DESC LIMIT ?",
      ).bind(status, limit).all()
      : await env.aniket_ai_os_db.prepare(
        "SELECT r.id, r.task_id, r.agent_type, r.status, r.budget_json, r.created_at, r.started_at, r.completed_at, r.updated_at, t.title AS task_title FROM agent_runs r JOIN tasks t ON t.id = r.task_id ORDER BY r.created_at DESC, r.id DESC LIMIT ?",
      ).bind(limit).all();
    return json({ runs: (result.results || []).map((row) => ({
      ...row,
      budget: (() => { try { return JSON.parse(row.budget_json); } catch { return {}; } })(),
    })), limit });
  }

  const id = path.slice("/api/agents/runs/".length);
  if (!UUID_RE.test(id)) return json({ error: "not_found" }, 404);
  if (request.method !== "GET") return methodNotAllowed("GET");
  const run = await env.aniket_ai_os_db.prepare(
    "SELECT r.id, r.task_id, r.agent_type, r.status, r.budget_json, r.created_at, r.started_at, r.completed_at, r.updated_at, t.title AS task_title, t.status AS task_status, t.model_provider, t.model_name, t.error_code FROM agent_runs r JOIN tasks t ON t.id = r.task_id WHERE r.id = ?",
  ).bind(id).first();
  if (!run) return json({ error: "not_found" }, 404);
  const profile = getAgentProfile(run.agent_type);
  return json({
    run: {
      ...run,
      budget: (() => { try { return JSON.parse(run.budget_json); } catch { return {}; } })(),
      profile: profile ? { id: profile.id, name: profile.name, description: profile.description } : null,
    },
  });
}
