-- M17: durable idempotency receipts for offline memory operations.
CREATE TABLE sync_operations (
  operation_id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_sync_operations_created
  ON sync_operations(created_at);
