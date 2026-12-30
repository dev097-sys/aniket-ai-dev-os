# Development Roadmap — Next Ten Goals

This roadmap is the implementation sequence for ANIKET PERSONAL AI OS. Work remains on feature branches, is reviewed and tested, and is merged into the integration branch before a verified release is promoted to main.

## 6. Next ten development goals

| Goal | Milestone | Deliverable | Acceptance condition |
|---|---|---|---|
| 1 | M11 | Provider streaming limits, security review and combined Worker/Python CI | Oversized responses are rejected during streaming; both CI jobs pass |
| 2 | M12 | Owner credential/session lifecycle hardening | High-entropy setup guidance, revoke-all sessions, rotation procedure and regression tests |
| 3 | M13 | Typed tool registry and capability manifest | Every tool has a schema, permission category, bounded inputs/outputs and explicit owner |
| 4 | M14 | Deterministic planner and workflow schema | Goals become inspectable, resumable plans with step dependencies and budgets |
| 5 | M15 | Safe internal tool executor | Read-only project/file metadata tools first; no arbitrary shell or unrestricted network |
| 6 | M16 | Memory management UI and controls | Owner can review, correct, export and delete memories; provenance and status visible |
| 7 | M17 | IndexedDB offline-first sync | Local queue, idempotent sync, conflict policy and recovery tests |
| 8 | M18 | Artifact and document workspace | Upload, parse, create and retrieve bounded artifacts with file-type and size checks |
| 9 | M19 | Specialist agents and orchestrator | Research, coding and study roles operate through the same tool/policy boundary with token/time budgets |
| 10 | M20 | Evaluation, observability, backup and release readiness | Task quality checks, privacy-safe logs, tested restore, security gates and tablet usability review |

No goal is complete merely because its code exists. Each requires tests, documentation, CI evidence and integration review.



## Definition of completion

A milestone must include working code, tests for normal and adversarial cases, a documented security boundary, CI evidence on the exact PR head, and a clear statement of anything not yet deployed. Do not call a prototype production-ready. No paid service, billing activation, public deployment, remote migration or external side effect is part of a normal code milestone.
