import { json, readJsonBody, sha256Hex } from "./security.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ARTIFACT_BODY_BYTES = 56 * 1024;
const MAX_ARTIFACT_CONTENT_CHARS = 50000;
const MAX_ARTIFACT_COUNT = 500;
const MAX_ARTIFACT_STORE_BYTES = 25 * 1024 * 1024;
const utf8 = new TextEncoder();
const MEDIA_TYPES = new Set(["text/plain", "text/markdown", "application/json"]);
const FIELDS = new Set(["name", "media_type", "content", "project_id", "task_id"]);

export function validateArtifactInput(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "invalid_request" };
  if (Object.keys(data).some((key) => !FIELDS.has(key))) return { error: "unknown_or_forbidden_field" };
  if (typeof data.name !== "string" || !data.name.trim() || data.name.trim().length > 120) {
    return { error: "invalid_name" };
  }
  if (!MEDIA_TYPES.has(data.media_type)) return { error: "invalid_media_type" };
  if (typeof data.content !== "string" || !data.content.length ||
      data.content.length > MAX_ARTIFACT_CONTENT_CHARS) return { error: "invalid_content_length" };
  if (data.media_type === "application/json") {
    try { JSON.parse(data.content); } catch { return { error: "invalid_json_content" }; }
  }
  const projectId = data.project_id === undefined || data.project_id === null ? null : data.project_id;
  const taskId = data.task_id === undefined || data.task_id === null ? null : data.task_id;
  if (projectId !== null && (typeof projectId !== "string" || !UUID_RE.test(projectId))) {
    return { error: "invalid_project_id" };
  }
  if (taskId !== null && (typeof taskId !== "string" || !UUID_RE.test(taskId))) {
    return { error: "invalid_task_id" };
  }
  const sensitive = /AIza[0-9A-Za-z_-]{20,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:api[_-]?key|password|access[_-]?token)\s*[:=]\s*[^\s,;]{6,}/i;
  if (sensitive.test(data.content)) return { error: "secret_like_content_rejected" };
  return {
    value: {
      name: data.name.trim(),
      media_type: data.media_type,
      content: data.content,
      project_id: projectId,
      task_id: taskId,
    },
  };
}

function methodNotAllowed(allow) {
  return json({ error: "method_not_allowed" }, 405, { Allow: allow });
}

async function validateLinks(db, artifact) {
  if (artifact.project_id) {
    const row = await db.prepare("SELECT id FROM projects WHERE id = ?").bind(artifact.project_id).first();
    if (!row) return "project_not_found";
  }
  if (artifact.task_id) {
    const row = await db.prepare("SELECT id FROM tasks WHERE id = ?").bind(artifact.task_id).first();
    if (!row) return "task_not_found";
  }
  return null;
}

async function listArtifacts(url, db) {
  for (const key of url.searchParams.keys()) {
    if (key !== "project_id" && key !== "task_id" && key !== "q" && key !== "limit") {
      return json({ error: "unknown_query_parameter" }, 400);
    }
  }
  const clauses = [];
  const values = [];
  for (const key of ["project_id", "task_id"]) {
    const value = url.searchParams.get(key);
    if (value !== null) {
      if (!UUID_RE.test(value)) return json({ error: "invalid_" + key }, 400);
      clauses.push(key + " = ?");
      values.push(value);
    }
  }
  const query = url.searchParams.get("q");
  if (query !== null) {
    if (!query.trim() || query.length > 120) return json({ error: "invalid_query" }, 400);
    clauses.push("name LIKE ?");
    values.push("%" + query.trim().replace(/[\\%_]/g, "\\$&") + "%");
  }
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null ? 30 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return json({ error: "invalid_limit" }, 400);
  const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
  const result = await db.prepare(
    `SELECT id, project_id, task_id, name, media_type, content_sha256, version, created_at, updated_at
     FROM artifacts ${where} ORDER BY updated_at DESC, id DESC LIMIT ?`,
  ).bind(...values, limit).all();
  return json({ artifacts: result.results || [], limit });
}

async function getArtifact(id, db) {
  if (!UUID_RE.test(id)) return json({ error: "not_found" }, 404);
  const artifact = await db.prepare(
    "SELECT id, project_id, task_id, name, media_type, content, content_sha256, version, created_at, updated_at FROM artifacts WHERE id = ?",
  ).bind(id).first();
  return artifact ? json({ artifact }) : json({ error: "not_found" }, 404);
}

async function createArtifact(request, env) {
  const body = await readJsonBody(request, MAX_ARTIFACT_BODY_BYTES);
  if (body.error === "too_large") return json({ error: "payload_too_large" }, 413);
  if (body.error) return json({ error: "bad_request" }, 400);
  const checked = validateArtifactInput(body.data);
  if (checked.error) return json({ error: checked.error }, 400);
  const artifact = checked.value;
  const usage = await env.aniket_ai_os_db.prepare(
    "SELECT COUNT(*) AS count, COALESCE(SUM(length(CAST(content AS BLOB))), 0) AS bytes FROM artifacts",
  ).first();
  if (Number(usage?.count || 0) >= MAX_ARTIFACT_COUNT ||
      Number(usage?.bytes || 0) + utf8.encode(artifact.content).byteLength > MAX_ARTIFACT_STORE_BYTES) {
    return json({ error: "artifact_storage_limit" }, 413);
  }
  const linkError = await validateLinks(env.aniket_ai_os_db, artifact);
  if (linkError) return json({ error: linkError }, 404);
  const id = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const digest = await sha256Hex(artifact.content);
  const inserted = await env.aniket_ai_os_db.batch([
    env.aniket_ai_os_db.prepare(
      `INSERT INTO artifacts
       (id, project_id, task_id, name, media_type, content, content_sha256, version, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, 1, ?, ?
       WHERE (SELECT COUNT(*) FROM artifacts) < ?
         AND (SELECT COALESCE(SUM(length(CAST(content AS BLOB))), 0) FROM artifacts)
             + length(CAST(? AS BLOB)) <= ?`,
    ).bind(
      id, artifact.project_id, artifact.task_id, artifact.name, artifact.media_type,
      artifact.content, digest, now, now, MAX_ARTIFACT_COUNT, artifact.content, MAX_ARTIFACT_STORE_BYTES,
    ),
    env.aniket_ai_os_db.prepare(
      `INSERT INTO artifact_events (id, artifact_id, event_type, details_json, created_at)
       SELECT ?, ?, 'CREATED', ?, ? WHERE changes() = 1`,
    ).bind(crypto.randomUUID(), id, JSON.stringify({ version: 1, media_type: artifact.media_type }), now),
  ]);
  if (inserted[0]?.meta?.changes !== 1) {
    return json({ error: "artifact_storage_limit" }, 413);
  }
  return json({ id, created: true, version: 1, content_sha256: digest }, 201);
}

async function updateArtifact(request, id, db) {
  if (!UUID_RE.test(id)) return json({ error: "not_found" }, 404);
  const existing = await db.prepare("SELECT * FROM artifacts WHERE id = ?").bind(id).first();
  if (!existing) return json({ error: "not_found" }, 404);
  const body = await readJsonBody(request, MAX_ARTIFACT_BODY_BYTES);
  if (body.error === "too_large") return json({ error: "payload_too_large" }, 413);
  if (body.error) return json({ error: "bad_request" }, 400);
  if (!body.data || typeof body.data !== "object" || Array.isArray(body.data) ||
      !Object.keys(body.data).length ||
      Object.keys(body.data).some((key) => key !== "expected_version" && !FIELDS.has(key))) {
    return json({ error: "invalid_request" }, 400);
  }
  const expectedVersion = body.data.expected_version;
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    return json({ error: "expected_version_required" }, 400);
  }
  if (Number(existing.version) !== expectedVersion) {
    return json({ error: "version_conflict", server_version: existing.version }, 409);
  }
  const patch = Object.fromEntries(Object.entries(body.data).filter(([key]) => key !== "expected_version"));
  const checked = validateArtifactInput({
    name: existing.name,
    media_type: existing.media_type,
    content: existing.content,
    project_id: existing.project_id,
    task_id: existing.task_id,
    ...patch,
  });
  if (checked.error) return json({ error: checked.error }, 400);
  const artifact = checked.value;
  const usage = await db.prepare(
    "SELECT COALESCE(SUM(length(CAST(content AS BLOB))), 0) AS bytes FROM artifacts WHERE id <> ?",
  ).bind(id).first();
  if (Number(usage?.bytes || 0) + utf8.encode(artifact.content).byteLength > MAX_ARTIFACT_STORE_BYTES) {
    return json({ error: "artifact_storage_limit" }, 413);
  }
  const linkError = await validateLinks(db, artifact);
  if (linkError) return json({ error: linkError }, 404);
  const now = Math.floor(Date.now() / 1000);
  const digest = await sha256Hex(artifact.content);
  const version = Number(existing.version) + 1;
  const updated = await db.batch([
    db.prepare(
      `UPDATE artifacts SET project_id = ?, task_id = ?, name = ?, media_type = ?, content = ?,
       content_sha256 = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND version = ?
         AND (SELECT COALESCE(SUM(length(CAST(content AS BLOB))), 0) FROM artifacts WHERE id <> ?)
             + length(CAST(? AS BLOB)) <= ?`,
    ).bind(
      artifact.project_id, artifact.task_id, artifact.name, artifact.media_type,
      artifact.content, digest, now, id, expectedVersion, id, artifact.content, MAX_ARTIFACT_STORE_BYTES,
    ),
    db.prepare(
      `INSERT INTO artifact_events (id, artifact_id, event_type, details_json, created_at)
       SELECT ?, ?, 'UPDATED', ?, ? WHERE changes() = 1`,
    ).bind(crypto.randomUUID(), id, JSON.stringify({ version, media_type: artifact.media_type }), now),
  ]);
  if (updated[0]?.meta?.changes !== 1) {
    const current = await db.prepare("SELECT version FROM artifacts WHERE id = ?").bind(id).first();
    if (!current || Number(current.version) !== expectedVersion) {
      return json({ error: "version_conflict", server_version: current?.version ?? null }, 409);
    }
    return json({ error: "artifact_storage_limit" }, 413);
  }
  return getArtifact(id, db);
}

async function deleteArtifact(id, db) {
  if (!UUID_RE.test(id)) return json({ error: "not_found" }, 404);
  const now = Math.floor(Date.now() / 1000);
  const result = await db.batch([
    db.prepare("DELETE FROM artifacts WHERE id = ?").bind(id),
    db.prepare(
      "INSERT INTO artifact_events (id, artifact_id, event_type, details_json, created_at) SELECT ?, ?, 'DELETED', '{}', ? WHERE changes() = 1",
    ).bind(crypto.randomUUID(), id, now),
  ]);
  return result[0]?.meta?.changes === 1
    ? json({ deleted: true, id })
    : json({ error: "not_found" }, 404);
}

export async function handleArtifactsRoute(request, env, url) {
  const path = url.pathname;
  if (path === "/api/artifacts") {
    if (request.method === "GET") return listArtifacts(url, env.aniket_ai_os_db);
    if (request.method === "POST") return createArtifact(request, env);
    return methodNotAllowed("GET, POST");
  }
  const id = path.slice("/api/artifacts/".length);
  if (!id || id.includes("/")) return json({ error: "not_found" }, 404);
  if (request.method === "GET") return getArtifact(id, env.aniket_ai_os_db);
  if (request.method === "PATCH") return updateArtifact(request, id, env.aniket_ai_os_db);
  if (request.method === "DELETE") return deleteArtifact(id, env.aniket_ai_os_db);
  return methodNotAllowed("GET, PATCH, DELETE");
}
