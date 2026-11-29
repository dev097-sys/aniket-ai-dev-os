# ANIKET PERSONAL AI OS — Local Python + SQLite Core (Stage 1)

Minimal, standard-library-only Python (`3.12+`) and SQLite implementation designed for Google Cloud Shell development and portable to Cloudflare Workers + D1 + Queues later.

## Features in Stage 1
- **SQLite persistence** with a D1-compatible relational schema (`projects`, `tasks`, `task_events`, `memories`, `approvals`, `skills`, `artifacts`, `sessions`, `login_attempts`, `sync_outbox`).
- **Single-owner session authentication** (`POST /api/login`, `GET /api/me`, `POST /api/logout`) with SHA-256 hashed session tokens, `HttpOnly`/`SameSite=Strict` cookies, HMAC-hashed IP throttling, and proxy-safe same-origin validation.
- **Durable task lifecycle & idempotent queue worker** (`POST /api/tasks`, `GET /api/tasks`, `GET /api/tasks/<id>`, `POST /api/tasks/<id>/cancel`) with atomic `sync_outbox` dispatch, task leases, bounded retries, startup recovery, and a deterministic no-AI stub provider (`ProviderPort`).
- **Backend-enforced permission & approval gates** (`GET /api/approvals`, `POST /api/approvals/<id>`) blocking `SECURITY_CHANGE` and `FINANCIAL` actions by policy and pausing `EXTERNAL_WRITE` / `DESTRUCTIVE` actions for explicit owner approval.
- **Tablet-friendly vanilla HTML/CSS/JS dashboard** (`web/`) using safe DOM rendering (`textContent`).

## Running Locally in Cloud Shell

```bash
cd apps/local-os
read -r -s -p "Local dashboard password (min 8 chars): " LOCAL_APP_PASSWORD; echo
export LOCAL_APP_PASSWORD
python3 app.py
```

Open `http://127.0.0.1:8765` (or Cloud Shell Web Preview on port `8765`).

## Running Automated Tests

```bash
cd apps/local-os
python3 -m unittest discover -s tests -v
```

## Stage 1 Limitations
- Uses a deterministic local stub provider (`DeterministicStubProvider`); no external AI APIs are called.
- Single-process local server bound to `127.0.0.1`; not a 24/7 public host when Cloud Shell suspends.
- Local SQLite data resides in `apps/local-os/data/` (ignored by Git) and is not synced to cloud storage yet.
