-- Flux D1 (SQLite) Migration v0.16.0
-- Hybrid local media cache: tracks when heavy attachment binaries are purged from server after TTL
-- while preserving lightweight metadata for devices that already cached the media locally.

ALTER TABLE attachments ADD COLUMN purged_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_attachments_created_purged
  ON attachments(purged_at, created_at);
