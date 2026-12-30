-- Migration v0.2.0 -> v0.3.0 for existing Flux D1 / SQLite databases
-- 1. Add multi-device encrypted key vault column to users
ALTER TABLE users ADD COLUMN encrypted_key_vault TEXT;

-- 2. Create explicit contact graph table (no public user discovery)
CREATE TABLE IF NOT EXISTS contacts (
  user_a_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_a_id, user_b_id)
);

-- 3. Create hashed single-use invite codes table
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  code_hash TEXT UNIQUE NOT NULL,
  creator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT,
  expires_at INTEGER NOT NULL,
  used_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  used_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_contacts_user_a ON contacts(user_a_id);
CREATE INDEX IF NOT EXISTS idx_contacts_user_b ON contacts(user_b_id);
CREATE INDEX IF NOT EXISTS idx_invites_creator ON invites(creator_id, created_at DESC);

-- 4. Backfill existing 1:1 conversations into valid contacts so existing chats keep working seamlessly
INSERT OR IGNORE INTO contacts (user_a_id, user_b_id, created_at)
SELECT user_a_id, user_b_id, created_at FROM conversations;
