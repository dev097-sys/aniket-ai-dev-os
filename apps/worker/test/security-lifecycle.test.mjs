import test from "node:test";
import assert from "node:assert/strict";
import { createSession } from "../src/session.js";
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

test("session issuance fails closed when credential generation changed after verification", async () => {
  const statements = [];
  const env = {
    aniket_ai_os_db: {
      prepare(sql) {
        statements.push(sql);
        return {
          bind(...values) {
            return {
              async run() {
                return { meta: { changes: sql.startsWith("INSERT INTO sessions") ? 0 : 1 }, values };
              },
            };
          },
        };
      },
    },
  };
  const token = await createSession(env, 7);
  assert.equal(token, null);
  assert.match(statements[1], /credential_version = \?5/);
  assert.match(statements[1], /INSERT INTO sessions/);
});

test("session issuance requires an explicit verified credential generation", async () => {
  await assert.rejects(
    () => createSession({ aniket_ai_os_db: {} }, undefined),
    /expected_credential_version_required/,
  );
});
