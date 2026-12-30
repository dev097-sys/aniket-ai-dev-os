-- M20: reproducible deterministic task-quality evaluations.
CREATE TABLE evaluation_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  evaluator_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PASS', 'WARN', 'FAIL')),
  score INTEGER NOT NULL CHECK (score >= 0 AND score <= 100),
  checks_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);
CREATE INDEX idx_evaluation_runs_task_created
  ON evaluation_runs(task_id, created_at);
CREATE INDEX idx_evaluation_runs_status_created
  ON evaluation_runs(status, created_at);
