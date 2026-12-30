import {
  SESSION_TTL_SECONDS,
  buildSessionCookie,
  hmacHex,
  isSameOrigin,
  json,
  passwordMatches,
  readJsonBody,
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
import { handleMemorySyncRoute } from "./sync.js";
import { handleArtifactsRoute } from "./artifacts.js";
import { handleAgentsRoute } from "./agents.js";
import { handleEvaluationsRoute } from "./evaluations.js";
import { getDiagnostics } from "./diagnostics.js";

const MAX_PASSWORD_LENGTH = 256;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function methodNotAllowed(allow) {
  return json({ error: "method_not_allowed" }, 405, { Allow: allow });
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
  const authenticated = await passwordMatches(password, env.APP_PASSWORD);
  return authenticated ? { authenticated: true, credentialVersion } : { authenticated: false };
}

async function handleLogin(request, env, url) {
  if (request.method !== "POST") return methodNotAllowed("POST");

  if (!env.APP_PASSWORD) return json({ error: "server_misconfigured" }, 500);
  const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
  const ipHash = await hmacHex(env.APP_PASSWORD, "ip:" + clientIp);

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

      if (path === "/api/sync/memories") {
        return await handleMemorySyncRoute(request, env);
      }

      if (path === "/api/artifacts" || path.startsWith("/api/artifacts/")) {
        return await handleArtifactsRoute(request, env, url);
      }

      if (path === "/api/agents" || path.startsWith("/api/agents/")) {
        return await handleAgentsRoute(request, env, url);
      }

      if (path === "/api/evaluations" || path.startsWith("/api/evaluations/")) {
        return await handleEvaluationsRoute(request, env, url);
      }

      if (path === "/api/diagnostics") {
        if (request.method !== "GET") return methodNotAllowed("GET");
        return json({ diagnostics: await getDiagnostics(env.aniket_ai_os_db) });
      }

      if (path === "/api/plans" || path.startsWith("/api/plans/")) {
        return await handlePlansRoute(request, env, url);
      }

      if (path === "/api/security/sessions") return await handleSecuritySessions(request, env, url);
      if (path === "/api/security/sessions/revoke-all") return await handleRevokeAllSessions(request, env, url);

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
