-- Flux D1 (SQLite) Migration v0.11.0
-- Adds user roles (USER / SUPERADMIN) and reusable multi-use invite codes.

ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'USER';
ALTER TABLE invites ADD COLUMN reusable INTEGER NOT NULL DEFAULT 0;
ALTER TABLE invites ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0;
