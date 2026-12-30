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
- Persistent memory API and deletion audit.
- Action proposal and owner approval APIs.
- Versioned approval checkpoints and safe workflow resumption.

### Data
- Cloudflare D1 is the durable source of truth for tasks, events, sessions, memories, approvals and outbox state.
- Browser IndexedDB/offline synchronisation is planned but not yet implemented.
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
| M6 | Provider contract, Gemini adapter, consumer and recovery hardening | Implemented; CI evidence recorded |
| M7 | Persistent memory API | Merged; local D1/CI tested; remote deployment not verified |
| M8 | Action policy and owner approval API | Merged; local D1/CI tested |
| M9 | Durable approval checkpoint and safe workflow resume | Merged 30 Dec 2026; CI passed |
| M10 | Automatic confirmed-memory context retrieval | Merged 30 Dec 2026; exact PR head CI passed |
| M11 | Bounded provider response streaming, security review and combined Python/Worker CI | In progress on feature branch |\n| Later | Tool registry, specialist agents, orchestrator, IndexedDB sync, UI expansion, evaluation and release hardening | Not yet complete |

## 6. Immediate implementation order

1. Complete M11 provider streaming bounds and run both Worker and Python suites in CI.
2. Build a reviewed, typed tool registry with read-only internal tools first.
3. Add a deterministic orchestration contract and task-plan representation.
4. Add bounded specialist-agent roles only after the tool boundary is stable.
5. Build memory review/editing and browser IndexedDB synchronisation.
6. Add evaluation, artifact handling, backup and recovery.
7. Complete integration/security review and promote a verified release to main.

## 7. Testing and release gates

A milestone is ready to merge only when:
- Unit tests cover normal, invalid, boundary and failure cases.
- Local D1/Worker smoke tests pass using synthetic data.
- GitHub Actions passes on the exact PR head.
- The diff is reviewed for credential leakage, injection, access-control bypass, unbounded input/output and unintended external side effects.
- Documentation accurately distinguishes implemented, tested, deployed and unknown.
- No production secret, remote migration, billing change or deployment is required for CI.

Promotion to main requires integration tests and an explicit release review. Production deployment, live secret configuration and remote database migrations are separate operations.

## 8. Budget and provider policy

- Do not add a paid provider or dependency as a fallback.
- Do not assume a free quota, model name or service availability without current verification.
- Use fake providers and local D1 in CI.
- Live provider calls are optional operational tests and must never be required for ordinary CI.
- If a free quota is exhausted, persist a safe waiting state and resume only when a legitimate free provider is available.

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

## 10. Definition of done

The project is complete only when the owner can use the tablet interface to create a goal, the system can plan and execute a bounded workflow using persistent memory and approved tools, results are validated and saved, interrupted work can resume, security policy is enforced by the backend, and the complete system passes reproducible integration and security tests within the ₹0 constraint.
