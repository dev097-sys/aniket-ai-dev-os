# Development Roadmap — ANIKET PERSONAL AI OS

Work proceeds on feature branches, is reviewed and tested, and is merged into `feat/personal-ai-os-foundation`. Only a verified release is promoted to `main`; deployment, remote migrations and production secret changes remain separately approved operations.

## Milestone status

| Milestone | Deliverable | Current state |
|---|---|---|
| M11 | Provider streaming bounds, security review and combined Worker/Python CI | Merged; PR and integration CI passed |
| M12 | Session generation, revoke-all, operator secret-rotation procedure | Merged in PR #12; CI passed |
| M13 | Typed server-owned capability registry | Merged in PR #12; three read-only tools enabled |
| M14 | Deterministic, persistent bounded plan API | Merged in PR #12; explicit step proposals only |
| M15 | Lease-guarded read-only internal executor | Merged in PR #12; no shell or external side effects |
| M16 | Memory review, edit, delete, revision and paginated export | Merged in PR #14; exact-head CI passed; post-merge integration CI passed |
| M17 | IndexedDB offline memory cache, idempotent queue, revision conflicts | Merged in PR #14; memory-only; exact-head CI passed; post-merge integration CI passed |
| M18 | Bounded D1 text/Markdown/JSON artifact workspace | Merged in PR #14; 500-item / 25 MiB aggregate cap; exact-head CI passed |
| M19 | Server-owned research/study/coding/general specialist roles | Merged in PR #14; one specialist per task, no tool grants; exact-head CI passed |
| M20 | Deterministic task checks, aggregate diagnostics, local backup verifier and release hygiene | Merged in PR #14; synthetic restore tests; exact-head CI passed; post-merge integration CI passed |

## M16–M20 acceptance boundaries

- M16 must prove revision-safe owner edits, retained audit events and complete paged export.
- M17 must prove idempotent replay, atomic revision compare-and-swap, safe conflict handling, bounded local queue and retention cleanup. Offline sync is memory-only.
- M18 must prove MIME/type/size checks, secret-like content rejection, optimistic artifact revisions and bounded aggregate storage. Binary files and PDF parsing are not included.
- M19 must prove one specialist profile per task, durable run lifecycle and shared provider/policy boundaries. This is not a multi-agent orchestrator.
- M20 must prove deterministic evaluator behaviour, privacy-safe aggregate diagnostics, local SQL dump restore/integrity tests and source/release hygiene. Deterministic checks do not prove correctness; synthetic restore tests do not prove a remote recovery.

## Release gates

A milestone is not complete merely because code exists. Require:
1. Unit tests for normal, invalid, boundary and failure cases.
2. Local D1/Worker smoke tests using synthetic data.
3. Python backup-verifier tests and source/release checks.
4. GitHub Actions success on the exact latest PR head.
5. Review for credentials, injection, access-control bypass, unbounded growth and external side effects.
6. Documentation that distinguishes implemented, merged, deployed and unverified state.

No remote D1 migration, Worker deployment, production secret change, paid service or billing activation is part of routine milestones.
