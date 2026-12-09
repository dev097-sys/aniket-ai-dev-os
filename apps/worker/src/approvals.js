import { json, readJsonBody } from "./security.js";
import {
  evaluateAction,
  isApprovedForExecution,
  validateActionProposal,
  containsSecretLikeText,
} from "./permissions.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 12 * 1024;
const MAX_NOTE_CHARS = 300;
const MAX_LIMIT = 50;
const VALID_STATUSES = new Set(["PENDING", "APPROVED", "REJECTED", "EXPIRED", "ALL"]);

function methodNotAllowed(allow) {
  return json({ error: "method_not_allowed" }, 405, { Allow: allow });
}

function parsePayload(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

async function expirePending(db, now) {
  await db.prepare(
    "UPDATE approvals SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at <= ?"
  ).bind(now).run();
}

async function listApprovals(url, db) {
  const params = url.searchParams;
  const allowed = new Set(["status", "limit"]);
  for (const key of params.keys()) {
    if (!allowed.has(key)) return json({ error: "unknown_query_parameter" }, 400);
  }

  const status = params.get("status") || "PENDING";
  if (!VALID_STATUSES.has(status)) return json({ error: "invalid_status" }, 400);
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? 25 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    return json({ error: "invalid_limit" }, 400);
  }

  await expirePending(db, Math.floor(Date.now() / 1000));
  const where = status === "ALL" ? "" : "WHERE a.status = ?";
  const statement = db.prepare(
    "SELECT a.id, a.task_id, a.action_type, a.payload_json, a.status, " +
    "a.requested_at, a.expires_at, a.decided_at, a.decision_note, " +
    "t.title AS task_title FROM approvals a LEFT JOIN tasks t ON t.id = a.task_id " +
    where + " ORDER BY a.requested_at DESC, a.id DESC LIMIT ?"
  );
  const result = status === "ALL"
    ? await statement.bind(limit).all()
    : await statement.bind(status, limit).all();

  const items = (result.results || []).map((row) => {
    const payload = parsePayload(row.payload_json);
    return {
      id: row.id,
      task_id: row.task_id,
      task_title: row.task_title || null,
      action_type: row.action_type,
      category: typeof payload.category === "string" ? payload.category : "UNKNOWN",
      summary: typeof payload.summary === "string" ? payload.summary : "",
      requested_by: typeof payload.requested_by === "string" ? payload.requested_by : "agent",
      status: row.status,
      requested_at: row.requested_at,
      expires_at: row.expires_at,
      decided_at: row.decided_at,
      decision_note: row.decision_note,
    };
  });
  return json({ approvals: items, limit, status });
}

async function createApproval(request, db) {
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body.error === "too_large") return json({ error: "payload_too_large" }, 413);
  if (body.error) return json({ error: "bad_request" }, 400);

  const checked = validateActionProposal(body.data);
  if (checked.error) return json({ error: checked.error }, 400);
  const result = await evaluateAction(db, checked.value);

  if (result.status === "PENDING_APPROVAL") {
    return json({
      approval: {
        id: result.approval_id,
        task_id: checked.value.task_id,
        action_type: checked.value.action_type,
        category: result.category,
        summary: checked.value.summary,
        status: "PENDING",
        expires_at: result.expires_at,
      },
      status: result.status,
    }, 201);
  }
  if (result.status === "ALLOWED") return json({ status: result.status, reason: result.reason });
  if (result.status === "NOT_FOUND") return json({ error: result.reason }, 404);
  if (result.status === "CONFLICT") return json({ error: result.reason, status: result.status }, 409);
  if (result.status === "BLOCKED") return json({ status: result.status, reason: result.reason }, 403);
  return json({ error: result.reason || "invalid_request" }, 400);
}

async function decideApproval(request, id, db) {
  if (!UUID_RE.test(id)) return json({ error: "not_found" }, 404);
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body.error === "too_large") return json({ error: "payload_too_large" }, 413);
  if (body.error) return json({ error: "bad_request" }, 400);

  for (const key of Object.keys(body.data)) {
    if (key !== "decision" && key !== "note") return json({ error: "unknown_or_forbidden_field" }, 400);
  }
  const decision = body.data.decision;
  const note = body.data.note === undefined ? "" : body.data.note;
  if (decision !== "APPROVE" && decision !== "REJECT") {
    return json({ error: "invalid_decision" }, 400);
  }
  if (typeof note !== "string" || note.trim().length > MAX_NOTE_CHARS) {
    return json({ error: "invalid_note" }, 400);
  }
  if (containsSecretLikeText(note)) return json({ error: "secret_like_note_rejected" }, 400);

  const now = Math.floor(Date.now() / 1000);
  const current = await db.prepare(
    "SELECT id, task_id, status, expires_at, action_type FROM approvals WHERE id = ?"
  ).bind(id).first();
  if (!current) return json({ error: "not_found" }, 404);
  if (current.status !== "PENDING") {
    return json({ error: "approval_not_pending", status: current.status }, 409);
  }
  if (current.expires_at <= now) {
    await db.prepare(
      "UPDATE approvals SET status = 'EXPIRED' WHERE id = ? AND status = 'PENDING' AND expires_at <= ?"
    ).bind(id, now).run();
    return json({ error: "approval_expired", status: "EXPIRED" }, 409);
  }

  const newStatus = decision === "APPROVE" ? "APPROVED" : "REJECTED";
  const results = await db.batch([
    db.prepare(
      "UPDATE approvals SET status = ?, decided_at = ?, decision_note = ? " +
      "WHERE id = ? AND status = 'PENDING' AND expires_at > ?"
    ).bind(newStatus, now, note.trim().slice(0, MAX_NOTE_CHARS), id, now),
    db.prepare(
      "INSERT INTO task_events (id, task_id, event_type, details_json, created_at) " +
      "SELECT ?, ?, ?, ?, ? WHERE changes() = 1"
    ).bind(
      crypto.randomUUID(), current.task_id, "APPROVAL_" + newStatus,
      JSON.stringify({ approval_id: id, action_type: current.action_type }), now,
    ),
  ]);

  if (results[0]?.meta?.changes !== 1) {
    const latest = await db.prepare("SELECT status FROM approvals WHERE id = ?").bind(id).first();
    return json({
      error: "approval_not_pending",
      status: latest?.status || "NOT_FOUND",
    }, latest ? 409 : 404);
  }

  return json({
    approval: {
      id,
      task_id: current.task_id,
      action_type: current.action_type,
      status: newStatus,
      decided_at: now,
    },
  });
}

export async function handleApprovalsRoute(request, env, url) {
  const db = env.aniket_ai_os_db;
  const path = url.pathname;

  if (path === "/api/approvals") {
    if (request.method === "GET") return listApprovals(url, db);
    if (request.method === "POST") return createApproval(request, db);
    return methodNotAllowed("GET, POST");
  }

  const id = path.slice("/api/approvals/".length);
  if (!id || id.includes("/")) return json({ error: "not_found" }, 404);
  if (request.method !== "POST") return methodNotAllowed("POST");
  return decideApproval(request, id, db);
}

// Re-export the internal check for future server-side tool executors and tests.
export { isApprovedForExecution };
