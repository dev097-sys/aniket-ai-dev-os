-- M5: dispatch outbox. A task, its first event and a DISPATCH_QUEUE row are
-- saved together; the queue send happens afterwards and marks the row SENT.
CREATE TABLE sync_outbox (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  created_at INTEGER NOT NULL,
  synced_at INTEGER
);

CREATE INDEX idx_sync_outbox_status ON sync_outbox(status, created_at);
