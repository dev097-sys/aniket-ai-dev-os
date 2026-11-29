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

// Creates a session. Only SHA-256(token) is stored; the raw token is
// returned once so it can be placed in the HttpOnly cookie.
export async function createSession(env) {
  const db = env.aniket_ai_os_db;
  const token = randomTokenHex(32);
  const tokenHash = await sha256Hex(token);
  const now = nowSeconds();
  await db.prepare("DELETE FROM sessions WHERE expires_at <= ?1").bind(now).run();
  await db
    .prepare(
      "INSERT INTO sessions (id, token_hash, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
    )
    .bind(crypto.randomUUID(), tokenHash, now, now + SESSION_TTL_SECONDS)
    .run();
  return token;
}

export async function findSession(request, env) {
  const token = getCookie(request, COOKIE_NAME);
  if (!token || token.length !== 64) return null;
  const row = await env.aniket_ai_os_db
    .prepare("SELECT id, expires_at FROM sessions WHERE token_hash = ?1 AND expires_at > ?2")
    .bind(await sha256Hex(token), nowSeconds())
    .first();
  return row || null;
}

export async function destroySession(request, env) {
  const token = getCookie(request, COOKIE_NAME);
  if (!token) return;
  await env.aniket_ai_os_db
    .prepare("DELETE FROM sessions WHERE token_hash = ?1")
    .bind(await sha256Hex(token))
    .run();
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
