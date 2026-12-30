# User Guide — ANIKET PERSONAL AI OS

## Product purpose

A private, tablet-first command centre for organizing projects, tasks, memory, bounded AI work and deliverables. The intended workflow is: describe an outcome, inspect the proposed work, allow only registered capabilities, review evidence/results and retain useful confirmed knowledge.

## What exists in the repository

The project has two foundations:
- A local Python + SQLite app with a browser dashboard, owner authentication, task lifecycle, a deterministic stub worker and approval policy.
- A Cloudflare Worker + D1 + Queues backend with owner sessions, task APIs, memory APIs, approval checkpoints, queue recovery, a server-side Gemini adapter, bounded plans and specialist-role task runs.

M11–M15 are merged into the integration branch and passed exact-head and post-merge CI. M16–M20 were merged in PR #14 after both required checks passed on the exact PR head. The post-merge integration workflow is pending at the time of this note. No Worker deployment, remote D1 migration or production secret change was performed.

**Important:** the local Python worker is still a deterministic stub, not a real AI agent. The hosted Gemini adapter exists in source, but production deployment, provider secrets and remote migrations are not verified. The dashboard and cloud APIs are a growing foundation, not yet a finished all-purpose autonomous operating system.

## Memory library (M16)

The dashboard includes memory search/filter, create, edit, delete, revision visibility and JSON export. Owner edits use a revision check, so a stale edit receives a conflict rather than silently overwriting a newer version. Confirmed, proposed, superseded, rejected and unknown statuses remain explicit. Only CONFIRMED memories are eligible for model context retrieval.

## Offline memory sync (M17)

Memory records are cached in browser IndexedDB. Offline create/edit/delete operations are queued and synchronized when a connection returns. The queue is limited to 100 operations / 2 MiB and uploads batches of at most 20. Server-side operation receipts make retries idempotent; revision checks surface conflicts for owner resolution.

This offline feature covers **memories only**. It does not sync tasks, plans, provider outputs or artifact content. IndexedDB is local to the browser/device; it is not automatic cross-device database replication. Clearing browser storage can remove unsynchronized local edits, so synchronize pending changes before clearing site data or switching devices.

## Artifact workspace (M18)

The workspace saves, edits, lists, downloads and deletes plain text, Markdown and valid JSON artifacts. Each artifact is limited to 50,000 characters; the store is capped at 500 artifacts and 25 MiB aggregate content. Revision checks prevent stale updates.

It does not currently upload binary files, ingest PDFs, parse Word documents, perform OCR or store files in R2. While offline, only cached artifact metadata is displayed; content operations require an online connection.

## Specialist task roles (M19)

Choose one specialist role for a task:
- General assistant
- Research specialist
- Study specialist
- Coding specialist

Every role uses the same provider and policy controls. The system records a specialist run and bounds its context/output/time. This is one specialist per task, not a multi-agent conversation or orchestrator. Roles do not independently access GitHub, run shell commands, browse arbitrary sites, write files or perform external actions.

## Quality and system health (M20)

The evaluation panel can run deterministic checks for completion status, non-empty output, output size, provider metadata and minimum answer length. The resulting PASS/WARN/FAIL and score measure only these checks. They do **not** prove factual accuracy or source correctness.

The diagnostics endpoint shows aggregate counts only. It does not expose prompts, memory content or artifact content.

A local-only D1 backup helper exports the local Wrangler database and verifies a temporary SQLite restore. This has not been run against the owner's actual local database as part of this development session. It is not a verified remote backup or disaster-recovery process.

## How to use the system

1. Sign in to the owner dashboard.
2. Create a task and select the role most relevant to it.
3. Review its status and the specialist run details.
4. Use the memory library to keep confirmed facts/preferences and source provenance.
5. Export memories periodically. When working offline, watch the queued-change and conflict indicators.
6. Save bounded Markdown/text/JSON outputs in the artifact workspace while online.
7. Run deterministic evaluation when a task completes, and interpret its checks as completeness indicators only.
8. Keep provider keys in server-side secrets. Free provider quota exhaustion must pause work; there is no paid fallback.

Examples of tasks:
- "Analyse the supplied UPSC Prelims GS-I papers from 2017–2026. Exclude CSAT and Mains. Cite the supplied sources and mark unsupported claims."
- "Use my SSC CGL Maths PYQs to build a formula sheet and error log. Preserve source coverage and do not invent facts."
- "Review this repository change and propose a minimal secure patch. Do not merge or deploy."

## Security and operational limits

- The owner password remains the Cloudflare secret `APP_PASSWORD`. Use a unique random value of at least 32 characters. Rotate it through Cloudflare secret controls, then revoke all sessions.
- The current single-owner password verifier uses constant-time SHA-256 digest comparison, not a slow password KDF. It is not a multi-user identity system.
- The local Python service must stay on loopback unless a trusted proxy is configured.
- Never put provider credentials or real personal data into source, logs, sample fixtures or public artifacts.
- No shell, arbitrary network, finance, security-change or external side-effect tool is enabled.
- Owner approval is not proof that an external action was executed. The system must only claim actions that have corresponding execution evidence.
- M16–M20 are merged into the integration branch but are not deployed. Remote D1 migrations, production secret changes, billing activation and external actions were not performed.

## Still to build

A natural-language planner, true multi-agent orchestration, project/workspace separation, PDF/Office parsing, content-aware artifact offline sync, safe GitHub/file tools, richer semantic evaluations, full audit UI, encrypted backup rotation and verified production deployment remain future work.
