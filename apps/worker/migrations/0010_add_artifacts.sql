-- M18: bounded text/Markdown/JSON artifact storage inside D1 (no new paid storage binding).
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  task_id TEXT,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('text/plain', 'text/markdown', 'application/json')),
  content TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL
);

CREATE TABLE artifact_events (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_artifacts_project_updated
  ON artifacts(project_id, updated_at);
CREATE INDEX idx_artifacts_task_updated
  ON artifacts(task_id, updated_at);
CREATE INDEX idx_artifact_events_artifact_created
  ON artifact_events(artifact_id, created_at);
