import test from "node:test";
import assert from "node:assert/strict";
import {
  PASSWORD_KDF_ITERATIONS,
  createPasswordCredential,
  verifyPasswordCredential,
} from "../src/security.js";

test("owner credentials use salted PBKDF2 and verify only the correct password", async () => {
  const first = await createPasswordCredential("a sufficiently long test password");
  const second = await createPasswordCredential("a sufficiently long test password");
  assert.equal(first.iterations, PASSWORD_KDF_ITERATIONS);
  assert.notEqual(first.password_salt, second.password_salt);
  assert.notEqual(first.password_hash, second.password_hash);
  assert.equal(await verifyPasswordCredential("a sufficiently long test password", first), true);
  assert.equal(await verifyPasswordCredential("a different test password", first), false);
});

test("credential verification rejects malformed records and unsafe iteration counts", async () => {
  assert.equal(await verifyPasswordCredential("anything", null), false);
  assert.equal(await verifyPasswordCredential("anything", {
    password_salt: "not-a-salt",
    password_hash: "not-a-hash",
    iterations: 310000,
  }), false);
  assert.equal(await verifyPasswordCredential("anything", {
    password_salt: "00".repeat(16),
    password_hash: "00".repeat(32),
    iterations: 1,
  }), false);
});
