import test from "node:test";
import assert from "node:assert/strict";
import {
  buildApprovalResumeContext,
  createApprovalCheckpoint,
  markApprovalDecision,
  parseWorkflowCheckpoint,
} from "../src/workflow.js";

const id = "11111111-1111-4111-8111-111111111111";

function waitingCheckpoint() {
  return createApprovalCheckpoint({
    approvalId: id,
    actionType: "send_email",
    category: "EXTERNAL_WRITE",
    summary: "Send a synthetic draft.",
    requestedBy: "agent",
    input: { draft: "Synthetic text only." },
    requestedAt: 1000,
    expiresAt: 4600,
  });
}

test("creates and parses a versioned approval checkpoint", () => {
  const parsed = parseWorkflowCheckpoint(JSON.stringify(waitingCheckpoint()));
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.value.state, "WAITING_FOR_APPROVAL");
  assert.equal(parsed.value.approval_id, id);
});

test("marks a checkpoint approved without changing the approved action", () => {
  const approved = markApprovalDecision(waitingCheckpoint(), {
    decision: "APPROVE",
    decidedAt: 1200,
    note: "Reviewed by owner.",
  });
  assert.equal(approved.state, "OWNER_APPROVED");
  assert.equal(approved.action.action_type, "send_email");
  assert.equal(approved.decision.decision, "APPROVE");
  assert.equal(parseWorkflowCheckpoint(JSON.stringify(approved)).error, undefined);
});

test("marks a rejected checkpoint as terminal and never resumable", () => {
  const rejected = markApprovalDecision(waitingCheckpoint(), {
    decision: "REJECT",
    decidedAt: 1200,
  });
  assert.equal(rejected.state, "OWNER_REJECTED");
  assert.throws(() => buildApprovalResumeContext(rejected));
});

test("resume context forbids claiming an external action occurred", () => {
  const approved = markApprovalDecision(waitingCheckpoint(), {
    decision: "APPROVE",
    decidedAt: 1200,
  });
  const context = buildApprovalResumeContext(approved);
  assert.match(context, /Owner decision: APPROVED/);
  assert.match(context, /no external-action executor/);
  assert.match(context, /Do not perform, simulate, or claim/);
  assert.match(context, /Synthetic text only/);
});

test("rejects malformed and unsupported checkpoints", () => {
  assert.equal(parseWorkflowCheckpoint("{").error, "malformed_checkpoint");
  assert.equal(
    parseWorkflowCheckpoint(JSON.stringify({ version: 99, kind: "APPROVAL" })).error,
    "unsupported_checkpoint",
  );
  assert.equal(parseWorkflowCheckpoint(null).value, null);
});
