import test from "node:test";
import assert from "node:assert/strict";
import {
  MEMORY_KINDS,
  MEMORY_STATUSES,
  validateMemoryInput,
} from "../src/memories.js";

test("accepts a classified memory with provenance and certainty", () => {
  const result = validateMemoryInput({
    kind: "PROJECT",
    memory_key: "architecture",
    content: "The Worker is the hosted task execution backend.",
    source_ref: "https://example.test/architecture",
    provenance: "USER",
    confidence: 1,
    status: "CONFIRMED",
  });

  assert.equal(result.error, undefined);
  assert.equal(result.value.kind, "PROJECT");
  assert.equal(result.value.status, "CONFIRMED");
  assert.equal(result.value.provenance, "USER");
  assert.equal(result.value.confidence, 1);
});

test("defaults owner-created memory to USER provenance and CONFIRMED", () => {
  const result = validateMemoryInput({
    kind: "PERSONAL_PREFERENCE",
    content: "Prefer one small implementation step at a time.",
  });

  assert.equal(result.error, undefined);
  assert.equal(result.value.provenance, "USER");
  assert.equal(result.value.status, "CONFIRMED");
  assert.equal(result.value.project_id, null);
});

test("accepts only documented memory categories and statuses", () => {
  assert.equal(MEMORY_KINDS.length, 5);
  assert.equal(MEMORY_STATUSES.length, 5);
  assert.equal(validateMemoryInput({ kind: "OTHER", content: "x" }).error, "invalid_kind");
  assert.equal(
    validateMemoryInput({ kind: "PROJECT", content: "x", status: "ACTIVE" }).error,
    "invalid_status",
  );
});

test("rejects credential-like fields and common secret formats", () => {
  assert.equal(
    validateMemoryInput({ kind: "PROJECT", content: "safe", api_key: "secret" }).error,
    "unknown_or_forbidden_field",
  );
  assert.equal(
    validateMemoryInput({ kind: "PROJECT", content: "api_key=abcdef1234567890" }).error,
    "secret_like_content_rejected",
  );
  assert.equal(
    validateMemoryInput({ kind: "PROJECT", content: "Bearer abcdefghijklmnopqrstuvwxyz" }).error,
    "secret_like_content_rejected",
  );
});

test("rejects oversized content and invalid confidence", () => {
  assert.equal(
    validateMemoryInput({ kind: "KNOWLEDGE", content: "x".repeat(8001) }).error,
    "invalid_content_length",
  );
  assert.equal(
    validateMemoryInput({ kind: "KNOWLEDGE", content: "x", confidence: 1.1 }).error,
    "invalid_confidence",
  );
});

test("rejects invalid project references and provenance", () => {
  assert.equal(
    validateMemoryInput({ kind: "PROJECT", content: "x", project_id: "not-a-uuid" }).error,
    "invalid_project_id",
  );
  assert.equal(
    validateMemoryInput({ kind: "PROJECT", content: "x", provenance: "UNKNOWN_SOURCE" }).error,
    "invalid_provenance",
  );
});

test("does not silently rewrite proposed or confirmed status", () => {
  const proposed = validateMemoryInput({ kind: "KNOWLEDGE", content: "Candidate fact", status: "PROPOSED" });
  const confirmed = validateMemoryInput({ kind: "KNOWLEDGE", content: "Verified fact", status: "CONFIRMED" });
  assert.equal(proposed.value.status, "PROPOSED");
  assert.equal(confirmed.value.status, "CONFIRMED");
});
