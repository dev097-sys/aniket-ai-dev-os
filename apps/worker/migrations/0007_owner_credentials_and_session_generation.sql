-- M12: owner credential lifecycle and session-generation invalidation.
CREATE TABLE auth_state (
  id TEXT PRIMARY KEY CHECK (id = 'owner'),
  credential_version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO auth_state (id, credential_version, updated_at)
VALUES ('owner', 1, CAST(strftime('%s', 'now') AS INTEGER));

ALTER TABLE sessions
  ADD COLUMN credential_version INTEGER NOT NULL DEFAULT 1;

CREATE INDEX idx_sessions_credential_version
  ON sessions(credential_version, expires_at);

CREATE TABLE owner_credentials (
  id TEXT PRIMARY KEY CHECK (id = 'owner'),
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  iterations INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
