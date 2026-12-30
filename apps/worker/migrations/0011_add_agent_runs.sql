-- M19: specialist run ledger with durable status and a privacy-safe event trail.
CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL UNIQUE,
  agent_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'RETRY_PENDING', 'COMPLETED', 'FAILED')),
  budget_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);
CREATE TABLE agent_run_events (
  id TEXT PRIMARY KEY,
  agent_run_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  FOREIGN KEY (agent_run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
);
CREATE INDEX idx_agent_runs_status_created
  ON agent_runs(status, created_at);
CREATE INDEX idx_agent_run_events_run_created
  ON agent_run_events(agent_run_id, created_at);
