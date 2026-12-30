# M16–M20 Implementation Notes

**Branch:** `m16-m20/memory-sync-artifacts-agents-eval`  
**Base:** integration branch after M12–M15  
**State:** merged into `feat/personal-ai-os-foundation` in PR #14 as commit `eeaf77be1cfbcaf5a8e849b57da409f9fc8741b4`. Exact-head CI passed both required jobs. The post-merge integration workflow is pending at the time of this update. Not deployed. Migrations 0009–0012 have not been applied to remote D1.

This block completes useful foundations for memory management, memory-only offline synchronization, text artifacts, specialist task roles, deterministic evaluation, aggregate diagnostics and local backup verification. It does not yet deliver a general multi-agent autonomous executor or full document ingestion pipeline.

## M16 — memory management and provenance

The memory API now supports:
- `GET /api/memories` — bounded filtered listing;
- `POST /api/memories` — create a memory, defaulting provenance/status through the existing validator;
- `GET /api/memories/:id` — read one memory;
- `PATCH /api/memories/:id` — strict owner edit requiring `expected_version`;
- `DELETE /api/memories/:id` — delete with the existing retained deletion-audit behaviour;
- `GET /api/memories/export` — cursor-paginated JSON export.

Migration 0009 adds a monotonic `version` column. Memory creation, editing and deletion write audit events. Owner PATCH is compare-and-swap: it updates only when the supplied version still matches and returns HTTP 409 plus the current server memory on a stale write.

The tablet UI has a searchable/filterable memory library, edit form, status/provenance visibility, export action and conflict inbox. Only CONFIRMED memories are eligible for model context retrieval; a proposed memory is not silently promoted.

## M17 — IndexedDB offline-first memory sync

Offline synchronization is deliberately limited to **memory records**. It does not claim to sync tasks, plans, artifacts, provider results or arbitrary files.

The browser stores:
- `memory_cache` — recently fetched and locally edited memory records;
- `pending_ops` — queued UPSERT/DELETE operations;
- `sync_conflicts` — server/local conflicts awaiting owner resolution;
- `artifact_cache` — artifact metadata only (no offline artifact-content editing).

The pending memory queue is capped at 100 operations and 2 MiB. It is sent to `POST /api/sync/memories` in batches of at most 20 operations. Each operation has a UUID idempotency key and an optional `base_version`. The server stores operation receipts and uses an atomic version-conditional SQL write. A duplicate delivery returns its receipt; reusing an operation ID with different content is rejected; a stale revision returns a conflict and the server copy. No last-write-wins overwrite is performed.

Operation receipts are retained for 90 days and then removed by the scheduled recovery sweep. Older retries remain protected by version checks: they conflict rather than blindly overwriting an existing newer record.

The owner can use the server copy, retain a local UPSERT against the current server revision, or explicitly confirm a pending deletion against the newer server revision. IndexedDB is browser/device-local; this is not a full multi-device local database replication engine.

## M18 — bounded artifact workspace

Migration 0010 adds `artifacts` and `artifact_events` in D1. Supported content types are:
- `text/plain`
- `text/markdown`
- `application/json` (must parse as valid JSON)

Limits:
- maximum 50,000 content characters per artifact;
- maximum 500 artifacts;
- maximum aggregate artifact content of 25 MiB;
- JSON request body capped by the route reader.

The API supports create/list/get/update/delete. SHA-256 content hashes and revision numbers are stored. Updates require `expected_version`; stale edits return HTTP 409. The UI supports save, edit, download and delete while online.

There is no binary upload, PDF parser, OCR, R2/object storage or background document pipeline in this milestone. While offline the browser may show cached artifact metadata, but artifact content, editing and downloads require a connection. D1 storage is intentionally used to avoid adding a paid storage dependency.

## M19 — specialist task roles

Migration 0011 adds an agent-run ledger and run events. The server-owned registry contains:
- `general`
- `research`
- `study`
- `coding`

Task creation accepts one role, creates one durable specialist run record and dispatches through the existing task queue. The consumer includes trusted role guidance in the provider context and applies per-role prompt/context/output/timeout budgets. Run records follow the queue lifecycle and stale task attempts cannot overwrite a newer run state.

All four roles use the same authentication, provider adapter, confirmed-memory retrieval and backend policy boundary. They have no external tools, shell, unrestricted network or side-effect permission.

**Important distinction:** M19 is a single-specialist-per-task role system, not a multi-agent orchestrator. Specialists do not delegate to one another, create new tool grants, operate GitHub, write files or perform external actions. The role names shape the model task; they do not grant capabilities.

API:
- `GET /api/agents` — registry and budgets;
- `GET /api/agents/runs` — bounded run ledger;
- `GET /api/agents/runs/:id` — one run and task/provider status.

## M20 — deterministic evaluation, diagnostics and backup gate

Migration 0012 stores versioned evaluation runs. The deterministic evaluator checks:
- task is COMPLETED;
- output is present;
- output is within the configured character limit;
- provider/model metadata is present;
- output clears a minimum-substance heuristic.

The result is PASS, WARN or FAIL with a transparent 0–100 completeness score and per-check details. This score is **not** a measure of factual accuracy, source quality, reasoning quality or safety. It must never be presented as proof that an answer is correct.

API:
- `POST /api/evaluations/tasks/:id` — evaluate and persist one task result;
- `GET /api/evaluations` — recent history;
- `GET /api/evaluations/:id` — inspect a stored evaluation;
- `GET /api/diagnostics` — aggregate counts only, without task prompts or memory/artifact contents.

Backup tooling:
- `scripts/backup-local.sh` invokes Wrangler D1 export explicitly with `--local`, writes a mode-0600 SQL file under an ignored backup directory, and prints a checksum.
- `scripts/verify_backup.py` restores the SQL dump into a temporary SQLite database and checks SQLite integrity, foreign keys and required application tables.
- `scripts/release-check.sh` checks sequential migrations, JavaScript/shell/Python syntax, untracked-secret hygiene and the local-only backup command boundary.

The backup verifier unit tests use synthetic SQL fixtures. The local export command itself has not been run against the owner's D1 state in this work; no real local or remote database was exported. The verifier is not a remote restore or disaster-recovery proof. Store any real backup securely outside Git and test a restore before relying on it.

## Verification plan and release boundary

The merged implementation adds:
- Node unit tests for sync envelopes, artifact validation, agent roles and deterministic evaluation;
- queue-consumer tests for agent lifecycle and provider role context;
- local D1 smoke suites for memory revisions/export, sync replay/conflict/delete, artifact create/update/delete, agent ledger, evaluations and diagnostics;
- Python unit tests for SQL restore verification;
- release hygiene and source syntax checks.

The exact PR #14 head passed the combined CI workflow before merge. The integration-branch post-merge workflow remains the final automated confirmation. No remote migration, Worker deployment, production secret change, paid service, billing activation, production backup or promotion to `main` is included. Manual Android browser usability and offline/online switching tests remain a separate release-readiness activity.
