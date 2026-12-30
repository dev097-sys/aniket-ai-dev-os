# Security Review — ANIKET PERSONAL AI OS

**Review date:** 30 December 2026
**Scope:** Static source review of local Python/SQLite and Cloudflare Worker/D1 code. This is not a penetration test, runtime assessment, cloud-account audit or proof of exploitability.

## Executive summary

The project has useful foundations: private API routes require sessions, session tokens are random and stored as hashes, state-changing Worker requests require a matching Origin, SQL values are parameterized, task inputs are bounded, provider credentials stay server-side, and high-impact action categories are blocked or approval-gated.

It is not yet safe to expose as a general autonomous agent or treat as production-ready. There is no enabled general-purpose tool executor, no complete orchestrator, no verified production deployment, and no independent security assessment.

## Findings

### S1 — Provider response buffering before size check
**Severity:** Medium resource-exhaustion / reliability risk.
Earlier code called response.text() and checked length only after the full body had been buffered. Error responses were parsed using response.json() without a byte bound. Chunked or missing Content-Length responses could therefore consume memory before rejection.
**M11 mitigation:** Stream response bytes, enforce the byte limit during reading, cancel on overflow, and bound provider error bodies before parsing. Regression tests cover oversized chunked success and error responses. CI is still required.

### S2 — Local proxy headers are trusted
**Severity:** Medium, conditional on network exposure.
The local Python server accepts X-Forwarded-For, X-Forwarded-Host and X-Forwarded-Proto when deriving client identity, origin and HTTPS status. Default bind is 127.0.0.1, reducing exposure. If bound publicly or placed behind a proxy that does not strip and overwrite these headers, a client may spoof identity/scheme and weaken IP throttling or cookie assumptions.
**Mitigation:** Keep loopback binding. Never expose the Python server directly to the internet. For a reverse proxy, trust forwarded headers only from a documented trusted proxy that overwrites incoming values. Add explicit trusted-proxy configuration before public hosting.

### S3 — Owner password uses fast SHA-256 rather than a password KDF
**Severity:** Medium credential-hardening gap; impact depends on secret entropy/exposure.
Local and Worker implementations compare SHA-256 digests of the configured and supplied owner password. The password is not stored in the application database, so a database-only leak does not directly reveal it. A weak or reused password remains vulnerable to offline guessing if environment configuration or a password-equivalent is exposed.
**Mitigation:** Use a unique high-entropy random owner secret from a password manager and store it only in platform secrets or local environment. Before multi-user support, implement Argon2id or scrypt with a migration plan.

### S4 — Worker login throttling is IP-bucket based
**Severity:** Medium operational hardening gap.
Five failures per 15-minute window per IP helps against simple guessing but does not stop distributed attempts across many IPs.
**Mitigation:** Keep the high-entropy secret; add edge rate limiting / bot controls and alerts before public exposure. Keep application throttling enabled.

### S5 — Session lifetime and revocation controls are limited
**Severity:** Medium operational risk.
Worker sessions last seven days. Logout revokes the current session. There is no owner-facing revoke-all-sessions or credential-rotation workflow, and changing the configured password does not automatically delete existing session rows.
**Mitigation:** Add revoke-all-sessions, rotate sessions after credential changes, and document emergency recovery. Verify Secure cookie on the actual HTTPS deployment.

### S6 — Static asset security headers need a production policy
**Severity:** Low to Medium, depending on dashboard content and hosting.
Local static responses set nosniff and no-cache but do not set CSP, frame-ancestors, Referrer-Policy or Permissions-Policy. Worker JSON responses have headers, but static assets are served separately.
**Mitigation:** Add restrictive CSP compatible with vanilla JS/CSS, frame-ancestors 'none', Referrer-Policy and Permissions-Policy. Avoid inline scripts and unsafe-eval. Verify deployed headers.

### S7 — Python tests were absent from existing GitHub Actions
**Severity:** Medium regression risk.
The original workflow ran Worker provider tests and local D1/Worker smoke tests only; it did not run apps/local-os/tests.
**M11 mitigation:** Add a Python 3.12 job running the standard-library unittest suite and expand path filters. Merge only after CI passes.

### S8 — Provider quota wait-state needs end-to-end validation
**Severity:** Medium reliability / cost-control risk.
The task status vocabulary includes WAITING_FOR_PROVIDER, but current quota error handling may classify quota exhaustion as terminal. Verify that exhausted quota pauses safely and can resume without paid fallback.
**Mitigation:** Add tests for quota exhaustion, missing credentials and recovery when a free provider becomes available. Persist a resumable WAITING_FOR_PROVIDER state.

### S9 — Public repository requires historical secret hygiene
**Severity:** Context-dependent.
Repository visibility was observed as public. Source and guide files may be readable by anyone. This review is not a complete historical secret scan and does not prove that no secret was ever committed.
**Mitigation:** Review GitHub secret-scanning/push-protection alerts, scan current files and full Git history, rotate any credential ever committed, and move private notes or personal data out of the public repository. Deleting a secret from the latest commit does not remove it from history.

## Existing strengths
- Random opaque session tokens; only token hashes stored.
- HttpOnly and SameSite=Strict cookies.
- Worker Origin check for state-changing API requests.
- Parameterized SQL and allowlisted request fields.
- Bounded task prompts, payload nesting and approval payload sizes.
- Server-side Gemini key and store:false in provider requests.
- No general-purpose shell, arbitrary filesystem or unrestricted external network executor is enabled.
- Financial and security-change actions are blocked; external writes and destructive actions require approval.
- Approval resumption does not itself execute a proposed external action.

## What this review does not establish
- No production Worker URL, production headers, deployed secrets or live D1 migration state were verified.
- No Cloudflare account configuration, WAF, edge rate limits, backup retention or access logs were inspected.
- No full-history secret scan, dependency/SBOM audit or penetration test was performed.
- No independent reviewer has certified the application secure.

## Release gates
1. Worker and Python CI pass on the exact commit.
2. Scan current files and Git history for secrets; rotate any exposed credential.
3. Verify production cookie flags, Origin policy, CSP and HTTPS.
4. Add revoke-all-sessions and credential-rotation procedure.
5. Test quota exhaustion, WAITING_FOR_PROVIDER and resume.
6. Test backup restore and D1 recovery.
7. Complete threat modelling and independent review before enabling an external-action executor.
8. Keep deployment, remote migrations and paid billing disabled until explicitly approved.