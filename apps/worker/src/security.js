const encoder = new TextEncoder();

export const COOKIE_NAME = "session";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MAX_BODY_BYTES = 1024;
export const PASSWORD_KDF_ITERATIONS = 310000;
const MIN_PASSWORD_KDF_ITERATIONS = 210000;
const MAX_PASSWORD_KDF_ITERATIONS = 500000;

function toHex(buffer) {
  return [...new Uint8Array(buffer)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function fromHex(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new TypeError("invalid_hex");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function constantTimeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

export async function hmacHex(key, message) {
  const k = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", k, encoder.encode(message)));
}

export function randomTokenHex(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return toHex(a);
}

// Passwords introduced after M12 use salted PBKDF2-HMAC-SHA-256.
// APP_PASSWORD is a one-time bootstrap credential only; it is never returned to a client.
export async function createPasswordCredential(password) {
  if (typeof password !== "string" || password.length < 1 || password.length > 256) {
    throw new TypeError("invalid_password");
  }
  const salt = randomTokenHex(16);
  const iterations = PASSWORD_KDF_ITERATIONS;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: fromHex(salt), iterations, hash: "SHA-256" },
    key,
    256,
  );
  return { password_salt: salt, password_hash: toHex(bits), iterations };
}

export async function verifyPasswordCredential(password, record) {
  if (typeof password !== "string" || password.length < 1 || password.length > 256) return false;
  if (!record || !/^[0-9a-f]{32}$/i.test(record.password_salt || "") ||
      !/^[0-9a-f]{64}$/i.test(record.password_hash || "") ||
      !Number.isSafeInteger(Number(record.iterations)) ||
      Number(record.iterations) < MIN_PASSWORD_KDF_ITERATIONS ||
      Number(record.iterations) > MAX_PASSWORD_KDF_ITERATIONS) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(password),
      "PBKDF2",
      false,
      ["deriveBits"],
    );
    const bits = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: fromHex(record.password_salt),
        iterations: Number(record.iterations),
        hash: "SHA-256",
      },
      key,
      256,
    );
    return constantTimeHexEqual(toHex(bits), record.password_hash.toLowerCase());
  } catch {
    return false;
  }
}

// Legacy comparison is retained only for the first successful login after migration.
export async function passwordMatches(supplied, expected) {
  if (typeof supplied !== "string" || typeof expected !== "string") return false;
  const a = await sha256Hex(supplied);
  const b = await sha256Hex(expected);
  return constantTimeHexEqual(a, b);
}

export function getCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export function buildSessionCookie(token, url, maxAge) {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAge}`,
  ];
  if (url.protocol === "https:") parts.push("Secure");
  return parts.join("; ");
}

export function isSameOrigin(request, url, allowedOrigin) {
  const origin = request.headers.get("Origin");
  return origin !== null && (origin === url.origin || (Boolean(allowedOrigin) && origin === allowedOrigin));
}

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

// Reads a small JSON object body. Returns {data} or {error}.
export async function readJsonBody(request, maxBytes = MAX_BODY_BYTES) {
  if (!request.body) return { error: "malformed" };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { error: "too_large" };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.byteLength;
  }
  try {
    const data = JSON.parse(new TextDecoder().decode(bytes));
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      return { error: "malformed" };
    }
    return { data };
  } catch {
    return { error: "malformed" };
  }
}
