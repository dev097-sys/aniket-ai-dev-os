# Architecture Decisions

## ADR-001 — Preserve the existing repository
- **Status:** Accepted
- **Decision:** Evolve the existing ANIKET AI DEV OS repository on feature branches; preserve `README.md` and `ANIKET_PERSONAL_AI_OS_IMPLEMENTATION_GUIDE (1).md` unchanged.
- **Reason:** Preserve current work and reduce implementation risk.

## ADR-002 — Stage 1 Local Python + SQLite foundation in Cloud Shell
- **Status:** Accepted
- **Decision:** Build Stage 1 in `apps/local-os/` using Python `3.12.3` standard library (`http.server`, `sqlite3`, `queue`, `threading`) and a vanilla HTML/CSS/JS dashboard, with zero third-party packages and zero external AI-provider dependencies.
- **Reason:** Proves persistence, authentication, idempotent task lifecycle, and backend permission gates at ₹0 without requiring Termux or premature Cloudflare account provisioning.

## ADR-003 — Portable schema and modular boundaries for future Cloudflare Workers
- **Status:** Accepted
- **Decision:** Use a D1-compatible SQLite schema (`projects`, `tasks`, `task_events`, `memories`, `approvals`, `skills`, `artifacts`, `sessions`, `login_attempts`, `sync_outbox`) and isolate HTTP transport, auth, permissions, task lifecycle, and provider interfaces into small modules.
- **Reason:** Allows the core data model, API contracts, and UI to port cleanly to Cloudflare Workers + D1 + Queues later.

## ADR-004 — No silent paid fallback (₹0 budget)
- **Status:** Accepted
- **Decision:** Keep model execution behind a replaceable `ProviderPort` interface. Stage 1 uses only a deterministic local stub. Future model adapters must pause tasks as `WAITING_FOR_PROVIDER` when free quota is missing or exhausted and never switch to a paid model.
- **Reason:** Strict ₹0 budget constraint.

## ADR-005 — Backend-enforced approval gates
- **Status:** Accepted
- **Decision:** Enforce permission categories (`READ_INTERNAL`, `WRITE_INTERNAL`, `EXTERNAL_READ`, `EXTERNAL_WRITE`, `DESTRUCTIVE`, `SECURITY_CHANGE`, `FINANCIAL`) in backend Python code (`permissions.py`), not in prompts.
- **Reason:** High autonomy for internal reversible work must never allow unapproved external writes, destructive actions, security changes, or financial actions.

## ADR-006 – Adopt the guide's task model for M5 (migration 0003)
- **Status:** Accepted
- **Decision:** Replace the simplified `tasks` and `task_events` tables from migration 0001 with the guide's task model, and add `projects`, through migration `0003_rebuild_task_tables.sql`. Task status uses the shared vocabulary `CREATED, QUEUED, RUNNING, WAITING_FOR_APPROVAL, WAITING_FOR_INPUT, WAITING_FOR_PROVIDER, VALIDATING, COMPLETED, RETRY_PENDING, FAILED, CANCELLED`, validated in application code from one shared list rather than by a database CHECK. Only the tables M5 needs are rebuilt; memories, approvals, skills, artifacts and sync_outbox arrive with their own milestones.
- **Reason:** Migration 0001 allowed only five lowercase statuses via a CHECK, and SQLite cannot alter a CHECK, so adopting the guide's states needed a rebuild anyway. Both `tasks` and `task_events` held 0 rows locally and remotely on 2026-11-30, so the rebuild lost no data. This also matches ADR-003 (schema) and ADR-004 (`WAITING_FOR_PROVIDER`).

## ADR-007 - sync_outbox is part of M5, not a later milestone
- **Status:** Accepted
- **Decision:** Add the guide's `sync_outbox` table in migration `0004_add_sync_outbox.sql` now. This corrects the scope note in ADR-006, which said `sync_outbox` would arrive with a later milestone.
- **Reason:** Guide Step 73 saves the task, its first event and a `DISPATCH_QUEUE` outbox row in one atomic batch before the queue send, so a failed send never loses a task. That needs `sync_outbox` in M5. The migration only adds a new table and one index, so no existing data is affected.

## ADR-008 - Consumer and recovery sweep parameters for M5
- **Status:** Accepted
- **Decision:** A task is tried at most 5 times, after which it is marked FAILED with `attempt_limit_reached` (`max_retries` 5). A consumer claims a task with a 300 second lease. A cron sweep runs every 5 minutes and re-sends unsent outbox rows older than 60 seconds and QUEUED tasks older than 600 seconds, at most 5 per source per run. Fresh work is left alone.
- **Reason:** Safe defaults for a single owner at Rs 0. They only matter when something breaks, they cannot cause cost, and they are easy to change later by editing the constants and recording a new decision. Duplicate delivery is safe because the consumer's atomic claim skips running or finished tasks. Proven locally only (smoke-queue 20 passed, smoke-sweep 6 passed); the real cron on a deployed Worker is not yet proven.
