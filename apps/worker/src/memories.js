import { json, readJsonBody } from "./security.js";

const MAX_MEMORY_BODY_BYTES = 16 * 1024;
const MAX_CONTENT_CHARS = 8000;
const MAX_QUERY_CHARS = 200;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 50;

export const MEMORY_KINDS = Object.freeze([
  "PERSONAL_PREFERENCE",
  "PROJECT",
  "KNOWLEDGE",
  "PROCEDURAL",
  "EPISODIC",
]);

export const MEMORY_STATUSES = Object.freeze([
  "CONFIRMED",
  "PROPOSED",
  "UNKNOWN",
  "SUPERSEDED",
  "REJECTED",
]);

const PROVENANCE_VALUES = new Set(["USER", "SYSTEM", "MODEL", "WEB", "FILE", "TASK"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_FIELDS = new Set([
  "kind", "memory_key", "content", "project_id", "source_ref",
  "provenance", "confidence", "status",
]);

// Heuristics only: they block common credential formats, not every possible secret.
const SECRET_PATTERNS = [
  /AIza[0-9A-Za-z_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/i,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:api[_-]?key|password|passwd|access[_-]?token|refresh[_-]?token|session[_-]?cookie)\s*[:=]\s*[^\s,;]{6,}/i,
];

function looksSecretLike(value) {
  return typeof value === "string" && SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

export function validateMemoryInput(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { error: "invalid_request" };
  }

  for (const key of Object.keys(data)) {
    if (!ALLOWED_FIELDS.has(key)) return { error: "unknown_or_forbidden_field" };
  }

  if (typeof data.kind !== "string" || !MEMORY_KINDS.includes(data.kind)) {
    return { error: "invalid_kind" };
  }
  if (typeof data.content !== "string") return { error: "invalid_content" };
  const content = data.content.trim();
  if (!content || content.length > MAX_CONTENT_CHARS) return { error: "invalid_content_length" };

  const memoryKey = data.memory_key === undefined || data.memory_key === null
    ? null
    : typeof data.memory_key === "string" ? data.memory_key.trim() : undefined;
  if (memoryKey === undefined || (memoryKey !== null && memoryKey.length > 120)) {
    return { error: "invalid_memory_key" };
  }

  const projectId = data.project_id === undefined || data.project_id === null
    ? null
    : data.project_id;
  if (projectId !== null && (typeof projectId !== "string" || !UUID_RE.test(projectId))) {
    return { error: "invalid_project_id" };
  }

  const sourceRef = data.source_ref === undefined || data.source_ref === null
    ? null
    : typeof data.source_ref === "string" ? data.source_ref.trim() : undefined;
  if (sourceRef === undefined || (sourceRef !== null && sourceRef.length > 1000)) {
    return { error: "invalid_source_ref" };
  }

  const provenance = data.provenance === undefined ? "USER" : data.provenance;
  if (typeof provenance !== "string" || !PROVENANCE_VALUES.has(provenance)) {
    return { error: "invalid_provenance" };
  }

  const confidence = data.confidence === undefined || data.confidence === null
    ? null
    : data.confidence;
  if (confidence !== null && (
    typeof confidence !== "number" || !Number.isFinite(confidence) ||
    confidence < 0 || confidence > 1
  )) {
    return { error: "invalid_confidence" };
  }

  const status = data.status === undefined ? "CONFIRMED" : data.status;
  if (typeof status !== "string" || !MEMORY_STATUSES.includes(status)) {
    return { error: "invalid_status" };
  }

  if ([content, memoryKey, sourceRef, provenance].some(looksSecretLike)) {
    return { error: "secret_like_content_rejected" };
  }

  return {
    value: {
      kind: data.kind,
      memory_key: memoryKey,
      content,
      project_id: projectId,
      source_ref: sourceRef,
      provenance,
      confidence,
      status,
    },
  };
}

function methodNotAllowed(allow) {
  return json({ error: "method_not_allowed" }, 405, { Allow: allow });
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function isValidUuid(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

async function listMemories(url, db) {
  const params = url.searchParams;
  const allowedParams = new Set(["q", "project_id", "kind", "status", "limit"]);
  for (const key of params.keys()) {
    if (!allowedParams.has(key)) return json({ error: "unknown_query_parameter" }, 400);
  }

  const clauses = [];
  const values = [];
  const q = params.get("q");
  if (q !== null) {
    const clean = q.trim();
    if (!clean || clean.length > MAX_QUERY_CHARS) {
      return json({ error: "invalid_query" }, 400);
    }
    const pattern = "%" + escapeLike(clean) + "%";
    clauses.push("(content LIKE ? ESCAPE '\\' OR memory_key LIKE ? ESCAPE '\\' OR source_ref LIKE ? ESCAPE '\\')");
    values.push(pattern, pattern, pattern);
  }

  const projectId = params.get("project_id");
  if (projectId !== null) {
    if (!isValidUuid(projectId)) return json({ error: "invalid_project_id" }, 400);
    clauses.push("project_id = ?");
    values.push(projectId);
  }

  const kind = params.get("kind");
  if (kind !== null) {
    if (!MEMORY_KINDS.includes(kind)) return json({ error: "invalid_kind" }, 400);
    clauses.push("kind = ?");
    values.push(kind);
  }

  const status = params.get("status");
  if (status !== null) {
    if (!MEMORY_STATUSES.includes(status)) return json({ error: "invalid_status" }, 400);
    clauses.push("status = ?");
    values.push(status);
  }

  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? DEFAULT_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    return json({ error: "invalid_limit" }, 400);
  }

  const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
  const result = await db.prepare(
    `SELECT id, project_id, kind, memory_key, content, source_ref, provenance,
            confidence, status, version, created_at, updated_at
     FROM memories ${where}
     ORDER BY updated_at DESC, id DESC
     LIMIT ?`
  ).bind(...values, limit).all();

  return json({ memories: result.results || [], limit });
}

async function createMemory(request, db) {
  const body = await readJsonBody(request, MAX_MEMORY_BODY_BYTES);
  if (body.error === "too_large") return json({ error: "payload_too_large" }, 413);
  if (body.error) return json({ error: "bad_request" }, 400);

  const checked = validateMemoryInput(body.data);
  if (checked.error) return json({ error: checked.error }, 400);
  const memory = checked.value;

  if (memory.project_id) {
    const project = await db.prepare("SELECT id FROM projects WHERE id = ?")
      .bind(memory.project_id).first();
    if (!project) return json({ error: "project_not_found" }, 404);
  }

  const id = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare(
      `INSERT INTO memories
        (id, project_id, kind, memory_key, content, source_ref, provenance,
         confidence, status, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    ).bind(
      id, memory.project_id, memory.kind, memory.memory_key, memory.content,
      memory.source_ref, memory.provenance, memory.confidence, memory.status, now, now
    ),
    db.prepare(
      "INSERT INTO memory_events (id, memory_id, event_type, details_json, created_at) VALUES (?, ?, 'CREATED', ?, ?)",
    ).bind(crypto.randomUUID(), id, JSON.stringify({ provenance: memory.provenance, status: memory.status, version: 1 }), now),
  ]);

  const saved = await db.prepare(
    `SELECT id, project_id, kind, memory_key, content, source_ref, provenance,
            confidence, status, version, created_at, updated_at
     FROM memories WHERE id = ?`
  ).bind(id).first();

  return json({ memory: saved }, 201);
}

async function getMemory(id, db) {
  if (!isValidUuid(id)) return json({ error: "not_found" }, 404);
  const memory = await db.prepare(
    `SELECT id, project_id, kind, memory_key, content, source_ref, provenance,
            confidence, status, version, created_at, updated_at
     FROM memories WHERE id = ?`
  ).bind(id).first();
  if (!memory) return json({ error: "not_found" }, 404);
  return json({ memory });
}

async function updateMemory(request, id, db) {
  if (!isValidUuid(id)) return json({ error: "not_found" }, 404);
  const body = await readJsonBody(request, MAX_MEMORY_BODY_BYTES);
  if (body.error === "too_large") return json({ error: "payload_too_large" }, 413);
  if (body.error) return json({ error: "bad_request" }, 400);

  const existing = await db.prepare(
    `SELECT id, project_id, kind, memory_key, content, source_ref, provenance,
            confidence, status, version, created_at, updated_at
     FROM memories WHERE id = ?`,
  ).bind(id).first();
  if (!existing) return json({ error: "not_found" }, 404);

  const requestBody = body.data;
  if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody)) {
    return json({ error: "invalid_request" }, 400);
  }
  const expectedVersion = requestBody.expected_version;
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    return json({ error: "expected_version_required" }, 400);
  }
  const patch = Object.fromEntries(Object.entries(requestBody).filter(([key]) => key !== "expected_version"));
  const fields = Object.keys(patch);
  if (!fields.length || fields.some((field) => !ALLOWED_FIELDS.has(field))) {
    return json({ error: "unknown_or_forbidden_field" }, 400);
  }
  if (Number(existing.version) !== expectedVersion) {
    return json({ error: "version_conflict", server_memory: existing }, 409);
  }
  const checked = validateMemoryInput({
    kind: existing.kind,
    memory_key: existing.memory_key,
    content: existing.content,
    project_id: existing.project_id,
    source_ref: existing.source_ref,
    provenance: existing.provenance,
    confidence: existing.confidence,
    status: existing.status,
    ...patch,
  });
  if (checked.error) return json({ error: checked.error }, 400);
  const memory = checked.value;

  if (memory.project_id) {
    const project = await db.prepare("SELECT id FROM projects WHERE id = ?")
      .bind(memory.project_id).first();
    if (!project) return json({ error: "project_not_found" }, 404);
  }

  const now = Math.floor(Date.now() / 1000);
  const updated = await db.batch([
    db.prepare(
      `UPDATE memories SET project_id = ?, kind = ?, memory_key = ?, content = ?,
         source_ref = ?, provenance = ?, confidence = ?, status = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND version = ?`,
    ).bind(
      memory.project_id, memory.kind, memory.memory_key, memory.content,
      memory.source_ref, memory.provenance, memory.confidence, memory.status, now, id, expectedVersion,
    ),
    db.prepare(
      `INSERT INTO memory_events (id, memory_id, event_type, details_json, created_at)
       SELECT ?, ?, 'UPDATED', ?, ? WHERE changes() = 1`,
    ).bind(crypto.randomUUID(), id, JSON.stringify({ fields_changed: fields.sort(), version: expectedVersion + 1 }), now),
  ]);
  if (updated[0]?.meta?.changes !== 1) {
    const serverMemory = await db.prepare(
      "SELECT id, project_id, kind, memory_key, content, source_ref, provenance, confidence, status, version, created_at, updated_at FROM memories WHERE id = ?",
    ).bind(id).first();
    return json({ error: "version_conflict", server_memory: serverMemory || null }, 409);
  }
  return getMemory(id, db);
}

async function exportMemories(url, db) {
  for (const key of url.searchParams.keys()) {
    if (key !== "limit" && key !== "cursor") return json({ error: "unknown_query_parameter" }, 400);
  }
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null ? 100 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) {
    return json({ error: "invalid_limit" }, 400);
  }
  const cursor = url.searchParams.get("cursor");
  let result;
  if (cursor !== null) {
    const split = cursor.indexOf(":");
    const updatedAt = Number(cursor.slice(0, split));
    const id = cursor.slice(split + 1);
    if (split < 1 || !Number.isSafeInteger(updatedAt) || !isValidUuid(id)) {
      return json({ error: "invalid_cursor" }, 400);
    }
    result = await db.prepare(
      `SELECT id, project_id, kind, memory_key, content, source_ref, provenance,
              confidence, status, version, created_at, updated_at
       FROM memories
       WHERE updated_at < ? OR (updated_at = ? AND id < ?)
       ORDER BY updated_at DESC, id DESC LIMIT ?`,
    ).bind(updatedAt, updatedAt, id, limit + 1).all();
  } else {
    result = await db.prepare(
      `SELECT id, project_id, kind, memory_key, content, source_ref, provenance,
              confidence, status, version, created_at, updated_at
       FROM memories ORDER BY updated_at DESC, id DESC LIMIT ?`,
    ).bind(limit + 1).all();
  }
  const rows = result.results || [];
  const hasMore = rows.length > limit;
  const memories = rows.slice(0, limit);
  const last = memories[memories.length - 1];
  return json({
    schema_version: 1,
    exported_at: Math.floor(Date.now() / 1000),
    memories,
    next_cursor: hasMore && last ? String(last.updated_at) + ":" + last.id : null,
  });
}

async function deleteMemory(id, db) {
  if (!isValidUuid(id)) return json({ error: "not_found" }, 404);
  const existing = await db.prepare("SELECT id FROM memories WHERE id = ?").bind(id).first();
  if (!existing) return json({ error: "not_found" }, 404);

  const now = Math.floor(Date.now() / 1000);
  const results = await db.batch([
    db.prepare(
      `DELETE FROM memories WHERE id = ?`
    ).bind(id),
    db.prepare(
      `INSERT INTO memory_events (id, memory_id, event_type, details_json, created_at)
       SELECT ?, ?, 'DELETED', '{}', ? WHERE changes() = 1`
    ).bind(crypto.randomUUID(), id, now),
  ]);
  if (results[0]?.meta?.changes !== 1) return json({ error: "not_found" }, 404);
  return json({ deleted: true, id });
}

export async function handleMemoriesRoute(request, env, url) {
  const db = env.aniket_ai_os_db;
  const path = url.pathname;

  if (path === "/api/memories") {
    if (request.method === "GET") return listMemories(url, db);
    if (request.method === "POST") return createMemory(request, db);
    return methodNotAllowed("GET, POST");
  }
  if (path === "/api/memories/export") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return exportMemories(url, db);
  }

  const id = path.slice("/api/memories/".length);
  if (!id || id.includes("/")) return json({ error: "not_found" }, 404);
  if (request.method === "GET") return getMemory(id, db);
  if (request.method === "PATCH") return updateMemory(request, id, db);
  if (request.method === "DELETE") return deleteMemory(id, db);
  return methodNotAllowed("GET, PATCH, DELETE");
}
