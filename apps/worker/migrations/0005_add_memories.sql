-- M7: persistent owner memory with provenance and certainty metadata.
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  kind TEXT NOT NULL,
  memory_key TEXT,
  content TEXT NOT NULL,
  source_ref TEXT,
  provenance TEXT NOT NULL DEFAULT 'USER',
  confidence REAL,
  status TEXT NOT NULL DEFAULT 'CONFIRMED',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
);

CREATE INDEX idx_memories_project_kind_status_updated
  ON memories(project_id, kind, status, updated_at);

CREATE INDEX idx_memories_status_updated
  ON memories(status, updated_at);

-- Keep a minimal audit trail when an owner explicitly deletes a memory.
-- Deliberately no FK to memories: the audit row must survive the deletion.
CREATE TABLE memory_events (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_memory_events_memory_created
  ON memory_events(memory_id, created_at);
