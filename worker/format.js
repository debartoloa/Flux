export const MESSAGE_SELECT_SQL = `
  SELECT
    m.id, m.client_msg_id, m.conversation_id, m.sender_id, m.recipient_id,
    m.kind, m.ciphertext, m.iv, m.crypto_algo, m.sender_key_fp, m.recipient_key_fp,
    m.attachment_id, m.status, m.created_at, m.delivered_at, m.read_at,
    a.original_name AS att_original_name,
    a.mime_type AS att_mime_type,
    a.size_bytes AS att_size_bytes,
    a.created_at AS att_created_at
  FROM messages m
  LEFT JOIN attachments a ON a.id = m.attachment_id
`;

export function formatPublicUser(row, onlineSet = new Set()) {
  if (!row) return null;
  let publicKeyJwk = null;
  if (row.public_key_jwk) {
    try {
      publicKeyJwk = JSON.parse(row.public_key_jwk);
    } catch {
      publicKeyJwk = null;
    }
  }
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatarColor: row.avatar_color,
    statusText: row.status_text || 'Available',
    publicKeyJwk,
    keyFingerprint: row.key_fingerprint || null,
    online: onlineSet.has(row.id),
    lastSeenAt: row.last_seen_at || null,
    createdAt: row.created_at
  };
}

export function formatAttachment(row) {
  if (!row || !row.attachment_id) return null;
  return {
    id: row.attachment_id,
    conversationId: row.conversation_id,
    originalName: row.att_original_name,
    mimeType: row.att_mime_type,
    sizeBytes: row.att_size_bytes,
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
