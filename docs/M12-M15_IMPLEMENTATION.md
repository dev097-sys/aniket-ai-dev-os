# M12–M15 implementation notes

**Branch:** `m12-m15/secure-planner-executor`  
**Target:** `feat/personal-ai-os-foundation`  
**State:** implementation staged for exact-head CI and integration review. Not deployed. Migrations 0007 and 0008 have not been applied to remote D1.

These four milestones create a controlled foundation for security lifecycle, tool discovery, planning and bounded execution. They do not turn the product into a general autonomous agent yet.

## M12 — owner session lifecycle

Migration `0007_owner_credentials_and_session_generation.sql` adds a single-owner credential-generation record and binds every session row to the generation current when the login password was verified.

The session creation query uses `INSERT … SELECT` guarded by that generation. If the generation changes between password verification and session creation, no session is issued. This prevents a login that began with the old credential from silently creating a fresh session after global revocation.

Authenticated controls:

| Route | Method | Purpose |
|---|---|---|
| `/api/security/sessions` | GET | List up to 50 unexpired sessions and identify the current session |
| `/api/security/sessions/revoke-all` | POST | Atomically advance the credential generation, delete all sessions and expire the current cookie |

Password credential rotation is deliberately **not** implemented inside the Worker. The owner password remains the Cloudflare Worker secret `APP_PASSWORD`, which is not copied into D1 or browser storage. On the Workers Free plan, requests have a 10 ms CPU budget; a server-side password KDF with hundreds of thousands of iterations is not a safe design assumption for this zero-budget deployment. The code therefore retains the existing constant-time SHA-256 digest comparison instead of introducing a KDF that could make Free-tier logins unreliable.

**Operational rotation procedure (not run by this code change):**

1. Choose a unique, randomly generated password with at least 32 characters and store it in a password manager.
2. Update the `APP_PASSWORD` Worker secret through the Cloudflare dashboard or `wrangler secret put APP_PASSWORD` (do not put the value in source, chat, command arguments or shell history). Updating a Worker secret publishes a new Worker version; treat it as a deployment.
3. After the new version is active, sign in with the new password and call `POST /api/security/sessions/revoke-all`. This invalidates existing sessions, including sessions from other devices.
4. Sign in again. Confirm that the old password no longer authenticates and the old cookies receive 401.

The owner password should be high entropy because the app must verify it within the Free-tier CPU budget. The login route is protected by the existing per-IP throttle, but that throttle is not a replacement for Cloudflare edge rate limiting on a public deployment. Do not rotate the secret as part of routine CI, and do not treat this milestone as proof of production auth configuration.

## M13 — typed capability manifest

`src/tool-registry.js` is a static, server-owned registry. The model or browser can request a registered tool ID, but cannot register handlers, broaden schemas, choose capability categories or provide trusted approval flags.

Each definition includes:
- stable tool ID and version;
- named owner and capability category;
- strict input and output shape metadata;
- maximum input and output byte budgets;
- enabled state, side-effect declaration and network-access declaration.

The first registry contains only three enabled internal read tools: `tasks.list`, `tasks.get` and `memories.search`. The latter can return only CONFIRMED memories. No shell, arbitrary code, arbitrary URL, external provider or write tool is registered.

`GET /api/tools` exposes the authenticated capability manifest. It is read-only; unsupported methods return 405.

## M14 — deterministic plan model

`src/planner.js` validates a plan proposal without asking an LLM to invent executable tool calls. A proposal contains a human-readable goal and an explicit ordered list of steps. Each step names a registered tool, supplies schema-checked input and may depend only on earlier steps. This ordering prevents forward references and dependency cycles.

Current hard limits:
- 12 steps maximum;
- 16,000 aggregate input bytes;
- 48,000 estimated output bytes;
- 120-second declared execution budget;
- per-tool input and output limits from the registry.

Migration `0008_add_plans.sql` persists plans, ordered steps, stable step keys, per-step results and plan events. The API supports:
- `POST /api/plans` — validate and persist a plan;
- `GET /api/plans` — list up to 20 plans;
- `GET /api/plans/:id` — inspect plan, dependencies, statuses and saved results;
- `POST /api/plans/:id/run` — run the bounded read-only plan;
- `POST /api/plans/:id/cancel` — cancel a READY or PAUSED plan.

**Important limit:** there is not yet a natural-language-to-plan generator or a visual plan editor. The caller must supply the explicit step list. Future specialist-agent/orchestrator work may propose a plan, but the deterministic validator must remain the authority that accepts or rejects it.

## M15 — bounded internal read executor

`src/tool-executor.js` executes only explicit handlers for the three registered read tools. Every call revalidates the registry and input; the model cannot provide SQL. Database values are parameterized. Memory search escapes LIKE wildcard characters and filters to CONFIRMED records. Results are checked against per-tool output limits before persistence.

Plan execution:
- claims a D1 lease to prevent concurrent execution of the same plan;
- checkpoints each step as PENDING, RUNNING, FAILED or COMPLETED;
- stores bounded results and safe error codes;
- pauses after a step failure so the owner can inspect and retry;
- supports recovery of stale RUNNING work because all current tools are reads;
- treats replay of a completed plan as idempotent.

The executor has **no arbitrary shell, filesystem write, unrestricted network, email, financial action, security-change or external side-effect capability**. Owner approval records from earlier milestones do not expand this tool allowlist. External writes and destructive actions remain outside M15 and must be separately designed with approval rechecks immediately before any side effect.

## Verification and release boundary

The branch includes:
- Node unit tests for session generation/revocation, registry schemas, planner budgets and rejection cases;
- isolated local D1/Worker smoke coverage for authentication/session invalidation, tool manifest, plan persistence, dependency rejection, read-only execution and idempotent replay;
- inclusion of the new smoke suite in `scripts/ci-smoke.sh`;
- migrations exercised only by the local CI database.

The branch is not complete until GitHub Actions pass on the latest exact PR head and the PR is reviewed/merged into the integration branch. No remote D1 migration, Worker deployment, Cloudflare secret change, paid service or billing activation is part of this work. `main` remains the release branch and is not changed here.
