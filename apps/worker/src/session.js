import {
  COOKIE_NAME,
  SESSION_TTL_SECONDS,
  getCookie,
  json,
  randomTokenHex,
  sha256Hex,
} from "./security.js";

export const LOGIN_WINDOW_SECONDS = 15 * 60;
export const LOGIN_MAX_ATTEMPTS = 5;

const nowSeconds = () => Math.floor(Date.now() / 1000);

async function currentCredentialVersion(db) {
  const row = await db.prepare(
    "SELECT credential_version FROM auth_state WHERE id = 'owner'",
  ).first();
  if (!row || !Number.isSafeInteger(Number(row.credential_version))) {
    throw new Error("auth_state_missing");
  }
  return Number(row.credential_version);
}

// Only a token hash is stored. The version binds every session to the current
// owner credential generation, so one atomic generation bump revokes all sessions.
export async function createSession(env, expectedCredentialVersion) {
  const db = env.aniket_ai_os_db;
  if (!Number.isSafeInteger(expectedCredentialVersion) || expectedCredentialVersion < 1) {
    throw new TypeError("expected_credential_version_required");
  }
  const token = randomTokenHex(32);
  const tokenHash = await sha256Hex(token);
  const now = nowSeconds();
  await db.prepare("DELETE FROM sessions WHERE expires_at <= ?1").bind(now).run();
  // Bind session issuance to the credential generation that was verified at
  // login time. A concurrent password rotation therefore cannot mint a session
  // from a password that has just been revoked.
  const inserted = await db.prepare(
    "INSERT INTO sessions (id, token_hash, created_at, expires_at, credential_version) " +
    "SELECT ?1, ?2, ?3, ?4, credential_version FROM auth_state " +
    "WHERE id = 'owner' AND credential_version = ?5",
  ).bind(crypto.randomUUID(), tokenHash, now, now + SESSION_TTL_SECONDS, expectedCredentialVersion).run();
  if (inserted.meta?.changes !== 1) return null;
  return token;
}

export async function findSession(request, env) {
  const token = getCookie(request, COOKIE_NAME);
  if (!token || token.length !== 64 || !/^[0-9a-f]{64}$/i.test(token)) return null;
  const row = await env.aniket_ai_os_db.prepare(
    "SELECT s.id, s.created_at, s.expires_at, s.credential_version " +
    "FROM sessions s JOIN auth_state a ON a.id = 'owner' " +
    "AND s.credential_version = a.credential_version " +
    "WHERE s.token_hash = ?1 AND s.expires_at > ?2",
  ).bind(await sha256Hex(token), nowSeconds()).first();
  return row || null;
}

export async function destroySession(request, env) {
  const token = getCookie(request, COOKIE_NAME);
  if (!token || token.length !== 64 || !/^[0-9a-f]{64}$/i.test(token)) return;
  await env.aniket_ai_os_db.prepare(
    "DELETE FROM sessions WHERE token_hash = ?1",
  ).bind(await sha256Hex(token)).run();
}

export async function listSessions(request, env) {
  const current = await findSession(request, env);
  const result = await env.aniket_ai_os_db.prepare(
    "SELECT id, created_at, expires_at FROM sessions WHERE expires_at > ?1 ORDER BY created_at DESC, id DESC LIMIT 50",
  ).bind(nowSeconds()).all();
  return (result.results || []).map((row) => ({
    id: row.id,
    created_at: row.created_at,
    expires_at: row.expires_at,
    current: Boolean(current && current.id === row.id),
  }));
}

export async function revokeAllSessions(env) {
  const now = nowSeconds();
  await env.aniket_ai_os_db.batch([
    env.aniket_ai_os_db.prepare(
      "UPDATE auth_state SET credential_version = credential_version + 1, updated_at = ?1 WHERE id = 'owner'",
    ).bind(now),
    env.aniket_ai_os_db.prepare("DELETE FROM sessions"),
  ]);
}

// Shared guard. Returns null when the request has a valid session,
// otherwise a ready-made 401 Response.
export async function requireSession(request, env) {
  const session = await findSession(request, env);
  if (session) return null;
  return json({ error: "unauthenticated" }, 401);
}

// Seconds the caller must still wait, or 0 if not blocked.
export async function loginBlockedFor(env, ipHash) {
  const now = nowSeconds();
  const row = await env.aniket_ai_os_db
    .prepare("SELECT attempts, window_started_at FROM login_attempts WHERE ip_hash = ?1")
    .bind(ipHash)
    .first();
  if (!row) return 0;
  const windowEnd = row.window_started_at + LOGIN_WINDOW_SECONDS;
  if (windowEnd <= now || row.attempts < LOGIN_MAX_ATTEMPTS) return 0;
  return windowEnd - now;
}

export async function recordLoginFailure(env, ipHash) {
  const now = nowSeconds();
  const cutoff = now - LOGIN_WINDOW_SECONDS;
  await env.aniket_ai_os_db
    .prepare(
      `INSERT INTO login_attempts (ip_hash, window_started_at, attempts)
       VALUES (?1, ?2, 1)
       ON CONFLICT(ip_hash) DO UPDATE SET
         attempts = CASE WHEN window_started_at <= ?3 THEN 1 ELSE attempts + 1 END,
         window_started_at = CASE WHEN window_started_at <= ?3 THEN ?2 ELSE window_started_at END`,
    )
    .bind(ipHash, now, cutoff)
    .run();
}

export async function clearLoginFailures(env, ipHash) {
  await env.aniket_ai_os_db
    .prepare("DELETE FROM login_attempts WHERE ip_hash = ?1")
    .bind(ipHash)
    .run();
}
