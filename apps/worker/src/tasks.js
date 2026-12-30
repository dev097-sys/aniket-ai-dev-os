import { json, readJsonBody } from "./security.js";
import { getAgentProfile } from "./agent-registry.js";

// One shared list of task states. Never spell these differently elsewhere.
export const TASK_STATUSES = Object.freeze([
  "CREATED",
  "QUEUED",
  "RUNNING",
  "WAITING_FOR_APPROVAL",
  "WAITING_FOR_INPUT",
  "WAITING_FOR_PROVIDER",
  "VALIDATING",
  "COMPLETED",
  "RETRY_PENDING",
  "FAILED",
  "CANCELLED",
]);

const MAX_TASK_BODY_BYTES = 32 * 1024;
const TITLE_MAX = 200;
const PROMPT_MAX = 8000;
const LIST_LIMIT = 50;
const EVENT_LIMIT = 50;
const OUTPUT_PREVIEW_CHARS = 2000;
const ALLOWED_FIELDS = new Set(["title", "prompt", "project_id", "priority", "agent_type"]);
const ALLOWED_AGENT_TYPES = new Set(["general", "research", "study", "coding"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const nowSeconds = () => Math.floor(Date.now() / 1000);

// Returns {value} or {error}. The client may send only the five allowed fields.
export function validateTaskInput(data) {
  for (const key of Object.keys(data)) {
    if (!ALLOWED_FIELDS.has(key)) return { error: "unknown or forbidden field" };
  }
  if (typeof data.title !== "string") return { error: "title must be a string" };
  const title = data.title.trim();
  if (title.length < 1 || title.length > TITLE_MAX) {
    return { error: `title must be 1 to ${TITLE_MAX} characters` };
  }
  if (typeof data.prompt !== "string") return { error: "prompt must be a string" };
  const prompt = data.prompt.trim();
  if (prompt.length < 1 || prompt.length > PROMPT_MAX) {
    return { error: `prompt must be 1 to ${PROMPT_MAX} characters` };
  }
  if (data.project_id !== undefined && data.project_id !== null) {
    return { error: "project_id must be null" };
  }
  let priority = 3;
  if (data.priority !== undefined) {
    if (!Number.isInteger(data.priority) || data.priority < 1 || data.priority > 5) {
      return { error: "priority must be an integer from 1 to 5" };
    }
    priority = data.priority;
  }
  let agentType = "general";
  if (data.agent_type !== undefined) {
    if (typeof data.agent_type !== "string" || !ALLOWED_AGENT_TYPES.has(data.agent_type)) {
      return { error: "agent_type must be one of general, research, study, coding" };
    }
    agentType = data.agent_type;
  }
  return { value: { title, prompt, priority, agentType } };
}

function parseDetails(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function createTask(request, env) {
  const body = await readJsonBody(request, MAX_TASK_BODY_BYTES);
  if (body.error === "too_large") return json({ error: "payload_too_large" }, 413);
  if (body.error) return json({ error: "bad_request" }, 400);

  const checked = validateTaskInput(body.data);
  if (checked.error) return json({ error: "invalid_request", detail: checked.error }, 400);
  const { title, prompt, priority, agentType } = checked.value;

  const db = env.aniket_ai_os_db;
  const now = nowSeconds();
  const taskId = crypto.randomUUID();
  const outboxId = crypto.randomUUID();
  const agentRunId = crypto.randomUUID();
  const agentProfile = getAgentProfile(agentType);
  if (!agentProfile) return json({ error: "agent_type_not_available" }, 400);

  // One atomic batch: task, specialist run, first events and dispatch outbox row.
  await db.batch([
    db
      .prepare(
        `INSERT INTO tasks (id, project_id, title, prompt, status, priority, agent_type, created_at, updated_at)
         VALUES (?1, NULL, ?2, ?3, 'QUEUED', ?4, ?5, ?6, ?6)`,
      )
      .bind(taskId, title, prompt, priority, agentType, now),
    db.prepare(
      "INSERT INTO agent_runs (id, task_id, agent_type, status, budget_json, created_at, updated_at) VALUES (?, ?, ?, 'QUEUED', ?, ?, ?)",
    ).bind(agentRunId, taskId, agentType, JSON.stringify(agentProfile.budget), now, now),
    db.prepare(
      "INSERT INTO agent_run_events (id, agent_run_id, event_type, details_json, created_at) VALUES (?, ?, 'QUEUED', ?, ?)",
    ).bind(crypto.randomUUID(), agentRunId, JSON.stringify({ role: agentType }), now),
    db
      .prepare(
        `INSERT INTO task_events (id, task_id, event_type, details_json, created_at)
         VALUES (?1, ?2, 'created', ?3, ?4)`,
      )
      .bind(crypto.randomUUID(), taskId, JSON.stringify({ status: "QUEUED", agent_type: agentType, agent_run_id: agentRunId }), now),
    db
      .prepare(
        `INSERT INTO sync_outbox (id, entity_type, entity_id, operation, payload_json, status, created_at)
         VALUES (?1, 'task', ?2, 'DISPATCH_QUEUE', ?3, 'PENDING', ?4)`,
      )
      .bind(outboxId, taskId, JSON.stringify({ taskId }), now),
  ]);

  // The task is now durable. Only then send it to the queue.
  let dispatched = false;
  try {
    await env.aniket_ai_os_tasks.send({ taskId });
    dispatched = true;
  } catch (err) {
    console.error("queue send failed:", err && err.name);
    try {
      await db
        .prepare(
          `INSERT INTO task_events (id, task_id, event_type, details_json, created_at)
           VALUES (?1, ?2, 'dispatch_failed', ?3, ?4)`,
        )
        .bind(crypto.randomUUID(), taskId, JSON.stringify({ operation: "DISPATCH_QUEUE" }), nowSeconds())
        .run();
    } catch (err2) {
      console.error("dispatch event failed:", err2 && err2.name);
    }
  }

  if (dispatched) {
    try {
      await db
        .prepare("UPDATE sync_outbox SET status = 'SENT', synced_at = ?1 WHERE id = ?2")
        .bind(nowSeconds(), outboxId)
        .run();
    } catch (err) {
      console.error("outbox mark failed:", err && err.name);
    }
  }

  return json({ id: taskId, status: "QUEUED", dispatched, agent_run_id: agentRunId, agent_type: agentType }, 201);
}

async function listTasks(env) {
  const { results } = await env.aniket_ai_os_db
    .prepare(
      `SELECT t.id, t.title, t.status, t.priority, t.agent_type, t.created_at, t.started_at, t.completed_at,
              t.updated_at, t.error_code, substr(t.output_text, 1, ${OUTPUT_PREVIEW_CHARS}) AS output_text,
              r.id AS agent_run_id, r.status AS agent_run_status
       FROM tasks t LEFT JOIN agent_runs r ON r.task_id = t.id
       ORDER BY t.created_at DESC, t.id DESC LIMIT ${LIST_LIMIT}`,
    )
    .all();
  return json({ tasks: results });
}

async function getTask(env, id) {
  const db = env.aniket_ai_os_db;
  const task = await db
    .prepare(
      `SELECT id, project_id, title, prompt, status, priority, agent_type, model_provider,
              model_name, output_text, output_json, error_code, error_message, attempt_count,
              created_at, started_at, completed_at, updated_at
       FROM tasks WHERE id = ?1`,
    )
    .bind(id)
    .first();
  if (!task) return json({ error: "not_found" }, 404);
  const agentRun = await db.prepare(
    "SELECT id, agent_type, status, budget_json, created_at, started_at, completed_at, updated_at FROM agent_runs WHERE task_id = ?",
  ).bind(id).first();
  const { results } = await db
    .prepare(
      `SELECT id, event_type, details_json, created_at FROM task_events
       WHERE task_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ${EVENT_LIMIT}`,
    )
    .bind(id)
    .all();
  const events = results.map((e) => ({
    id: e.id,
    event_type: e.event_type,
    details: parseDetails(e.details_json),
    created_at: e.created_at,
  }));
  return json({ task, agent_run: agentRun ? { ...agentRun, budget: parseDetails(agentRun.budget_json) } : null, events });
}

// Called only after the session guard has passed.
export async function handleTasksRoute(request, env, path) {
  if (path === "/api/tasks") {
    if (request.method === "GET") return listTasks(env);
    if (request.method === "POST") return createTask(request, env);
    return json({ error: "method_not_allowed" }, 405, { Allow: "GET, POST" });
  }
  const id = path.slice("/api/tasks/".length);
  if (!UUID_RE.test(id)) return json({ error: "not_found" }, 404);
  if (request.method !== "GET") {
    return json({ error: "method_not_allowed" }, 405, { Allow: "GET" });
  }
  return getTask(env, id);
}
