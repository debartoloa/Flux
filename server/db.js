import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Initialize SQLite database using Node's built-in node:sqlite module.
 * Supports automatic schema migration from v0.1/v0.2 to v0.3 (key vault, contacts, invites).
 */
export function initDatabase(dbPath) {
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      avatar_color TEXT NOT NULL,
      avatar_url TEXT,
      status_text TEXT DEFAULT 'Available',
      public_key_jwk TEXT,
      key_fingerprint TEXT,
      encrypted_key_vault TEXT,
      role TEXT NOT NULL DEFAULT 'USER',
      last_seen_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contacts (
      user_a_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_b_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_a_id, user_b_id)
    );

    CREATE TABLE IF NOT EXISTS invites (
      id TEXT PRIMARY KEY,
      code_hash TEXT UNIQUE NOT NULL,
      creator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      label TEXT,
      expires_at INTEGER NOT NULL,
      used_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      used_at INTEGER,
      revoked_at INTEGER,
      reusable INTEGER NOT NULL DEFAULT 0,
      use_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      user_a_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_b_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(user_a_id, user_b_id)
    );

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      uploader_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      purged_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      client_msg_id TEXT,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      ciphertext TEXT,
      iv TEXT,
      crypto_algo TEXT,
      sender_key_fp TEXT,
      recipient_key_fp TEXT,
      attachment_id TEXT REFERENCES attachments(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'sent',
      created_at INTEGER NOT NULL,
      delivered_at INTEGER,
      read_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT UNIQUE NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_pushed_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS admin_lockouts (
      key TEXT PRIMARY KEY,
      fails INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conv_created
      ON messages(conversation_id, created_at);

    CREATE INDEX IF NOT EXISTS idx_messages_recipient_status
      ON messages(recipient_id, status);

    CREATE INDEX IF NOT EXISTS idx_conversations_updated
      ON conversations(updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_sessions_user
      ON sessions(user_id);

    CREATE INDEX IF NOT EXISTS idx_contacts_user_a
      ON contacts(user_a_id);

    CREATE INDEX IF NOT EXISTS idx_contacts_user_b
      ON contacts(user_b_id);

    CREATE INDEX IF NOT EXISTS idx_invites_creator
      ON invites(creator_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_push_subs_user
      ON push_subscriptions(user_id);
  `);

  // Non-destructive upgrade for existing local SQLite databases
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('encrypted_key_vault')) {
    db.exec('ALTER TABLE users ADD COLUMN encrypted_key_vault TEXT;');
  }
  if (!cols.includes('avatar_url')) {
    db.exec('ALTER TABLE users ADD COLUMN avatar_url TEXT;');
  }
  if (!cols.includes('role')) {
    db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'USER';");
  }
  const invCols = db.prepare('PRAGMA table_info(invites)').all().map((c) => c.name);
  if (!invCols.includes('reusable')) {
    db.exec('ALTER TABLE invites ADD COLUMN reusable INTEGER NOT NULL DEFAULT 0;');
  }
  if (!invCols.includes('use_count')) {
    db.exec('ALTER TABLE invites ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0;');
  }
  const attCols = db.prepare('PRAGMA table_info(attachments)').all().map((c) => c.name);
  if (!attCols.includes('purged_at')) {
    db.exec('ALTER TABLE attachments ADD COLUMN purged_at INTEGER;');
  }
  db.exec(`
    INSERT OR IGNORE INTO contacts (user_a_id, user_b_id, created_at)
    SELECT user_a_id, user_b_id, created_at FROM conversations;
  `);

  return db;
}

export function formatPublicUser(row, onlineSet = new Set(), { includePrivateVault = false } = {}) {
  if (!row) return null;
  let publicKeyJwk = null;
  if (row.public_key_jwk) {
    try {
      publicKeyJwk = JSON.parse(row.public_key_jwk);
    } catch {
      publicKeyJwk = null;
    }
  }
  let encryptedKeyVault = null;
  if (includePrivateVault && row.encrypted_key_vault) {
    try {
      encryptedKeyVault = JSON.parse(row.encrypted_key_vault);
    } catch {
      encryptedKeyVault = null;
    }
  }
  const base = {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatarColor: row.avatar_color,
    avatarUrl: row.avatar_url || null,
    statusText: row.status_text || 'Available',
    publicKeyJwk,
    keyFingerprint: row.key_fingerprint || null,
    online: onlineSet.has(row.id),
    lastSeenAt: row.last_seen_at || null,
    createdAt: row.created_at
  };
  if (includePrivateVault) {
    base.role = row.role || 'USER';
    base.hasKeyVault = Boolean(row.encrypted_key_vault);
    base.encryptedKeyVault = encryptedKeyVault;
  }
  return base;
}

export function getRelatedPeerIds(db, userId) {
  const rows = db.prepare(`
    SELECT CASE WHEN user_a_id = ? THEN user_b_id ELSE user_a_id END AS peer_id
    FROM contacts
    WHERE user_a_id = ? OR user_b_id = ?
    UNION
    SELECT CASE WHEN user_a_id = ? THEN user_b_id ELSE user_a_id END AS peer_id
    FROM conversations
    WHERE user_a_id = ? OR user_b_id = ?
  `).all(userId, userId, userId, userId, userId, userId);
  return new Set(rows.map((r) => r.peer_id));
}

export function areContacts(db, userIdA, userIdB) {
  const [a, b] = [userIdA, userIdB].sort();
  const row = db.prepare(
    'SELECT 1 AS ok FROM contacts WHERE user_a_id = ? AND user_b_id = ?'
  ).get(a, b);
  return Boolean(row);
}

export function formatAttachment(row) {
  if (!row || !row.attachment_id) return null;
  return {
    id: row.attachment_id,
    conversationId: row.conversation_id,
    originalName: row.att_original_name,
    mimeType: row.att_mime_type,
    sizeBytes: row.att_size_bytes,
    purgedAt: row.att_purged_at || null,
    createdAt: row.att_created_at,
    url: `/api/attachments/${row.attachment_id}`
  };
}

export function formatMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    clientMsgId: row.client_msg_id || null,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    kind: row.kind,
    ciphertext: row.ciphertext || null,
    iv: row.iv || null,
    cryptoAlgo: row.crypto_algo || null,
    senderKeyFp: row.sender_key_fp || null,
    recipientKeyFp: row.recipient_key_fp || null,
    attachment: formatAttachment(row),
    status: row.status,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at || null,
    readAt: row.read_at || null
  };
}

export const MESSAGE_SELECT_SQL = `
  SELECT
    m.id, m.client_msg_id, m.conversation_id, m.sender_id, m.recipient_id,
    m.kind, m.ciphertext, m.iv, m.crypto_algo, m.sender_key_fp, m.recipient_key_fp,
    m.attachment_id, m.status, m.created_at, m.delivered_at, m.read_at,
    a.original_name AS att_original_name,
    a.mime_type AS att_mime_type,
    a.size_bytes AS att_size_bytes,
    a.purged_at AS att_purged_at,
    a.created_at AS att_created_at
  FROM messages m
  LEFT JOIN attachments a ON a.id = m.attachment_id
`;
