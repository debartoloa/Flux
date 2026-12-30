-- Migration v0.4.3 -> v0.5.0 for existing Flux D1 / SQLite databases
-- Adds profile avatar_url column (optimized 256x256 JPEG/PNG/WebP data URL).

ALTER TABLE users ADD COLUMN avatar_url TEXT;
