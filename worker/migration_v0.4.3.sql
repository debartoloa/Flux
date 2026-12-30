-- Migration v0.4.2 -> v0.4.3 for existing Flux D1 databases
-- Adds chunked attachment storage in D1 so unencrypted file uploads work
-- out of the box even when Cloudflare R2 is not enabled on the account.

CREATE TABLE IF NOT EXISTS attachment_chunks (
  attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  data_b64 TEXT NOT NULL,
  PRIMARY KEY (attachment_id, chunk_index)
);
