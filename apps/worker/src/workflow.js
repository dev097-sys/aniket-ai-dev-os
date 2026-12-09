// Versioned durable approval checkpoints stored in tasks.checkpoint_json.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_STATES = new Set(["WAITING_FOR_APPROVAL", "OWNER_APPROVED", "OWNER_REJECTED"]);

export function createApprovalCheckpoint({ approvalId, actionType, category, summary, requestedBy = "agent", input = {}, requestedAt, expiresAt }) {
  if (typeof approvalId !== "string" || !UUID_RE.test(approvalId)) throw new TypeError("approvalId must be a UUID");
  if (typeof actionType !== "string" || !actionType.trim() || actionType.length > 80) throw new TypeError("actionType is invalid");
  if (typeof category !== "string" || !category.trim() || category.length > 40) throw new TypeError("category is invalid");
  if (typeof summary !== "string" || !summary.trim() || summary.length > 300) throw new TypeError("summary is invalid");
  if (typeof requestedBy !== "string" || !requestedBy.trim() || requestedBy.length > 60) throw new TypeError("requestedBy is invalid");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("input must be an object");
  if (!Number.isSafeInteger(requestedAt) || !Number.isSafeInteger(expiresAt) || expiresAt <= requestedAt) {
    throw new TypeError("checkpoint timestamps are invalid");
  }
  return {
    version: 1,
    kind: "APPROVAL",
    state: "WAITING_FOR_APPROVAL",
    approval_id: approvalId,
    action: {
      action_type: actionType.trim(),
      category,
      summary: summary.trim(),
      requested_by: requestedBy.trim(),
      input,
    },
    requested_at: requestedAt,
    expires_at: expiresAt,
  };
}

export function parseWorkflowCheckpoint(raw) {
  if (raw === null || raw === undefined || raw === "") return { value: null };
  if (typeof raw !== "string" || raw.length > 12000) return { error: "invalid_checkpoint_size" };
  let value;
  try { value = JSON.parse(raw); } catch { return { error: "malformed_checkpoint" }; }
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      value.version !== 1 || value.kind !== "APPROVAL" ||
      !VALID_STATES.has(value.state) || typeof value.approval_id !== "string" ||
      !UUID_RE.test(value.approval_id)) return { error: "unsupported_checkpoint" };
  const action = value.action;
  if (!action || typeof action !== "object" || Array.isArray(action) ||
      typeof action.action_type !== "string" || !action.action_type.trim() ||
      typeof action.category !== "string" || typeof action.summary !== "string" ||
      typeof action.requested_by !== "string" ||
      !action.input || typeof action.input !== "object" || Array.isArray(action.input)) {
    return { error: "invalid_checkpoint_action" };
  }
  if (value.state !== "WAITING_FOR_APPROVAL") {
    const expected = value.state === "OWNER_APPROVED" ? "APPROVE" : "REJECT";
    if (!value.decision || value.decision.decision !== expected ||
        !Number.isSafeInteger(value.decision.decided_at)) return { error: "invalid_checkpoint_decision" };
  }
  return { value };
}

export function markApprovalDecision(checkpoint, { decision, decidedAt, note = "" }) {
  if (!checkpoint || checkpoint.state !== "WAITING_FOR_APPROVAL") throw new TypeError("checkpoint is not waiting");
  if (decision !== "APPROVE" && decision !== "REJECT") throw new TypeError("invalid decision");
  if (!Number.isSafeInteger(decidedAt) || typeof note !== "string" || note.length > 300) {
    throw new TypeError("invalid decision metadata");
  }
  return {
    ...checkpoint,
    state: decision === "APPROVE" ? "OWNER_APPROVED" : "OWNER_REJECTED",
    decision: { decision, decided_at: decidedAt, note },
  };
}

export function buildApprovalResumeContext(checkpoint) {
  if (!checkpoint || checkpoint.state !== "OWNER_APPROVED") throw new TypeError("checkpoint is not approved");
  return [
    "Trusted workflow checkpoint supplied by the server:",
    "Owner decision: APPROVED.",
    "Approved action type: " + checkpoint.action.action_type,
    "Category: " + checkpoint.action.category,
    "Owner-visible summary: " + checkpoint.action.summary,
    "Requested by: " + checkpoint.action.requested_by,
    "Approved input: " + JSON.stringify(checkpoint.action.input),
    "Execution boundary: this Worker currently has no external-action executor.",
    "Do not perform, simulate, or claim that an external or destructive side effect occurred.",
    "Continue with analysis or preparation only. Clearly state that actual execution is not available yet.",
  ].join("\n");
}
