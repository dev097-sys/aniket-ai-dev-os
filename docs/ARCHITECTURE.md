# Architecture

This file records design decisions as they are implemented. Anything marked "not yet" is not built. Evidence for each milestone is in `DEVELOPMENT_LOG.md`.

## Authentication policy (M4, verified locally only)

**Owner model.** One owner and one shared password. There are no user accounts, roles or password reset.

**Secret.** The password is the Worker secret `APP_PASSWORD`. Locally it lives in `apps/worker/.dev.vars`, which is git-ignored. The production secret is not yet set (`wrangler secret put APP_PASSWORD`, needs a deployed Worker). It must never appear in source, logs, browser code or chat.

**Login.** `POST /api/login` with a JSON body `{"password": "..."}`. The body is limited to 1024 bytes and the password to 256 characters. The password is checked by comparing SHA-256 digests in a fixed-length loop.

**Sessions.** A session token is 32 random bytes (64 hex characters). Only the SHA-256 hash is stored in `sessions.token_hash`; the raw token exists only in the cookie. A session lasts 7 days (604800 seconds). Expired rows are purged when a new session is created. Logout deletes the row and expires the cookie. To end every session at once, delete the rows in `sessions`.

**Cookie.** Name `session`; `Path=/; HttpOnly; SameSite=Strict; Max-Age=604800`. `Secure` is added when the request is HTTPS. The `Secure` flag has not yet been verified on a deployed HTTPS URL.

**Login throttling.** After 5 failed attempts within 15 minutes, further attempts return 429 with `Retry-After` (even with the correct password). The counter is keyed by HMAC-SHA256 of `"ip:" + CF-Connecting-IP`, using `APP_PASSWORD` as the key, so raw IP addresses are never stored. A successful login clears the counter. Malformed requests are not counted. Locally there is no client IP, so all local requests share one bucket.

**Origin check.** Every state-changing request (any method other than GET, HEAD or OPTIONS) to `/api/*` must send an `Origin` header equal to the Worker's own origin, otherwise it gets 403. No CORS headers are sent.

**Routes.**

| Route | Method | Access |
|---|---|---|
| `/api/health` | any | Public; returns `{"ok":true}` only |
| `/api/login` | POST | Public, throttled, Origin-checked |
| `/api/logout` | POST | Origin-checked; works with or without a session |
| `/api/me` | GET | Valid session required |
| any other `/api/*` | any | Private by default: 401 without a session, 404 with one until the route exists |

**Responses.** Auth responses carry `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. Errors are generic JSON. Only the error name is logged; passwords, cookies and hashes are never logged. If `APP_PASSWORD` or the database binding is missing, `/api/*` (except health) fails closed with 500.

**Static assets.** Files in `apps/worker/public` are public by design. The placeholder dashboard holds no private data. A future dashboard must load private data only through `/api/*`, and only after `/api/me` succeeds.

**Known limits.** Single owner only. No password-change tool beyond replacing the secret; changing the secret does not end existing sessions. Local throttling shares one bucket. The `Secure` cookie flag and production secret are pending deployment (M10).
