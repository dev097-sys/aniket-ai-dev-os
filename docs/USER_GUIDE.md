# User Guide — What ANIKET PERSONAL AI OS Is Meant to Do

## The product in one sentence

A private, tablet-first command centre where you describe an outcome, inspect the plan, let bounded AI workflows do the work, review evidence and outputs, and retain confirmed knowledge for future tasks.

## What is real today

The repository contains two foundations:
- A local Python + SQLite prototype with a browser dashboard, single-owner login, task lifecycle, deterministic stub worker and approval policy.
- A Cloudflare Worker + D1 + Queues backend with session authentication, task APIs, memory APIs, approval APIs, queue recovery, a server-side Gemini adapter and resumable approval checkpoints.

Automatic retrieval of confirmed memories has been merged. The Gemini response streaming hardening and expanded CI are currently in M11 review.

**Important:** the local prototype's worker is a deterministic stub, not a real AI assistant. The cloud provider adapter exists in source, but the production Worker, secrets and remote migrations have not been verified. The current dashboard is a foundation, not the finished Personal AI OS interface.

## How you will use the finished product

### 1. Start with a project
Create a workspace such as UPSC Intelligence, SSC CGL, Personal AI Development or Research Library. Each project will have its own files, tasks, confirmed memories, outputs and history.

### 2. Give an outcome, not technical instructions
Examples:
- "Analyse the 2017–2026 UPSC Prelims GS-I papers I have supplied. Keep CSAT and Mains outside this project. Identify topic trends and produce a cited report."
- "Use my SSC CGL Maths PYQs to create a chapter-wise formula sheet, classify difficulty and generate revision questions. Do not invent source content."
- "Inspect my authorized GitHub repository, find the next safe implementation task, create a feature branch, make the smallest coherent change and run tests. Do not merge or deploy."

### 3. Inspect the plan
Before work begins, the system should show:
- the task steps and dependencies;
- which files, memories and tools it intends to use;
- which model/provider will receive the prompt and source material;
- expected outputs and validation criteria;
- any step requiring your approval.

### 4. Let the system work within boundaries
The orchestrator will assign specialist roles only after they exist and will call tools through a backend registry. Each tool will have a narrow schema, permission category, size/time limits and audit event. It must not execute arbitrary model-generated shell commands.

### 5. Review the result
You should receive the output, source references, files created, test results, unresolved uncertainties and actions taken. You can ask for a revision, reject it, or accept it into the project library.

### 6. Build durable memory
The system should propose useful facts for memory with provenance and confidence. You should be able to review, correct, export and delete them. Only confirmed memories should be injected into future task context.

## User scenarios

| Area | What you could ask it to do | Expected result |
|---|---|---|
| UPSC GS-I | Analyse supplied PYQs and identify trends | Topic map, source-linked report, revision priorities and practice set |
| SSC CGL | Analyse notes, PYQs and mock mistakes | Formula sheets, error log, flashcards and revision schedule |
| Software projects | Inspect repository and implement a bounded change | Feature branch, code diff, tests and pull request |
| Research | Compare source documents and extract evidence | Structured notes, claim/source matrix and report |
| Personal productivity | Break a goal into tasks and monitor progress | Resumable task plan, reminders when supported and status history |

## Safety and ownership

- Your provider API key belongs in server-side secrets, never in browser code or Git.
- New external providers and data transfers must be disclosed.
- Financial actions and security changes remain blocked.
- External writes and destructive actions require explicit owner approval.
- Approval is not the same as execution; the system must show whether an action was actually performed.
- You can stop work and should have controls to revoke sessions, inspect memory, export data and delete data.
- Never use the local Python server as an internet-facing server. Keep it on loopback unless a properly secured trusted proxy is configured.

## What is not promised

The system does not guarantee correct answers, exam predictions, code without bugs, uninterrupted free model access or automatic completion of tasks that require unavailable tools. It must communicate uncertainty and provider limits. Free-tier quota exhaustion should pause work rather than trigger a paid fallback.

## First usable release checklist

- Private authenticated tablet dashboard.
- Provider-backed task execution with visible provider and quota state.
- Project-scoped files and artifact storage.
- Confirmed memory review and deletion controls.
- Safe tool registry and deterministic planner.
- Approval inbox with explicit action details.
- Reliable task resume, cancellation, export and backup.
- Combined CI and documented recovery procedure.
