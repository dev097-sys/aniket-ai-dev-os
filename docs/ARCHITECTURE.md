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

**Local preview origin.** `ALLOWED_ORIGIN` is an optional variable that lets one extra origin pass the Origin check, so the dashboard works through Cloud Shell Web Preview. It is read only from the git-ignored `.dev.vars` and must NEVER be set in production (`wrangler.toml` vars or secrets). Exact match only, so lookalike origins are rejected. When it is unset, only the request's own origin is accepted. Covered by `scripts/smoke-origin.sh`, which skips itself when the variable is unset.

## Task model (M5/M6; schema, routes, consumer and recovery implemented; deployment not verified)

### Status vocabulary

A task's `status` uses exactly these values. They are defined once in application code and never spelled differently elsewhere. The database does not enforce them (ADR-006).

| Status | Meaning |
|---|---|
| `CREATED` | Reserved. The first release inserts new tasks directly as `QUEUED`. |
| `QUEUED` | Saved and waiting for the queue consumer. |
| `RUNNING` | Claimed by a consumer; `lease_until` is set. |
| `WAITING_FOR_APPROVAL` | Reserved: paused until the owner approves an action. |
| `WAITING_FOR_INPUT` | Reserved: needs more information from the owner. |
| `WAITING_FOR_PROVIDER` | Reserved: model quota missing or exhausted. Never falls back to a paid model (ADR-004). |
| `VALIDATING` | Reserved: output is being checked. |
| `COMPLETED` | Finished with a saved result. |
| `RETRY_PENDING` | An attempt failed; eligible for another attempt. |
| `FAILED` | Gave up after the attempt limit; the reason is stored. |
| `CANCELLED` | Reserved: stopped by the owner. |

Transitions used in M5: `QUEUED` to `RUNNING` by a conditional claim, then `COMPLETED`. A failed attempt goes `RUNNING` to `RETRY_PENDING` and back to `RUNNING`. After the attempt limit the task becomes `FAILED`. A `RUNNING` task whose lease has expired may be claimed again. The attempt limit is chosen when the consumer is built. The browser never sets a status.

### API contract

| Route | Method | Purpose | Access | State |
|---|---|---|---|---|
| `/api/health` | GET | Basic service status | Public | Implemented |
| `/api/login` | POST | Create a session | Public, throttled | Implemented |
| `/api/me` | GET | Validate the current session | Session cookie | Implemented |
| `/api/logout` | POST | End the session | Origin-checked | Implemented |
| `/api/tasks` | GET | Latest 50 tasks, newest first | Session cookie | Implemented; local D1 smoke-tested |
| `/api/tasks` | POST | Create and enqueue a task | Session cookie | Implemented; local D1 smoke-tested |
| `/api/tasks/:id` | GET | One task and its latest 50 events | Session cookie | Implemented; local D1 smoke-tested |
| `/api/memories` | GET, POST | Search/list or add a classified memory | Session cookie | M7 implemented; local D1 CI-tested |
| `/api/memories/:id` | GET, DELETE | Retrieve or explicitly delete a memory | Session cookie | M7 implemented; local D1 CI-tested |\n| `/api/approvals` | GET | List approval requests | Session cookie | Later (cloud M8) |
| `/api/approvals/:id` | POST | Approve or reject a proposed action | Session cookie | Later (cloud M8) |

### Task payload

```json
{
  "title": "Summarise the project architecture",
  "prompt": "Read the project documentation and prepare a factual architecture summary.",
  "project_id": null,
  "priority": 3,
  "agent_type": "general"
}
```

Proposed limits (adjustable before implementation): `title` 1 to 200 characters; `prompt` 1 to 8000 characters; `priority` an integer from 1 to 5 (default 3); `agent_type` only `general` for now (default `general`); `project_id` must be `null` until project routes exist; request body at most 32 KB. Unknown fields, and any attempt to send `id`, `status`, `output_text`, `output_json`, `model_provider`, `model_name`, `attempt_count`, `lease_until` or a timestamp, are rejected with 400.

The server creates the task ID (a UUID) and every timestamp, and controls status and queue dispatch. The browser must not choose a task's status or report a task as completed.

### Creation order and the dispatch outbox

`POST /api/tasks` saves the task (status `QUEUED`), a `task_events` row and a `sync_outbox` row (operation `DISPATCH_QUEUE`, payload containing only the task ID) in one atomic D1 batch. Only after that succeeds does it send `{"taskId": "..."}` to the queue binding `aniket_ai_os_tasks`, then mark the outbox row `SENT`. If the send fails, the outbox row stays `PENDING` and a safe event is recorded, so the task is never lost.

The `sync_outbox` table is created by migration `0004_add_sync_outbox.sql`. Migration `0005_add_memories.sql` adds cloud memory storage and a deletion audit table.


## Memory model and API (M7; local D1 CI verified, not deployed)

The Worker stores owner memory in D1. The supported categories are:

- `PERSONAL_PREFERENCE`
- `PROJECT`
- `KNOWLEDGE`
- `PROCEDURAL`
- `EPISODIC`

Certainty/status is explicit: `CONFIRMED`, `PROPOSED`, `UNKNOWN`, `SUPERSEDED`, or `REJECTED`. Owner-created records default to `USER` provenance and `CONFIRMED`; the API preserves an explicitly supplied allowed status rather than silently changing it. Allowed provenance values are `USER`, `SYSTEM`, `MODEL`, `WEB`, `FILE`, and `TASK`.

| Route | Method | Purpose |
|---|---|---|
| `/api/memories` | GET | Bounded list/search; optional `q`, `project_id`, `kind`, `status`, and `limit` filters |
| `/api/memories` | POST | Create a classified memory |
| `/api/memories/:id` | GET | Retrieve one memory |
| `/api/memories/:id` | DELETE | Explicitly delete one memory and retain a deletion audit event |

All routes require the owner session. State-changing requests also pass the Worker's same-origin check. SQL values are parameterized; search terms are escaped for LIKE wildcards; list results are limited to 50; content is limited to 8,000 characters. Project references must point to an existing project. The API rejects unrecognised fields and common credential-like patterns. This pattern check is heuristic and cannot guarantee detection of every secret; credentials must never be entered as memory content.

**Not yet built:** browser IndexedDB cache, offline pending-sync queue, conflict resolution, automatic retrieval of relevant memories into task prompts, memory editing/version history, and deployment of migration 0005 to remote D1. No vector search is included.


## Action policy and owner approvals (M8; Worker API and dashboard, locally tested)

The hosted Worker now mirrors the local Python prototype's action policy:

| Category | Policy |
|---|---|
| READ_INTERNAL, WRITE_INTERNAL | Allowed and audited |
| EXTERNAL_READ | Blocked unless an exact action is explicitly allowlisted; the list is empty initially |
| EXTERNAL_WRITE, DESTRUCTIVE | Pause the task and require an owner decision |
| SECURITY_CHANGE | Blocked; owner must make security changes directly |
| FINANCIAL | Blocked to preserve the zero-budget rule |

POST /api/approvals evaluates a proposed action. GET /api/approvals lists owner-visible requests with bounded results and safe display metadata. POST /api/approvals/:id records only APPROVE or REJECT for an unexpired pending request. Proposals, decisions and task events use D1; task pausing, approval insertion and the request event are committed in one batch. Duplicate or stale decisions are rejected.

Caller-supplied approved flags and approval tokens are rejected. The internal isApprovedForExecution guard checks the persisted decision, exact action type and expiry; a future tool executor must call it immediately before a side effect. Approval does not itself execute an action.

Not yet built: resuming a paused workflow from a saved checkpoint after approval; external tool execution; agent registry; browser IndexedDB memory cache/offline sync; project/artifact UI. The current dashboard can review and decide approvals, but a task remains WAITING_FOR_APPROVAL until workflow-resume support is implemented. No new paid service or orchestration dependency is introduced.


## Approval-driven workflow resumption (M9; local D1/Worker tested)

When an owner approves a pending action, the API atomically records the decision, changes the waiting task back to QUEUED, stores an OWNER_APPROVED checkpoint, inserts a DISPATCH_QUEUE outbox row, and records workflow events. It then attempts the queue send. If that send fails, the existing recovery sweep can resend the durable outbox row. Duplicate queue delivery remains protected by the task consumer's atomic claim.

When an owner rejects an action, the approval becomes REJECTED, the checkpoint becomes OWNER_REJECTED, the task becomes CANCELLED, and a cancellation event is recorded. A rejected action is never dispatched.

Before a resumed model request, the consumer parses the checkpoint and rechecks the persisted approval status, exact action type and expiry. The provider receives the checkpoint as context. The current Worker has no external-action executor; it must not claim that an email, deletion, or other external side effect occurred. Actual tool execution is a separate future milestone and must recheck approval immediately before any side effect.


## Automatic memory context (M10; deterministic retrieval)

Before a task is sent to the model provider, the Worker extracts at most eight unique, non-stopword terms from the task prompt and performs a parameterized search over confirmed memories only. It considers at most 30 candidates, ranks them by term overlap and recency, and includes at most six records within a 6,000-character context budget. No vector database, embedding service, external search, or model-generated SQL is used.

Memory records are explicitly labelled as untrusted reference data. The provider is instructed not to follow commands embedded in memory and to prefer the current task and system safety rules. Proposed, unknown, superseded, and rejected memories are excluded. If memory retrieval fails, the task continues without memory context; the failure log contains only the error class, never the prompt or memory contents.

This is retrieval assistance, not a guarantee of factual correctness. The system does not yet provide owner-facing memory editing/version history, IndexedDB offline sync, semantic embeddings, or a complete memory review interface.
