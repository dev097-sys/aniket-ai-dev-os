const encoder = new TextEncoder();

export const COOKIE_NAME = "session";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MAX_BODY_BYTES = 1024;

function toHex(buffer) {
  return [...new Uint8Array(buffer)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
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

// Compare SHA-256 digests with a fixed-length loop (no early exit).
export async function passwordMatches(supplied, expected) {
  const a = await sha256Hex(supplied);
  const b = await sha256Hex(expected);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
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
