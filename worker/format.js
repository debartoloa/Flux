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

const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateInviteCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let raw = '';
  for (let i = 0; i < 12; i++) {
    raw += INVITE_ALPHABET[bytes[i] % INVITE_ALPHABET.length];
  }
  return `FLUX-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

export function normalizeInviteCode(input) {
  const cleaned = String(input || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^FLUX/, '');
  return cleaned;
}

export function isValidVaultObject(vault) {
  return Boolean(
    vault &&
    typeof vault === 'object' &&
    vault.version === 1 &&
    typeof vault.salt === 'string' &&
    typeof vault.iv === 'string' &&
    typeof vault.ciphertext === 'string' &&
    vault.ciphertext.length > 16
  );
}

export function validateAvatarDataUrl(value) {
  if (value === null || value === '') return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: 'Formato foto profilo non valido.' };
  const trimmed = value.trim();
  if (trimmed.length > 140000) {
    return { ok: false, error: 'Foto profilo troppo grande (max 100 KB dopo il ritaglio).' };
  }
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(trimmed)) {
    return { ok: false, error: 'Formato immagine non supportato (usa JPEG, PNG o WebP).' };
  }
  return { ok: true, value: trimmed };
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

export async function isConversationMember(db, conversationId, userId) {
  const row = await db.prepare(
    'SELECT id, user_a_id, user_b_id FROM conversations WHERE id = ?'
  ).bind(conversationId).first();
  if (!row) return null;
  if (row.user_a_id !== userId && row.user_b_id !== userId) return null;
  return row;
}

export async function areContacts(db, userIdA, userIdB) {
  const [a, b] = [userIdA, userIdB].sort();
  const row = await db.prepare(
    'SELECT 1 AS ok FROM contacts WHERE user_a_id = ? AND user_b_id = ?'
  ).bind(a, b).first();
  return Boolean(row);
}

export async function getRelatedPeerIds(db, userId) {
  const res = await db.prepare(`
    SELECT CASE WHEN user_a_id = ? THEN user_b_id ELSE user_a_id END AS peer_id
    FROM contacts
    WHERE user_a_id = ? OR user_b_id = ?
    UNION
    SELECT CASE WHEN user_a_id = ? THEN user_b_id ELSE user_a_id END AS peer_id
    FROM conversations
    WHERE user_a_id = ? OR user_b_id = ?
  `).bind(userId, userId, userId, userId, userId, userId).all();
  return new Set((res.results || []).map((r) => r.peer_id));
}

export function sanitizeFilename(rawName) {
  let decoded = 'file';
  if (rawName && typeof rawName === 'string') {
    try {
      decoded = decodeURIComponent(rawName);
    } catch {
      decoded = rawName;
    }
  }
  const normalized = decoded.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '_')
    .trim()
    .slice(0, 180);
  return cleaned || 'attachment.bin';
}
