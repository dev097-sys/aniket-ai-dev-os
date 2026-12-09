import test from "node:test";
import assert from "node:assert/strict";
import {
  ACTION_POLICY,
  ALLOWED_EXTERNAL_READ_ACTIONS,
  approvalRecordAllowsExecution,
  validateActionProposal,
  containsSecretLikeText,
} from "../src/permissions.js";

const taskId = "123e4567-e89b-42d3-a456-426614174000";

test("validates a normal external-write proposal", () => {
  const result = validateActionProposal({
    task_id: taskId,
    action_type: "send_email",
    category: "EXTERNAL_WRITE",
    summary: "Send the prepared project update.",
    payload: { recipient_label: "test recipient", draft: "Synthetic text only." },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.value.requested_by, "agent");
  assert.equal(result.value.payload.draft, "Synthetic text only.");
});

test("policy preserves the local prototype's zero-budget safety boundaries", () => {
  assert.equal(ACTION_POLICY.READ_INTERNAL, "ALLOW");
  assert.equal(ACTION_POLICY.WRITE_INTERNAL, "ALLOW");
  assert.equal(ACTION_POLICY.EXTERNAL_WRITE, "REQUIRE_APPROVAL");
  assert.equal(ACTION_POLICY.DESTRUCTIVE, "REQUIRE_APPROVAL");
  assert.equal(ACTION_POLICY.SECURITY_CHANGE, "BLOCK");
  assert.equal(ACTION_POLICY.FINANCIAL, "BLOCK");
  assert.deepEqual(ALLOWED_EXTERNAL_READ_ACTIONS, []);
});

test("blocks unknown fields and caller-supplied approval flags", () => {
  assert.equal(validateActionProposal({
    task_id: taskId, action_type: "send_email", category: "EXTERNAL_WRITE",
    summary: "Test", approved: true,
  }).error, "unknown_or_forbidden_field");
  assert.equal(validateActionProposal({
    task_id: taskId, action_type: "send_email", category: "EXTERNAL_WRITE",
    summary: "Test", payload: { approved: true },
  }).error, "approval_metadata_forbidden");
});

test("rejects malformed task identifiers, categories and oversized summaries", () => {
  assert.equal(validateActionProposal({
    task_id: "not-a-uuid", action_type: "send_email",
    category: "EXTERNAL_WRITE", summary: "Test",
  }).error, "invalid_task_id");
  assert.equal(validateActionProposal({
    task_id: taskId, action_type: "send_email",
    category: "OTHER", summary: "Test",
  }).error, "invalid_category");
  assert.equal(validateActionProposal({
    task_id: taskId, action_type: "send_email",
    category: "EXTERNAL_WRITE", summary: "x".repeat(301),
  }).error, "invalid_summary");
});

test("rejects secret-like text from action labels and owner notes", () => {
  assert.equal(containsSecretLikeText("password=abcdef1234567890"), true);
  assert.equal(validateActionProposal({
    task_id: taskId, action_type: "send_email", category: "EXTERNAL_WRITE",
    summary: "api_key=abcdef1234567890",
  }).error, "secret_like_text_rejected");
});

test("rejects common secret-like values from approval payloads", () => {
  assert.equal(validateActionProposal({
    task_id: taskId, action_type: "send_email",
    category: "EXTERNAL_WRITE", summary: "Test",
    payload: { note: "api_key=abcdef1234567890" },
  }).error, "secret_like_payload_rejected");
  assert.equal(validateActionProposal({
    task_id: taskId, action_type: "send_email",
    category: "EXTERNAL_WRITE", summary: "Test",
    payload: { nested: { token: "Bearer abcdefghijklmnopqrstuvwxyz" } },
  }).error, "secret_like_payload_rejected");
});

test("rechecks approval status, exact action binding and expiry immediately before execution", () => {
  const record = { status: "APPROVED", action_type: "send_email", expires_at: 2000 };
  assert.equal(approvalRecordAllowsExecution(record, "send_email", 1999), true);
  assert.equal(approvalRecordAllowsExecution(record, "delete_database", 1999), false);
  assert.equal(approvalRecordAllowsExecution(record, "send_email", 2000), false);
  assert.equal(approvalRecordAllowsExecution({ ...record, status: "PENDING" }, "send_email", 1999), false);
  assert.equal(approvalRecordAllowsExecution(null, "send_email", 1999), false);
});
