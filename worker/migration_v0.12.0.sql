-- Flux D1 (SQLite) Migration v0.12.0
-- Adds persistent anti-brute-force lockout tracking for temporary SUPERADMIN elevation.

CREATE TABLE IF NOT EXISTS admin_lockouts (
  key TEXT PRIMARY KEY,
  fails INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
