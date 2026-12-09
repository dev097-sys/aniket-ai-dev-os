// Backend-enforced action policy and approval checks.
import { createApprovalCheckpoint } from "./workflow.js";
// This module never trusts an "approved" flag supplied by a client or model.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PAYLOAD_BYTES = 3000;
const MAX_NESTING = 6;
const MAX_OBJECT_KEYS = 50;
const MAX_ARRAY_ITEMS = 100;

export const ACTION_POLICY = Object.freeze({
  READ_INTERNAL: "ALLOW",
  WRITE_INTERNAL: "ALLOW",
  EXTERNAL_READ: "ALLOW_ALLOWLISTED",
  EXTERNAL_WRITE: "REQUIRE_APPROVAL",
  DESTRUCTIVE: "REQUIRE_APPROVAL",
  SECURITY_CHANGE: "BLOCK",
  FINANCIAL: "BLOCK",
});

// Keep empty until an external read tool has been reviewed and explicitly allowlisted.
export const ALLOWED_EXTERNAL_READ_ACTIONS = Object.freeze([]);

const ALLOWED_CATEGORIES = new Set(Object.keys(ACTION_POLICY));
const ALLOWED_FIELDS = new Set([
  "task_id", "action_type", "category", "summary", "payload", "requested_by",
]);
const FORBIDDEN_PAYLOAD_KEYS = new Set([
  "approved", "is_approved", "approval_id", "approval_token",
  "authorization", "execute_now", "bypass_approval",
]);
const SECRET_PATTERNS = [
  /AIza[0-9A-Za-z_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/i,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:api[_-]?key|password|passwd|access[_-]?token|refresh[_-]?token|session[_-]?cookie)\s*[:=]\s*[^\s,;]{6,}/i,
];

export function containsSecretLikeText(value) {
  return typeof value === "string" && SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

function inspectPayload(value, depth = 0) {
  if (depth > MAX_NESTING) return "payload_too_deep";
  if (value === null || typeof value === "boolean") return null;
  if (typeof value === "number") return Number.isFinite(value) ? null : "invalid_payload_number";
  if (typeof value === "string") {
    if (value.length > 2000) return "payload_string_too_long";
    if (containsSecretLikeText(value)) return "secret_like_payload_rejected";
    return null;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ITEMS) return "payload_array_too_large";
    for (const item of value) {
      const error = inspectPayload(item, depth + 1);
      if (error) return error;
    }
    return null;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length > MAX_OBJECT_KEYS) return "payload_object_too_large";
    for (const key of keys) {
      if (FORBIDDEN_PAYLOAD_KEYS.has(key.toLowerCase())) return "approval_metadata_forbidden";
      if (key.length > 100) return "payload_key_too_long";
      const error = inspectPayload(value[key], depth + 1);
      if (error) return error;
    }
    return null;
  }
  return "invalid_payload_value";
}

export function validateActionProposal(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { error: "invalid_request" };
  }
  for (const key of Object.keys(data)) {
    if (!ALLOWED_FIELDS.has(key)) return { error: "unknown_or_forbidden_field" };
  }

  if (typeof data.task_id !== "string" || !UUID_RE.test(data.task_id)) {
    return { error: "invalid_task_id" };
  }
  if (typeof data.action_type !== "string") return { error: "invalid_action_type" };
  const actionType = data.action_type.trim();
  if (!actionType || actionType.length > 80) return { error: "invalid_action_type" };

  if (typeof data.category !== "string" || !ALLOWED_CATEGORIES.has(data.category)) {
    return { error: "invalid_category" };
  }
  if (typeof data.summary !== "string") return { error: "invalid_summary" };
  const summary = data.summary.trim();
  if (!summary || summary.length > 300) return { error: "invalid_summary" };

  const requestedBy = data.requested_by === undefined ? "agent" : data.requested_by;
  if (typeof requestedBy !== "string" || !requestedBy.trim() || requestedBy.trim().length > 60) {
    return { error: "invalid_requested_by" };
  }

  if ([actionType, summary, requestedBy.trim()].some(containsSecretLikeText)) {
    return { error: "secret_like_text_rejected" };
  }

  const payload = data.payload === undefined ? {} : data.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { error: "invalid_payload" };
  }
  const payloadError = inspectPayload(payload);
  if (payloadError) return { error: payloadError };

  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    return { error: "invalid_payload" };
  }
  if (new TextEncoder().encode(serialized).byteLength > MAX_PAYLOAD_BYTES) {
    return { error: "payload_too_large" };
  }

  return {
    value: {
      task_id: data.task_id,
      action_type: actionType,
      category: data.category,
      summary,
      requested_by: requestedBy.trim(),
      payload,
    },
  };
}

async function addPolicyEvent(db, taskId, eventType, details, now) {
  await db.prepare(
    "INSERT INTO task_events (id, task_id, event_type, details_json, created_at) " +
    "SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ?)"
  ).bind(
    crypto.randomUUID(), taskId, eventType, JSON.stringify(details), now, taskId,
  ).run();
}

export async function evaluateAction(db, proposal, now = Math.floor(Date.now() / 1000)) {
  const checked = validateActionProposal(proposal);
  if (checked.error) return { allowed: false, status: "INVALID", reason: checked.error };
  const action = checked.value;
  const task = await db.prepare("SELECT id, status FROM tasks WHERE id = ?")
    .bind(action.task_id).first();
  if (!task) return { allowed: false, status: "NOT_FOUND", reason: "TASK_NOT_FOUND" };
  const rule = ACTION_POLICY[action.category];

  if (rule === "BLOCK") {
    const reason = action.category === "FINANCIAL"
      ? "FINANCIAL_ACTIONS_BLOCKED_ZERO_BUDGET"
      : "SECURITY_CHANGES_REQUIRE_DIRECT_OWNER_ACTION";
    await addPolicyEvent(db, action.task_id, "ACTION_BLOCKED", {
      action_type: action.action_type, category: action.category, reason,
    }, now);
    return { allowed: false, status: "BLOCKED", category: action.category, reason };
  }

  if (rule === "ALLOW_ALLOWLISTED" && !ALLOWED_EXTERNAL_READ_ACTIONS.includes(action.action_type)) {
    const reason = "EXTERNAL_READ_NOT_ALLOWLISTED";
    await addPolicyEvent(db, action.task_id, "ACTION_BLOCKED", {
      action_type: action.action_type, category: action.category, reason,
    }, now);
    return { allowed: false, status: "BLOCKED", category: action.category, reason };
  }

  if (rule === "ALLOW" || rule === "ALLOW_ALLOWLISTED") {
    await addPolicyEvent(db, action.task_id, "ACTION_ALLOWED", {
      action_type: action.action_type, category: action.category,
    }, now);
    return { allowed: true, status: "ALLOWED", category: action.category, reason: "POLICY_ALLOWED" };
  }

  const approvalId = crypto.randomUUID();
  const expiresAt = now + 3600;
  const approvalPayload = JSON.stringify({
    category: action.category,
    summary: action.summary,
    requested_by: action.requested_by,
    expires_at: expiresAt,
    input: action.payload,
  });
  const checkpointJson = JSON.stringify(createApprovalCheckpoint({
    approvalId,
    actionType: action.action_type,
    category: action.category,
    summary: action.summary,
    requestedBy: action.requested_by,
    input: action.payload,
    requestedAt: now,
    expiresAt,
  }));
  const results = await db.batch([
    db.prepare(
      "UPDATE tasks " +
      "SET status = 'WAITING_FOR_APPROVAL', checkpoint_json = ?, lease_until = NULL, updated_at = ? " +
      "WHERE id = ? AND status IN ('QUEUED', 'RUNNING', 'RETRY_PENDING')"
    ).bind(checkpointJson, now, action.task_id),
    db.prepare(
      "INSERT INTO approvals " +
      "(id, task_id, action_type, payload_json, status, requested_at, expires_at) " +
      "SELECT ?, ?, ?, ?, 'PENDING', ?, ? WHERE changes() = 1"
    ).bind(
      approvalId, action.task_id, action.action_type, approvalPayload, now, expiresAt,
    ),
    db.prepare(
      "INSERT INTO task_events (id, task_id, event_type, details_json, created_at) " +
      "SELECT ?, ?, 'APPROVAL_REQUESTED', ?, ? WHERE changes() = 1"
    ).bind(
      crypto.randomUUID(), action.task_id,
      JSON.stringify({
        approval_id: approvalId, action_type: action.action_type,
        category: action.category, expires_at: expiresAt,
      }), now,
    ),
  ]);

  if (results[0]?.meta?.changes !== 1) {
    return {
      allowed: false,
      status: "CONFLICT",
      reason: "TASK_NOT_IN_APPROVABLE_STATE",
      task_status: task.status,
    };
  }

  return {
    allowed: false,
    status: "PENDING_APPROVAL",
    category: action.category,
    reason: "OWNER_APPROVAL_REQUIRED",
    approval_id: approvalId,
    expires_at: expiresAt,
  };
}

export function approvalRecordAllowsExecution(record, expectedActionType, now = Math.floor(Date.now() / 1000)) {
  return Boolean(
    record &&
    record.status === "APPROVED" &&
    record.action_type === expectedActionType &&
    Number.isSafeInteger(record.expires_at) &&
    record.expires_at > now
  );
}

// Internal guard for future tool executors. Call immediately before the side effect.
export async function isApprovedForExecution(db, approvalId, expectedActionType, now = Math.floor(Date.now() / 1000)) {
  if (typeof approvalId !== "string" || !UUID_RE.test(approvalId)) return false;
  const record = await db.prepare(
    "SELECT status, action_type, expires_at FROM approvals WHERE id = ?"
  ).bind(approvalId).first();
  return approvalRecordAllowsExecution(record, expectedActionType, now);
}
