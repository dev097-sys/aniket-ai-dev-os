import { json, readJsonBody, sha256Hex } from "./security.js";
import { validateMemoryInput } from "./memories.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SYNC_BODY_BYTES = 96 * 1024;
const MAX_OPERATIONS = 20;

function isUuid(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

function parseStoredJson(value) {
  try { return JSON.parse(value); } catch { return null; }
}

async function getReceipt(db, operationId) {
  return db.prepare(
    "SELECT request_hash, response_json FROM sync_operations WHERE operation_id = ?",
  ).bind(operationId).first();
}

async function getMemory(db, id) {
  return db.prepare(
    "SELECT id, project_id, kind, memory_key, content, source_ref, provenance, confidence, status, version, created_at, updated_at FROM memories WHERE id = ?",
  ).bind(id).first();
}

export function validateSyncOperation(operation) {
  if (!operation || typeof operation !== "object" || Array.isArray(operation)) {
    return { error: "invalid_operation" };
  }
  const allowed = new Set(["operation_id", "action", "memory_id", "base_version", "memory"]);
  if (Object.keys(operation).some((key) => !allowed.has(key)) ||
      !isUuid(operation.operation_id) || !isUuid(operation.memory_id) ||
      !["UPSERT", "DELETE"].includes(operation.action)) {
    return { error: "invalid_operation" };
  }
  if (operation.base_version !== undefined && operation.base_version !== null &&
      (!Number.isSafeInteger(operation.base_version) || operation.base_version < 1)) {
    return { error: "invalid_base_version" };
  }
  if (operation.action === "UPSERT" &&
      (!operation.memory || typeof operation.memory !== "object" || Array.isArray(operation.memory))) {
    return { error: "invalid_memory" };
  }
  if (operation.action === "DELETE" && operation.memory !== undefined) {
    return { error: "delete_must_not_include_memory" };
  }
  return { value: operation };
}

async function persistConflict(db, operationId, requestHash, response, now) {
  await db.prepare(
    "INSERT OR IGNORE INTO sync_operations (operation_id, request_hash, response_json, created_at) VALUES (?, ?, ?, ?)",
  ).bind(operationId, requestHash, JSON.stringify(response), now).run();
  const receipt = await getReceipt(db, operationId);
  if (!receipt || receipt.request_hash !== requestHash) {
    return { operation_id: operationId, applied: false, conflict: true, error: "operation_id_reused" };
  }
  return parseStoredJson(receipt.response_json) || response;
}

async function applyOperation(db, operation) {
  const { operation_id, action, memory_id, base_version } = operation;
  const normalized = {
    action,
    memory_id,
    base_version: base_version ?? null,
    memory: action === "UPSERT" ? operation.memory : null,
  };
  const requestHash = await sha256Hex(JSON.stringify(normalized));
  const previous = await getReceipt(db, operation_id);
  if (previous) {
    if (previous.request_hash !== requestHash) {
      return { operation_id, applied: false, conflict: true, error: "operation_id_reused" };
    }
    return { ...parseStoredJson(previous.response_json), replayed: true };
  }

  const now = Math.floor(Date.now() / 1000);

  if (action === "UPSERT") {
    const checked = validateMemoryInput(operation.memory);
    if (checked.error) return { operation_id, applied: false, error: checked.error };
    const memory = checked.value;
    if (memory.project_id) {
      const project = await db.prepare("SELECT id FROM projects WHERE id = ?")
        .bind(memory.project_id).first();
      if (!project) return { operation_id, applied: false, error: "project_not_found" };
    }

    const current = await getMemory(db, memory_id);
    if ((!current && base_version !== null && base_version !== undefined) ||
        (current && (base_version === null || base_version === undefined ||
          Number(base_version) !== Number(current.version)))) {
      return persistConflict(db, operation_id, requestHash, {
        operation_id, memory_id, action, applied: false, conflict: true,
        error: "version_conflict", server_memory: current || null,
      }, now);
    }

    const nextVersion = current ? Number(current.version) + 1 : 1;
    const resultBody = {
      operation_id, memory_id, action, applied: true,
      created: !current, version: nextVersion, updated_at: now,
    };
    const write = current
      ? db.prepare(
        `UPDATE memories SET project_id = ?, kind = ?, memory_key = ?, content = ?,
           source_ref = ?, provenance = ?, confidence = ?, status = ?, version = version + 1,
           updated_at = ? WHERE id = ? AND version = ?`,
      ).bind(
        memory.project_id, memory.kind, memory.memory_key, memory.content, memory.source_ref,
        memory.provenance, memory.confidence, memory.status, now, memory_id, base_version,
      )
      : db.prepare(
        `INSERT OR IGNORE INTO memories
          (id, project_id, kind, memory_key, content, source_ref, provenance,
           confidence, status, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      ).bind(
        memory_id, memory.project_id, memory.kind, memory.memory_key, memory.content,
        memory.source_ref, memory.provenance, memory.confidence, memory.status, now, now,
      );

    const results = await db.batch([
      write,
      db.prepare(
        `INSERT INTO memory_events (id, memory_id, event_type, details_json, created_at)
         SELECT ?, ?, ?, ?, ? WHERE changes() = 1`,
      ).bind(
        crypto.randomUUID(), memory_id, current ? "SYNC_UPDATED" : "SYNC_CREATED",
        JSON.stringify({ operation_id, changed_fields: Object.keys(memory).sort(), version: nextVersion }), now,
      ),
      db.prepare(
        `INSERT INTO sync_operations (operation_id, request_hash, response_json, created_at)
         SELECT ?, ?, ?, ? WHERE changes() = 1`,
      ).bind(operation_id, requestHash, JSON.stringify(resultBody), now),
    ]);
    if (results[0]?.meta?.changes === 1) return resultBody;

    const serverMemory = await getMemory(db, memory_id);
    return persistConflict(db, operation_id, requestHash, {
      operation_id, memory_id, action, applied: false, conflict: true,
      error: "version_conflict", server_memory: serverMemory || null,
    }, now);
  }

  const current = await getMemory(db, memory_id);
  if (current && (base_version === null || base_version === undefined ||
      Number(base_version) !== Number(current.version))) {
    return persistConflict(db, operation_id, requestHash, {
      operation_id, memory_id, action, applied: false, conflict: true,
      error: "version_conflict", server_memory: current,
    }, now);
  }
  if (!current && base_version !== null && base_version !== undefined) {
    return persistConflict(db, operation_id, requestHash, {
      operation_id, memory_id, action, applied: false, conflict: true,
      error: "version_conflict", server_memory: null,
    }, now);
  }

  const resultBody = {
    operation_id, memory_id, action, applied: true,
    deleted: Boolean(current), updated_at: now,
  };
  if (!current) {
    await db.prepare(
      "INSERT INTO sync_operations (operation_id, request_hash, response_json, created_at) VALUES (?, ?, ?, ?)",
    ).bind(operation_id, requestHash, JSON.stringify(resultBody), now).run();
    return resultBody;
  }
  const results = await db.batch([
    db.prepare("DELETE FROM memories WHERE id = ? AND version = ?").bind(memory_id, base_version),
    db.prepare(
      `INSERT INTO memory_events (id, memory_id, event_type, details_json, created_at)
       SELECT ?, ?, 'SYNC_DELETED', ?, ? WHERE changes() = 1`,
    ).bind(crypto.randomUUID(), memory_id, JSON.stringify({ operation_id, version: base_version }), now),
    db.prepare(
      `INSERT INTO sync_operations (operation_id, request_hash, response_json, created_at)
       SELECT ?, ?, ?, ? WHERE changes() = 1`,
    ).bind(operation_id, requestHash, JSON.stringify(resultBody), now),
  ]);
  if (results[0]?.meta?.changes === 1) return resultBody;

  const serverMemory = await getMemory(db, memory_id);
  return persistConflict(db, operation_id, requestHash, {
    operation_id, memory_id, action, applied: false, conflict: true,
    error: "version_conflict", server_memory: serverMemory || null,
  }, now);
}

export async function handleMemorySyncRoute(request, env) {
  if (request.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405, { Allow: "POST" });
  }
  const body = await readJsonBody(request, MAX_SYNC_BODY_BYTES);
  if (body.error === "too_large") return json({ error: "payload_too_large" }, 413);
  if (body.error) return json({ error: "bad_request" }, 400);
  if (Object.keys(body.data).some((key) => key !== "operations")) {
    return json({ error: "unknown_or_forbidden_field" }, 400);
  }
  const operations = body.data.operations;
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > MAX_OPERATIONS) {
    return json({ error: "invalid_operation_count" }, 400);
  }
  for (const operation of operations) {
    const checked = validateSyncOperation(operation);
    if (checked.error) return json({ error: checked.error }, 400);
  }

  const results = [];
  for (const operation of operations) {
    try {
      results.push(await applyOperation(env.aniket_ai_os_db, operation));
    } catch (error) {
      const receipt = await getReceipt(env.aniket_ai_os_db, operation.operation_id);
      if (receipt) {
        const normalized = {
          action: operation.action,
          memory_id: operation.memory_id,
          base_version: operation.base_version ?? null,
          memory: operation.action === "UPSERT" ? operation.memory : null,
        };
        const hash = await sha256Hex(JSON.stringify(normalized));
        results.push(receipt.request_hash === hash
          ? { ...parseStoredJson(receipt.response_json), replayed: true }
          : { operation_id: operation.operation_id, applied: false, conflict: true, error: "operation_id_reused" });
      } else {
        throw error;
      }
    }
  }
  return json({
    results,
    applied_count: results.filter((item) => item.applied).length,
    conflict_count: results.filter((item) => item.conflict).length,
  });
}
