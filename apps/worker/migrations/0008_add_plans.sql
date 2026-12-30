-- M14: durable, inspectable plans and idempotent read-only step checkpoints.
CREATE TABLE plans (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('READY', 'RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED')),
  budget_json TEXT NOT NULL,
  total_steps INTEGER NOT NULL,
  lease_token TEXT,
  lease_until INTEGER,
  failure_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE TABLE plan_steps (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  step_order INTEGER NOT NULL,
  tool_id TEXT NOT NULL,
  input_json TEXT NOT NULL,
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'FAILED', 'COMPLETED')),
  result_json TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  FOREIGN KEY (plan_id) REFERENCES plans(id) ON DELETE CASCADE,
  UNIQUE (plan_id, step_order),
  UNIQUE (plan_id, step_key)
);

CREATE TABLE plan_events (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  FOREIGN KEY (plan_id) REFERENCES plans(id) ON DELETE CASCADE
);

CREATE INDEX idx_plans_status_created
  ON plans(status, created_at);
CREATE INDEX idx_plan_steps_plan_order
  ON plan_steps(plan_id, step_order);
CREATE INDEX idx_plan_events_plan_created
  ON plan_events(plan_id, created_at);
