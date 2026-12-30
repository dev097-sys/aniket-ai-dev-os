import {
  SESSION_TTL_SECONDS,
  buildSessionCookie,
  createPasswordCredential,
  hmacHex,
  isSameOrigin,
  json,
  passwordMatches,
  readJsonBody,
  verifyPasswordCredential,
} from "./security.js";
import {
  clearLoginFailures,
  createSession,
  destroySession,
  listSessions,
  loginBlockedFor,
  recordLoginFailure,
  requireSession,
  revokeAllSessions,
} from "./session.js";
import { handleTasksRoute } from "./tasks.js";
import { handleMemoriesRoute } from "./memories.js";
import { handleApprovalsRoute } from "./approvals.js";
import { handleTaskQueue } from "./consumer.js";
import { sweepTasks } from "./sweep.js";
import { handlePlansRoute } from "./plans.js";
import { listToolCapabilities } from "./tool-registry.js";

const MAX_PASSWORD_LENGTH = 256;
const MIN_NEW_PASSWORD_LENGTH = 16;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function methodNotAllowed(allow) {
  return json({ error: "method_not_allowed" }, 405, { Allow: allow });
}

async function ownerCredential(db) {
  return db.prepare(
    "SELECT password_salt, password_hash, iterations FROM owner_credentials WHERE id = 'owner'",
  ).first();
}

async function authenticateOwnerPassword(password, env) {
  const db = env.aniket_ai_os_db;
  const state = await db.prepare(
    "SELECT credential_version FROM auth_state WHERE id = 'owner'",
  ).first();
  const credentialVersion = Number(state?.credential_version);
  if (!Number.isSafeInteger(credentialVersion) || credentialVersion < 1) {
    throw new Error("auth_state_missing");
  }
  let record = await ownerCredential(db);
  if (!record) {
    // One-time compatibility path: bootstrap a PBKDF2 credential from APP_PASSWORD.
    if (!(await passwordMatches(password, env.APP_PASSWORD))) return { authenticated: false };
    const credential = await createPasswordCredential(password);
    await db.prepare(
      "INSERT OR IGNORE INTO owner_credentials (id, password_salt, password_hash, iterations, updated_at) VALUES ('owner', ?1, ?2, ?3, ?4)",
    ).bind(
      credential.password_salt,
      credential.password_hash,
      credential.iterations,
      Math.floor(Date.now() / 1000),
    ).run();
    record = await ownerCredential(db);
  }
  const authenticated = await verifyPasswordCredential(password, record);
  return authenticated ? { authenticated: true, credentialVersion } : { authenticated: false };
}

async function verifyCurrentPassword(password, env) {
  const record = await ownerCredential(env.aniket_ai_os_db);
  return Boolean(record && await verifyPasswordCredential(password, record));
}

async function handleLogin(request, env, url) {
  if (request.method !== "POST") return methodNotAllowed("POST");

  const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
  const throttleCredential = await ownerCredential(env.aniket_ai_os_db);
  const throttleKey = throttleCredential?.password_hash || env.APP_PASSWORD;
  if (!throttleKey) return json({ error: "server_misconfigured" }, 500);
  const ipHash = await hmacHex(throttleKey, "ip:" + clientIp);

  const wait = await loginBlockedFor(env, ipHash);
  if (wait > 0) {
    return json({ error: "too_many_attempts" }, 429, { "Retry-After": String(wait) });
  }

  const body = await readJsonBody(request);
  if (body.error === "too_large") return json({ error: "payload_too_large" }, 413);
  if (body.error) return json({ error: "bad_request" }, 400);

  const password = body.data.password;
  if (
    typeof password !== "string" ||
    password.length === 0 ||
    password.length > MAX_PASSWORD_LENGTH
  ) {
    return json({ error: "bad_request" }, 400);
  }

  const authentication = await authenticateOwnerPassword(password, env);
  if (!authentication.authenticated) {
    await recordLoginFailure(env, ipHash);
    return json({ error: "invalid_credentials" }, 401);
  }

  await clearLoginFailures(env, ipHash);
  const token = await createSession(env, authentication.credentialVersion);
  if (!token) {
    return json({ error: "credential_changed_retry_login" }, 409);
  }
  return json({ authenticated: true }, 200, {
    "Set-Cookie": buildSessionCookie(token, url, SESSION_TTL_SECONDS),
  });
}

async function handleLogout(request, env, url) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  await destroySession(request, env);
  return json({ authenticated: false }, 200, {
    "Set-Cookie": buildSessionCookie("", url, 0),
  });
}

async function handleSecuritySessions(request, env, url) {
  if (request.method === "GET") {
    const sessions = await listSessions(request, env);
    return json({ sessions, count: sessions.length, limit: 50 });
  }
  return methodNotAllowed("GET");
}

async function handleRevokeAllSessions(request, env, url) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  await revokeAllSessions(env);
  return json({ authenticated: false, sessions_revoked: true }, 200, {
    "Set-Cookie": buildSessionCookie("", url, 0),
  });
}

async function handleCredentialRotation(request, env, url) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const body = await readJsonBody(request, 2048);
  if (body.error === "too_large") return json({ error: "payload_too_large" }, 413);
  if (body.error) return json({ error: "bad_request" }, 400);
  for (const key of Object.keys(body.data)) {
    if (key !== "current_password" && key !== "new_password") {
      return json({ error: "unknown_or_forbidden_field" }, 400);
    }
  }

  const currentPassword = body.data.current_password;
  const newPassword = body.data.new_password;
  if (typeof currentPassword !== "string" || currentPassword.length < 1 ||
      currentPassword.length > MAX_PASSWORD_LENGTH) {
    return json({ error: "invalid_current_password" }, 400);
  }
  if (typeof newPassword !== "string" || newPassword.length < MIN_NEW_PASSWORD_LENGTH ||
      newPassword.length > MAX_PASSWORD_LENGTH) {
    return json({ error: "new_password_must_be_16_to_256_characters" }, 400);
  }
  if (currentPassword === newPassword) return json({ error: "new_password_must_be_different" }, 400);
  if (!(await verifyCurrentPassword(currentPassword, env))) {
    return json({ error: "invalid_current_password" }, 401);
  }

  const credential = await createPasswordCredential(newPassword);
  const now = Math.floor(Date.now() / 1000);
  await env.aniket_ai_os_db.batch([
    env.aniket_ai_os_db.prepare(
      "INSERT INTO owner_credentials (id, password_salt, password_hash, iterations, updated_at) " +
      "VALUES ('owner', ?1, ?2, ?3, ?4) " +
      "ON CONFLICT(id) DO UPDATE SET password_salt = excluded.password_salt, " +
      "password_hash = excluded.password_hash, iterations = excluded.iterations, updated_at = excluded.updated_at",
    ).bind(credential.password_salt, credential.password_hash, credential.iterations, now),
    env.aniket_ai_os_db.prepare(
      "UPDATE auth_state SET credential_version = credential_version + 1, updated_at = ?1 WHERE id = 'owner'",
    ).bind(now),
    env.aniket_ai_os_db.prepare("DELETE FROM sessions"),
  ]);

  return json({ authenticated: false, credential_rotated: true, sessions_revoked: true }, 200, {
    "Set-Cookie": buildSessionCookie("", url, 0),
  });
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(sweepTasks(env));
  },

  async queue(batch, env) {
    await handleTaskQueue(batch, env);
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Public, reveals nothing private.
    if (path === "/api/health") return Response.json({ ok: true });

    // Everything else that is not /api/* is served by static assets.
    if (!path.startsWith("/api/")) {
      return new Response("Not found", { status: 404 });
    }

    // Fail closed if the secret or database binding is missing.
    if (!env.aniket_ai_os_db) {
      return json({ error: "server_misconfigured" }, 500);
    }

    // Same-origin check for every state-changing request.
    if (!SAFE_METHODS.has(request.method) && !isSameOrigin(request, url, env.ALLOWED_ORIGIN)) {
      return json({ error: "forbidden" }, 403);
    }

    try {
      if (path === "/api/login") return await handleLogin(request, env, url);
      if (path === "/api/logout") return await handleLogout(request, env, url);

      // Private by default: every other /api/ route needs a valid session.
      const denied = await requireSession(request, env);
      if (denied) return denied;

      if (path === "/api/me") {
        if (request.method !== "GET") return methodNotAllowed("GET");
        return json({ authenticated: true });
      }

      if (path === "/api/tools") {
        if (request.method !== "GET") return methodNotAllowed("GET");
        return json({ capabilities: listToolCapabilities() });
      }

      if (path === "/api/plans" || path.startsWith("/api/plans/")) {
        return await handlePlansRoute(request, env, url);
      }

      if (path === "/api/security/sessions") return await handleSecuritySessions(request, env, url);
      if (path === "/api/security/sessions/revoke-all") return await handleRevokeAllSessions(request, env, url);
      if (path === "/api/security/credential-rotation") return await handleCredentialRotation(request, env, url);

      if (path === "/api/tasks" || path.startsWith("/api/tasks/")) {
        return await handleTasksRoute(request, env, path);
      }

      if (path === "/api/memories" || path.startsWith("/api/memories/")) {
        return await handleMemoriesRoute(request, env, url);
      }

      if (path === "/api/approvals" || path.startsWith("/api/approvals/")) {
        return await handleApprovalsRoute(request, env, url);
      }

      return json({ error: "not_found" }, 404);
    } catch (err) {
      console.error("api error:", err && err.name);
      return json({ error: "server_error" }, 500);
    }
  },
};
