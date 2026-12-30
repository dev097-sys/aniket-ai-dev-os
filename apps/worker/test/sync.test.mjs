import test from "node:test";
import assert from "node:assert/strict";
import { validateSyncOperation } from "../src/sync.js";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

test("accepts bounded offline upserts and deletes with stable operation identifiers", () => {
  const upsert = validateSyncOperation({
    operation_id: UUID_A,
    action: "UPSERT",
    memory_id: UUID_B,
    base_version: null,
    memory: { kind: "PROJECT", content: "Synthetic offline memory." },
  });
  const deletion = validateSyncOperation({
    operation_id: UUID_A,
    action: "DELETE",
    memory_id: UUID_B,
    base_version: 3,
  });
  assert.equal(upsert.error, undefined);
  assert.equal(deletion.error, undefined);
});

test("rejects malformed IDs, unsupported actions and extra fields", () => {
  assert.equal(validateSyncOperation({
    operation_id: "bad", action: "UPSERT", memory_id: UUID_B, memory: {},
  }).error, "invalid_operation");
  assert.equal(validateSyncOperation({
    operation_id: UUID_A, action: "EXECUTE", memory_id: UUID_B,
  }).error, "invalid_operation");
  assert.equal(validateSyncOperation({
    operation_id: UUID_A, action: "DELETE", memory_id: UUID_B, shell: "rm -rf",
  }).error, "invalid_operation");
});

test("rejects invalid base revisions and delete payload smuggling", () => {
  assert.equal(validateSyncOperation({
    operation_id: UUID_A, action: "UPSERT", memory_id: UUID_B, base_version: 0, memory: {},
  }).error, "invalid_base_version");
  assert.equal(validateSyncOperation({
    operation_id: UUID_A, action: "DELETE", memory_id: UUID_B, memory: {},
  }).error, "delete_must_not_include_memory");
});
