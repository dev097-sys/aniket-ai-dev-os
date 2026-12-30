-- M17: durable operation receipts and optimistic versioning for offline memory sync.
ALTER TABLE memories
  ADD COLUMN version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE sync_operations (
  operation_id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_sync_operations_created
  ON sync_operations(created_at);
