# ANIKET PERSONAL AI OS — Master Blueprint

**Document status:** Living project source of truth  
**Last reviewed:** 30 December 2026  
**Repository:** https://github.com/dev097-sys/aniket-ai-dev-os  
**Current integration branch:** `feat/personal-ai-os-foundation`  
**Budget constraint:** ₹0; no mandatory paid services or silent paid fallback.

## 1. Mission

Build a general-purpose Personal AI Operating System that lets its owner give a goal, have the system plan and execute bounded work, retain useful memory, use approved tools, create deliverables, validate results, and resume interrupted workflows.

The product is a coordination and execution layer around models, memory, tools and projects—not a single chatbot and not a replacement for every external application.

## 2. Owner requirements and non-negotiable constraints

- Primary control device: Android tablet through a responsive browser interface.
- Compute: hybrid local and cloud; do not require heavy local inference on the tablet.
- Budget: ₹0. Never activate billing, create paid resources, add payment details, or silently fall back to a paid model.
- Providers: interchangeable adapters; a missing or exhausted free quota must pause work as WAITING_FOR_PROVIDER.
- Memory: hybrid local/cloud direction, with explicit provenance, certainty, retrieval and deletion controls.
- Autonomy: high for reversible internal work; backend-enforced owner approval for consequential external writes and destructive actions.
- Security: credentials remain server-side; untrusted files, websites, memory and model output never override backend policy.
- Stability: evolve the existing repository incrementally; do not rebuild working components without evidence.
- Git: feature branches → integration branch → verified release on main. Deployment remains a separate owner-approved operation.

## 3. Product capabilities

1. Goal intake and task planning.
2. Durable task lifecycle, events, retries and recovery.
3. Replaceable AI provider adapters.
4. Persistent, classified memory with provenance and certainty.
5. Retrieval of relevant confirmed memory into task context.
6. Explicit action policy and approval checkpoints.
7. Tool registry with narrow, typed contracts and least privilege.
8. Specialist agent roles coordinated by an orchestrator.
9. Research, document processing and deliverable creation.
10. Tablet-friendly dashboard and local/offline support.
11. Evaluation, auditability, backup and controlled maintenance.

These are target capabilities. A capability is not complete until its code, tests and integration evidence exist.

## 4. Current architecture

### Hosted Worker
- Authenticated API and static dashboard.
- Task creation, listing and detail routes.
- Queue consumer with bounded attempts and leases.
- Scheduled recovery sweep and durable dispatch outbox.
- Server-side Gemini adapter behind a provider-neutral contract.
- Persistent memory API with owner edit, revision checks, export and deletion audit.
- Memory-only IndexedDB offline queue with idempotent server receipts and compare-and-swap conflicts (merged in PR #14; exact-head CI passed).
- Bounded D1 artifact API for text, Markdown and JSON (merged in PR #14; exact-head CI passed).
- Single-specialist-per-task registry and run ledger using the shared provider/policy boundary (merged in PR #14; exact-head CI passed).
- Deterministic task evaluations, aggregate-only diagnostics and local backup verifier (merged in PR #14; exact-head CI passed).
- Action proposal and owner approval APIs.
- Versioned approval checkpoints and safe workflow resumption.

### Data
- Cloudflare D1 is the durable source of truth for tasks, events, sessions, memories, approvals and outbox state.
- Browser IndexedDB cache and conflict-aware offline synchronization are implemented for memory records only in the integration branch; tasks, plans, artifacts and other data are not replicated offline.
- SQLite-compatible local Python prototype remains a separate local foundation.

### Security boundaries
- One-owner authentication model; hashed session tokens; HttpOnly/SameSite cookies; login throttling and same-origin checks.
- Provider credentials are server-side only.
- SQL is parameterized and request/result sizes are bounded.
- READ_INTERNAL and WRITE_INTERNAL are policy categories; EXTERNAL_READ is blocked unless explicitly allowlisted; EXTERNAL_WRITE and DESTRUCTIVE require owner approval; SECURITY_CHANGE and FINANCIAL remain blocked.
- Approval resumes analysis/preparation only. No external-action executor is currently enabled.
- Never add unrestricted shell, filesystem or network access to runtime agents.

## 5. Milestone status

| Milestone | Scope | Status |
|---|---|---|
| M0–M1 | Repository audit and local Python/SQLite foundation | Implemented |
| M2–M5 | Worker, authentication, D1 schema, task API, queue and recovery | Implemented and locally tested |
| M6–M8 | Provider adapter, persistent memory and approval APIs | Merged; local D1/CI tested; production state not verified |
| M9–M10 | Approval checkpoints, safe resume and confirmed-memory retrieval | Merged 30 Dec 2026; CI passed |
| M11 | Provider response streaming bounds, security review and combined CI | Merged 30 Dec 2026; PR and integration CI passed |
| M12–M15 | Session generation/revocation, typed registry, planner and bounded read executor | Merged in PR #12; exact-head and post-merge CI passed |
| M16 | Memory management UI, revision-safe edits and paginated export | Implemented on M16–M20 merged in PR #14; exact-head CI passed |
| M17 | IndexedDB offline memory cache, idempotent sync and conflict handling | Implemented on merged in PR #14; memory-only; exact-head CI passed |
| M18 | D1 text/Markdown/JSON artifacts with revision and storage limits | Implemented on merged in PR #14; exact-head CI passed; no binary/PDF parsing |
| M19 | Server-owned general/research/study/coding role profiles and run ledger | Implemented on feature branch; one specialist per task; CI pending |
| M20 | Deterministic task checks, aggregate diagnostics, local backup verifier and release hygiene | Implemented on feature branch; synthetic tests; CI pending |

## 6. Next ten development goals

| Goal | Milestone | Deliverable | Acceptance condition | Current state |
|---|---|---|---|---|
| 1 | M11 | Provider streaming bounds, security review and combined CI | Worker and Python suites pass | Merged; CI passed |
| 2 | M12 | Owner session lifecycle | Session-generation invalidation and global revocation | Merged; CI passed |
| 3 | M13 | Typed tool registry | Server-owned schemas, capabilities and budgets | Merged; CI passed; three read tools |
| 4 | M14 | Deterministic planner | Persistent, inspectable bounded plans | Merged; CI passed; explicit steps only |
| 5 | M15 | Safe internal executor | Lease-guarded read-only execution | Merged; CI passed |
| 6 | M16 | Memory management | Revision-safe owner edit, export, conflict-aware UI and delete audit | Feature branch; CI pending |
| 7 | M17 | Offline memory sync | Bounded IndexedDB queue, idempotency receipts and version CAS | Feature branch; memory records only; CI pending |
| 8 | M18 | Artifact workspace | Bounded D1 text/Markdown/JSON store | Feature branch; no binary/PDF processing; CI pending |
| 9 | M19 | Specialist roles | One role per task, shared provider/policy and durable run records | Feature branch; not multi-agent orchestration; CI pending |
| 10 | M20 | Evaluation and release readiness | Deterministic checks, aggregate diagnostics, local restore verifier and hygiene gate | Feature branch; CI pending |

No goal is complete merely because code exists. Each requires exact-head CI, integration review and a truthful statement of deployment status.

## 7. How the owner will use the finished product

The finished system is intended to be a browser-based command centre on the Android tablet.

### Daily workflow
1. Open the private dashboard and sign in.
2. Create a project or select an existing one.
3. State the outcome in plain language and attach permitted source files.
4. Review the proposed plan, scope, data sources, expected artifacts and any actions requiring approval.
5. Start the task. The orchestrator assigns bounded specialist roles and approved tools.
6. Watch task state, progress, provider availability and approval requests.
7. Review the result, source trail and validation report; accept, revise or reject it.
8. Save useful facts to memory and export the resulting artifacts.

### Example projects
- **UPSC Intelligence:** analyse only the approved GS-I PYQ corpus, classify trends, produce chapter/topic notes, maintain source references and generate practice sets. Corpus scope must be explicitly configured; it must not silently expand into CSAT or Mains.
- **SSC CGL preparation:** process user-provided notes and PYQs, build formula sheets, identify recurring question patterns, create revision material and track test mistakes. The system must label predictions as estimates, not guaranteed questions.
- **Software development:** inspect an authorized GitHub repository, plan a change, create a feature branch, edit code, run tests, open a PR and report the diff. Merge and deployment remain separate gated actions.
- **Research and knowledge management:** process files, extract claims, keep citations, compare sources, create Obsidian-ready notes and retain confirmed project context.
- **Personal operations:** maintain task lists, project records and recurring workflows; any external write, financial action or security change remains blocked or approval-gated according to policy.

### What the owner should expect at each stage
- **Current repository:** foundations and APIs exist, but the local Python worker uses a deterministic stub. The cloud Worker has a Gemini adapter, but production deployment and secret configuration are not verified. There is not yet a general tool executor or complete orchestrator.
- **First usable release:** private login, task dashboard, real provider-backed bounded tasks, memory management, visible approvals and downloadable artifacts.
- **Target product:** a reliable tablet-first personal workspace that can plan and execute multi-step research, study and coding work, remember confirmed context, resume interrupted tasks and show evidence for its outputs.

### Owner control
The system should ask before sending data to a new external service, publishing, deleting, spending money, changing security settings, merging to the release branch or deploying. It must show what it plans to do and what it actually did. The owner can stop tasks, revoke sessions, inspect memory and export or delete stored data.

## 8. Immediate implementation order

M11–M20 are now merged into the integration branch. PR #14 passed exact-head CI; the post-merge integration workflow is being checked. The next work should focus on:
1. Complete post-merge integration validation and manual Android tablet usability testing.
2. Manually test the Android tablet flow, especially airplane-mode recovery, local conflict resolution and export/download.
3. Improve project/workspace separation and let the deterministic planner prepare human-readable plans from owner goals without giving models direct execution authority.
4. Design true multi-agent orchestration only after tool invocation and evaluation gates have proven robust.
5. Add a separately threat-modelled, allowlisted safe file/GitHub capability layer; no arbitrary shell or unrestricted network.
6. Expand artifact ingestion to PDF/Office formats only with explicit size, parser, data-retention and offline boundaries.
7. Perform release security review, backup/restore exercise, production configuration check and explicit release approval.

`main` promotion, production deployment, remote D1 migrations and secret changes remain separately approved release operations.

## 9. Known gaps

- No complete orchestrator or specialist-agent registry.
- No runtime tool executor.
- No automatic memory editing/versioning interface.
- No IndexedDB offline cache or conflict-aware sync.
- No semantic/vector retrieval.
- No robust artifact store and project workspace UI.
- No complete evaluation/observability subsystem.
- No verified production deployment or remote migration state.
- The current repository is public; no private operational data or secrets may be committed.

## 9. Known gaps

- No natural-language-to-deterministic-plan generator or visual plan editor; plans currently require explicit registered steps.
- The tool executor still supports only three internal read tools. No arbitrary shell, filesystem write, unrestricted network, GitHub write or external side-effect executor exists.
- M16–M20 are merged into the integration branch but are not deployed; exact-head CI passed and post-merge workflow confirmation is pending.
- M17 offline synchronization covers memories only. Browser IndexedDB is device/profile-local; it is not whole-app replication or a substitute for backup. Offline-first startup/service-worker support is not claimed.
- M18 supports bounded text/Markdown/JSON in D1 only. It does not parse PDFs/Office files, perform OCR, upload binaries or use object storage.
- M19 is one specialist role per task, not a multi-agent orchestrator or agent delegation system.
- M20 evaluations are deterministic completeness heuristics, not factuality/ground-truth verification. Aggregate diagnostics are privacy-safe counts only.
- Backup export/restore code has synthetic restore tests; no real owner database backup, remote backup or disaster-recovery exercise has been performed.
- No verified production deployment, production secret configuration or remote migrations for M12–M20.
- The owner authentication implementation still uses constant-time SHA-256 comparison and is a single-owner prototype, not a multi-user identity platform.
- The repository is public; no private operational data or secrets may be committed.

## 10. Definition of done

The project is complete only when the owner can use the tablet interface to create a goal, the system can plan and execute a bounded workflow using persistent memory and approved tools, results are validated and saved, interrupted work can resume, security policy is enforced by the backend, and the complete system passes reproducible integration and security tests within the ₹0 constraint.
