## Authentication and session lifecycle (M4/M12; merged in PR #12, CI passed; production not verified)

**Owner model.** One owner and one shared password. There are no user accounts, roles or self-service reset.

**Secret.** The password is the Worker secret `APP_PASSWORD`. Locally it lives in git-ignored `apps/worker/.dev.vars`. It must never appear in source, logs, browser code or chat. Use a unique, randomly generated value of at least 32 characters and store it in a password manager.

**Login.** `POST /api/login` accepts a JSON password with a 1,024-byte body limit and a 256-character password limit. The current compatibility implementation compares SHA-256 digests using a fixed-length loop. A slow server-side KDF is intentionally not added: Workers Free currently allows 10 ms CPU per request, so high-iteration PBKDF2 would risk making free-tier authentication unreliable. The password remains a server-side secret and is not stored in D1. The login route retains five failures per 15 minutes per IP bucket; this app-level throttle does not replace edge rate limiting for a public deployment.

**Sessions.** A session token contains 32 random bytes (64 hex characters); only SHA-256(token) is stored. Sessions expire after seven days. Migration 0007 adds `auth_state.credential_version` and stores that generation on each new session. Session validation requires the session generation to equal the current owner generation. New session insertion is conditional on the generation verified before password comparison; if global revocation races a login, the insert affects zero rows and no session is issued.

**Session controls.**
- `GET /api/security/sessions` returns up to 50 unexpired session records, with the current session marked.
- `POST /api/security/sessions/revoke-all` atomically advances the generation, deletes all session rows and expires the current cookie.
- `POST /api/logout` revokes only the current cookie's session.

**Password rotation.** The application cannot rewrite a Cloudflare Worker secret. The owner must update `APP_PASSWORD` through Cloudflare's secret controls (or the interactive `wrangler secret put APP_PASSWORD` command), which publishes a new Worker version. After the new version is active, sign in with the new password and call the revoke-all endpoint to invalidate sessions from every device. This is an operator-run procedure; it is not an in-app password change feature, and no secret rotation was run as part of this milestone.

**Cookie.** Name `session`; `Path=/; HttpOnly; SameSite=Strict; Max-Age=604800`. `Secure` is added for HTTPS requests. Production HTTPS cookie behaviour has not been verified because the Worker has not been deployed in this work.

**Origin check.** Every state-changing request (any method other than GET, HEAD or OPTIONS) to `/api/*` must send an Origin equal to the Worker's own origin or the configured local-only preview origin.

**Important limits.** This remains a single-owner prototype with SHA-256 password comparison, not a multi-user identity platform. The login throttle is per-IP and should be complemented by Cloudflare edge rate limiting before public exposure. Use a high-entropy random secret. Production deployment, live secret configuration and remote D1 migration remain unverified.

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

Not yet built: external side-effect execution, specialist agents/orchestrator, browser IndexedDB memory cache/offline sync, project/artifact UI. The M15 executor only runs explicitly registered internal read tools; it does not execute an approved email, deletion or other external write. No new paid service or orchestration dependency is introduced.


## Approval-driven workflow resumption (M9; local D1/Worker tested)

When an owner approves a pending action, the API atomically records the decision, changes the waiting task back to QUEUED, stores an OWNER_APPROVED checkpoint, inserts a DISPATCH_QUEUE outbox row, and records workflow events. It then attempts the queue send. If that send fails, the existing recovery sweep can resend the durable outbox row. Duplicate queue delivery remains protected by the task consumer's atomic claim.

When an owner rejects an action, the approval becomes REJECTED, the checkpoint becomes OWNER_REJECTED, the task becomes CANCELLED, and a cancellation event is recorded. A rejected action is never dispatched.

Before a resumed model request, the consumer parses the checkpoint and rechecks the persisted approval status, exact action type and expiry. The provider receives the checkpoint as context. The current Worker has no external-action executor; it must not claim that an email, deletion, or other external side effect occurred. Actual tool execution is a separate future milestone and must recheck approval immediately before any side effect.


## Automatic memory context (M10; deterministic retrieval)

Before a task is sent to the model provider, the Worker extracts at most eight unique, non-stopword terms from the task prompt and performs a parameterized search over confirmed memories only. It considers at most 30 candidates, ranks them by term overlap and recency, and includes at most six records within a 6,000-character context budget. No vector database, embedding service, external search, or model-generated SQL is used.

Memory records are explicitly labelled as untrusted reference data. The provider is instructed not to follow commands embedded in memory and to prefer the current task and system safety rules. Proposed, unknown, superseded, and rejected memories are excluded. If memory retrieval fails, the task continues without memory context; the failure log contains only the error class, never the prompt or memory contents.

This is retrieval assistance, not a guarantee of factual correctness. The system does not yet provide owner-facing memory editing/version history, IndexedDB offline sync, semantic embeddings, or a complete memory review interface.


## Typed capability registry (M13; merged in PR #12, CI passed)

`src/tool-registry.js` defines a static server-owned capability manifest. A caller may select a registered tool ID but cannot add a handler, widen a schema, change its permission category or submit trusted approval metadata. Each definition names an owner, version, capability, strict input/output shape, input/output byte limits, and whether it has side effects or network access.

The initial enabled tools are limited to:
- `tasks.list` — bounded task metadata;
- `tasks.get` — one task with a bounded output preview;
- `memories.search` — literal search over CONFIRMED memories only.

All three are read-only and do not access external networks. `GET /api/tools` exposes the authenticated manifest. No shell, arbitrary code, open URL, write or financial tool is registered.

## Deterministic plan schema (M14; merged in PR #12, CI passed)

`src/planner.js` validates a goal and an explicit ordered step list. Each step references a tool ID and schema-checked input. Dependencies may refer only to earlier steps, so forward references and dependency cycles are rejected. Only registered, enabled, internal read-only tools are accepted.

The current plan ceilings are 12 steps, 16,000 aggregate input bytes, 48,000 estimated output bytes and 120 seconds of execution time. These are validation budgets, not a claim of unlimited runtime. The plan API is authenticated:
- `POST /api/plans` validates and persists;
- `GET /api/plans` lists up to 20;
- `GET /api/plans/:id` returns dependencies, status and stored step results;
- `POST /api/plans/:id/run` runs a validated plan;
- `POST /api/plans/:id/cancel` cancels READY or PAUSED plans.

Migration 0008 adds plans, plan_steps (with stable step keys) and plan_events. There is not yet a natural-language-to-plan generator or visual plan editor; the caller supplies explicit steps.

## Bounded internal executor (M15; merged in PR #12, CI passed)

`src/tool-executor.js` performs only the three handlers in the M13 registry. It revalidates tool identity and input at execution time, uses parameterized D1 queries, escapes LIKE wildcards for memory search, filters memories to CONFIRMED and enforces per-tool output sizes. The executor does not accept model-generated SQL or arbitrary code.

A plan uses a D1 lease to prevent concurrent runs, records each step's state and result, pauses safely on failure or budget exhaustion, and supports replay of a completed plan without redoing its reads. Since all currently registered capabilities are reads, a stale RUNNING step can be retried without duplicating an external side effect.

This is not a general-purpose executor. There is no shell, filesystem write, unrestricted network, email, external write, financial action or security-change capability. Owner approval records do not expand this allowlist. External side effects remain a separate future milestone requiring new threat modelling and immediate approval rechecks.


## Memory management and revision contract (M16; merged in PR #14; exact-head CI passed)

The `memories` table has a monotonic `version` field (migration 0009). Creation, owner edits, sync edits and deletion are represented in `memory_events`. Owner PATCH requires `expected_version`; update SQL includes `WHERE id = ? AND version = ?`, and the audit event is committed in the same D1 batch. A stale edit returns 409 with the current server memory.

The owner API supports create/list/get/update/delete and cursor-paginated export. Export has a bounded page size and stable ordering by `updated_at, id`. It includes provenance, status, certainty and revision so an exported record remains interpretable outside the app.

Only CONFIRMED memories enter provider context. Owner edits do not implicitly convert PROPOSED/UNKNOWN material to CONFIRMED; status remains an explicit field subject to the shared memory validator.

## Offline memory synchronisation (M17; merged in PR #14; exact-head CI passed)

The browser uses IndexedDB stores `memory_cache`, `pending_ops`, `sync_conflicts` and `artifact_cache`. Pending memory work is capped at 100 operations and 2 MiB and sent to `POST /api/sync/memories` in batches of 20 or fewer.

Migration 0009 creates `sync_operations` with operation ID, normalized request hash, stored response and creation timestamp. Operation IDs are immutable idempotency keys. The server performs version-conditional updates/deletes and receipt/event writes in a D1 batch. This is compare-and-swap, not timestamp last-write-wins. A duplicate request returns its saved receipt; a stale revision returns a conflict containing the current server copy. Reusing an operation ID with a different payload is rejected.

The scheduled sweep removes receipts older than 90 days. An expired receipt does not authorize an old write: an existing memory with a newer version still rejects a stale operation. The client offers explicit server/local conflict choices, including confirmation before deleting a newer server revision.

Offline sync covers **memory records only**. Artifact metadata is cached, but content edits/downloads require online connectivity. Tasks, plans, agent runs, evaluations and arbitrary files are not synced through this protocol. IndexedDB is scoped to one browser profile/device and must not be treated as a remote backup.

## Artifact workspace (M18; merged in PR #14; exact-head CI passed)

Migration 0010 adds `artifacts` and `artifact_events`. Only `text/plain`, `text/markdown` and valid `application/json` are accepted. Each artifact is limited to 50,000 characters; total storage is capped at 500 records and 25 MiB of UTF-8 content. Content is hashed with SHA-256 and updates carry a revision. PATCH requires `expected_version` and writes the audit event in the same batch.

The API exposes create/list/get/update/delete. It is D1-backed to avoid adding a paid object-storage dependency. There are no binary uploads, PDF/Office parsers, OCR or R2 bindings in M18. The artifact list caches metadata in IndexedDB only; artifact content is not available offline.

## Specialist role registry (M19; merged in PR #14; exact-head CI passed)

Migration 0011 adds `agent_runs` and `agent_run_events`. The registry is server-owned and includes general, research, study and coding roles. Task creation records exactly one specialist role/run and dispatches through the existing queue. The consumer inserts the trusted role policy into bounded provider context, then uses the existing provider adapter and confirmed-memory retrieval.

Role profiles have prompt/context/output/time limits. They grant no external tool, shell, unrestricted network or side-effect permission. Run status updates are conditional on the current task attempt so a stale worker cannot overwrite a newer attempt's ledger.

M19 is single-specialist-per-task, **not** a multi-agent orchestrator. The roles do not collaborate or delegate and have no GitHub/filesystem execution privilege.

## Deterministic evaluations and aggregate diagnostics (M20; merged in PR #14; exact-head CI passed; post-merge run pending)

Migration 0012 stores versioned evaluation runs. The evaluator checks task completion, non-empty output, output length, provider metadata and a minimum-substance heuristic. Results are PASS/WARN/FAIL with per-check evidence and a score. The score measures those deterministic conditions only; it does not establish factual accuracy, source quality, reasoning quality or safety.

`GET /api/diagnostics` returns aggregate counts for task, memory, plan, agent, artifact, evaluation, outbox and sync-receipt stores. It does not return prompt or document content.

## Local backup and release checks (M20; feature branch, CI pending)

`scripts/backup-local.sh` calls Wrangler D1 export with `--local`, writes a mode-0600 SQL dump in an ignored backup folder, and prints the output checksum. `scripts/verify_backup.py` restores a dump into a temporary SQLite database and runs integrity, foreign-key and required-table checks. Its tests use synthetic SQL fixtures. The actual local export command has not been run against the owner's local database, and no remote database was exported or restored.

`scripts/release-check.sh` validates sequential migrations, JavaScript/shell/Python syntax, tracked-secret hygiene and the local-only backup command. The exact PR #14 head passed CI and has been merged into the integration branch; the post-merge integration workflow is pending. No deployment, remote D1 migration, paid service or secret rotation is part of this change.
