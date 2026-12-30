import test from "node:test";
import assert from "node:assert/strict";
import { createSession, revokeAllSessions } from "../src/session.js";

test("session issuance is bound to the credential generation verified at login", async () => {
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

test("session issuance requires a verified credential generation", async () => {
  await assert.rejects(
    () => createSession({ aniket_ai_os_db: {} }, undefined),
    /expected_credential_version_required/,
  );
});

test("global session revocation bumps credential generation and clears sessions", async () => {
  const batches = [];
  const env = {
    aniket_ai_os_db: {
      prepare(sql) {
        return {
          sql,
          bind: (...values) => ({ sql, values }),
        };
      },
      async batch(statements) {
        batches.push(statements);
        return [{ meta: { changes: 1 } }, { meta: { changes: 3 } }];
      },
    },
  };
  await revokeAllSessions(env);
  assert.equal(batches.length, 1);
  assert.match(batches[0][0].sql, /credential_version = credential_version \+ 1/);
  assert.match(batches[0][1].sql, /DELETE FROM sessions/);
});
