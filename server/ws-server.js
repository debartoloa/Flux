import crypto from 'node:crypto';
import { getUserByToken } from './auth.js';
import { formatMessage, getRelatedPeerIds, MESSAGE_SELECT_SQL } from './db.js';
import { isConversationMember } from './uploads.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const HEARTBEAT_TIMEOUT_MS = 45000;
const AUTH_TIMEOUT_MS = 10000;
const SWEEP_INTERVAL_MS = 15000;

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendJson(socket, obj) {
  if (socket.destroyed || !socket.writable) return;
  try {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    socket.write(encodeFrame(0x1, payload));
  } catch {
    // Socket may have closed concurrently
  }
}

function closeSocket(socket, code = 1000, reason = '') {
  if (socket.destroyed) return;
  try {
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    socket.write(encodeFrame(0x8, payload));
  } catch {
    // Ignore write error on close
  }
  socket.end();
}

/**
 * Zero-dependency RFC 6455 WebSocket Realtime Hub.
 * Presence snapshots and updates are strictly scoped to connected contacts only.
 */
export function createRealtimeHub(db, pushService = null) {
  /** @type {Map<string, Set<object>>} */
  const clientsByUser = new Map();
  const allClients = new Set();

  function isUserOnline(userId) {
    const set = clientsByUser.get(userId);
    return Boolean(set && set.size > 0);
  }

  function isActivelyViewingConversation(userId, conversationId) {
    const set = clientsByUser.get(userId);
    if (!set) return false;
    const now = Date.now();
    for (const c of set) {
      if (c.visible === true && c.activeConvId === conversationId && now - c.lastActivity < 35000) {
        return true;
      }
    }
    return false;
  }

  function getOnlineUserIdsForPeers(peerIds) {
    const out = [];
    for (const id of peerIds) {
      if (isUserOnline(id)) out.push(id);
    }
    return out;
  }

  function emitToUser(userId, payload) {
    const set = clientsByUser.get(userId);
    if (!set) return false;
    for (const client of set) {
      sendJson(client.socket, payload);
    }
    return set.size > 0;
  }

  function broadcastPresenceToContacts(userId, online, lastSeenAt = null) {
    const related = getRelatedPeerIds(db, userId);
    if (related.size === 0) return;
    const msg = {
      type: 'presence:update',
      userId,
      online,
      lastSeenAt: lastSeenAt || Date.now()
    };
    for (const peerId of related) {
      emitToUser(peerId, msg);
    }
  }

  function notifyContactAdded(creatorId, redeemerId, conversationId) {
    const now = Date.now();
    emitToUser(creatorId, {
      type: 'contact:added',
      conversationId,
      peerUserId: redeemerId
    });
    if (isUserOnline(redeemerId)) {
      emitToUser(creatorId, {
        type: 'presence:update',
        userId: redeemerId,
        online: true,
        lastSeenAt: now
      });
    }
    if (isUserOnline(creatorId)) {
      emitToUser(redeemerId, {
        type: 'presence:update',
        userId: creatorId,
        online: true,
        lastSeenAt: now
      });
    }
  }

  function notifyProfileUpdated(userId, publicUser) {
    const related = getRelatedPeerIds(db, userId);
    if (related.size === 0) return;
    const msg = { type: 'profile:updated', user: publicUser };
    for (const peerId of related) {
      emitToUser(peerId, msg);
    }
  }

  function notifyConversationEvent(type, conversationId, userIds = [], extra = {}) {
    const payload = { type, conversationId, ...extra };
    for (const uid of userIds) {
      emitToUser(uid, payload);
    }
  }

  function markPendingDeliveredForUser(userId) {
    const now = Date.now();
    const pending = db.prepare(`
      SELECT id, conversation_id, sender_id
      FROM messages
      WHERE recipient_id = ? AND status = 'sent'
    `).all(userId);

    if (pending.length === 0) return;

    const updateStmt = db.prepare(
      'UPDATE messages SET status = ?, delivered_at = ? WHERE id = ?'
    );
    for (const row of pending) {
      updateStmt.run('delivered', now, row.id);
      emitToUser(row.sender_id, {
        type: 'message:status',
        conversationId: row.conversation_id,
        messageId: row.id,
        status: 'delivered',
        deliveredAt: now
      });
    }
  }

  function detachClient(client) {
    if (!allClients.has(client)) return;
    allClients.delete(client);
    clearTimeout(client.authTimer);

    if (client.userId) {
      const set = clientsByUser.get(client.userId);
      if (set) {
        set.delete(client);
        if (set.size === 0) {
          clientsByUser.delete(client.userId);
          const now = Date.now();
          db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(now, client.userId);
          broadcastPresenceToContacts(client.userId, false, now);
        }
      }
    }
  }

  function handleMessageSend(client, data) {
    const conversationId = String(data.conversationId || '').trim();
    const clientMsgId = data.clientMsgId ? String(data.clientMsgId).slice(0, 80) : null;
    const conv = isConversationMember(db, conversationId, client.userId);
    if (!conv) {
      sendJson(client.socket, {
        type: 'error',
        code: 'FORBIDDEN',
        message: 'Not a member of this conversation.',
        clientMsgId
      });
      return;
    }

    const recipientId = conv.user_a_id === client.userId ? conv.user_b_id : conv.user_a_id;
    const ciphertext = typeof data.ciphertext === 'string' && data.ciphertext.length > 0 ? data.ciphertext : null;
    const iv = typeof data.iv === 'string' && data.iv.length > 0 ? data.iv : null;
    const cryptoAlgo = ciphertext ? String(data.cryptoAlgo || 'ECDH-P256-AES-GCM-256') : null;
    const senderKeyFp = data.senderKeyFp ? String(data.senderKeyFp).slice(0, 128) : null;
    const recipientKeyFp = data.recipientKeyFp ? String(data.recipientKeyFp).slice(0, 128) : null;
    const attachmentId = data.attachmentId ? String(data.attachmentId).trim() : null;

    let validatedAttachmentId = null;
    if (attachmentId) {
      const att = db.prepare(
        'SELECT id, conversation_id, uploader_id FROM attachments WHERE id = ?'
      ).get(attachmentId);
      if (!att || att.conversation_id !== conversationId || att.uploader_id !== client.userId) {
        sendJson(client.socket, {
          type: 'error',
          code: 'INVALID_ATTACHMENT',
          message: 'Attachment does not belong to this conversation or sender.',
          clientMsgId
        });
        return;
      }
      validatedAttachmentId = att.id;
    }

    let kind = 'text';
    if (ciphertext && validatedAttachmentId) kind = 'mixed';
    else if (validatedAttachmentId) kind = 'file';

    if (!ciphertext && !validatedAttachmentId) {
      sendJson(client.socket, {
        type: 'error',
        code: 'EMPTY_MESSAGE',
        message: 'Message must contain encrypted text or an attachment.',
        clientMsgId
      });
      return;
    }

    const msgId = crypto.randomUUID();
    const now = Date.now();
    const recipientOnline = isUserOnline(recipientId);
    const initialStatus = recipientOnline ? 'delivered' : 'sent';
    const deliveredAt = recipientOnline ? now : null;

    db.prepare(`
      INSERT INTO messages (
        id, client_msg_id, conversation_id, sender_id, recipient_id,
        kind, ciphertext, iv, crypto_algo, sender_key_fp, recipient_key_fp,
        attachment_id, status, created_at, delivered_at, read_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      msgId, clientMsgId, conversationId, client.userId, recipientId,
      kind, ciphertext, iv, cryptoAlgo, senderKeyFp, recipientKeyFp,
      validatedAttachmentId, 'sent', now, null
    );

    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId);

    const row = db.prepare(`${MESSAGE_SELECT_SQL} WHERE m.id = ?`).get(msgId);
    const sentMsg = formatMessage(row);

    // First ACK: 1 tick (sent to server)
    sendJson(client.socket, {
      type: 'message:ack',
      clientMsgId,
      message: sentMsg
    });

    if (recipientOnline) {
      emitToUser(recipientId, {
        type: 'message:new',
        message: sentMsg
      });
      db.prepare('UPDATE messages SET status = ?, delivered_at = ? WHERE id = ?')
        .run(initialStatus, deliveredAt, msgId);

      emitToUser(client.userId, {
        type: 'message:status',
        conversationId,
        messageId: msgId,
        status: 'delivered',
        deliveredAt
      });
    }

    if (pushService && !isActivelyViewingConversation(recipientId, conversationId)) {
      pushService.sendStealthPushToUser(recipientId).catch(() => {});
    }

    const senderSockets = clientsByUser.get(client.userId);
    if (senderSockets) {
      for (const other of senderSockets) {
        if (other !== client) {
          sendJson(other.socket, {
            type: 'message:new',
            message: { ...sentMsg, status: initialStatus, deliveredAt }
          });
        }
      }
    }
  }

  function handleMessageRead(client, data) {
    const conversationId = String(data.conversationId || '').trim();
    const conv = isConversationMember(db, conversationId, client.userId);
    if (!conv) return;

    const now = Date.now();
    const unread = db.prepare(`
      SELECT id, sender_id, delivered_at
      FROM messages
      WHERE conversation_id = ? AND recipient_id = ? AND status != 'read'
    `).all(conversationId, client.userId);

    if (unread.length === 0) return;

    const updateStmt = db.prepare(
      'UPDATE messages SET status = ?, delivered_at = COALESCE(delivered_at, ?), read_at = ? WHERE id = ?'
    );
    const bySender = new Map();
    for (const row of unread) {
      updateStmt.run('read', now, now, row.id);
      if (!bySender.has(row.sender_id)) bySender.set(row.sender_id, []);
      bySender.get(row.sender_id).push(row.id);
    }

    for (const [senderId, messageIds] of bySender.entries()) {
      for (const messageId of messageIds) {
        emitToUser(senderId, {
          type: 'message:status',
          conversationId,
          messageId,
          status: 'read',
          deliveredAt: now,
          readAt: now
        });
      }
    }
  }

  function handleTyping(client, data, isTyping) {
    const conversationId = String(data.conversationId || '').trim();
    const conv = isConversationMember(db, conversationId, client.userId);
    if (!conv) return;
    const recipientId = conv.user_a_id === client.userId ? conv.user_b_id : conv.user_a_id;
    emitToUser(recipientId, {
      type: 'typing:update',
      conversationId,
      userId: client.userId,
      isTyping
    });
  }

  function handleTextMessage(client, text) {
    client.lastActivity = Date.now();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      sendJson(client.socket, { type: 'error', code: 'BAD_JSON', message: 'Invalid JSON frame.' });
      return;
    }

    if (!data || typeof data.type !== 'string') return;

    if (!client.userId) {
      if (data.type !== 'auth') {
        closeSocket(client.socket, 4001, 'Auth required');
        return;
      }
      const user = getUserByToken(db, data.token);
      if (!user) {
        sendJson(client.socket, { type: 'auth:error', message: 'Invalid or expired session token.' });
        closeSocket(client.socket, 4001, 'Unauthorized');
        return;
      }

      clearTimeout(client.authTimer);
      client.userId = user.id;
      const wasOnline = isUserOnline(user.id);
      if (!clientsByUser.has(user.id)) {
        clientsByUser.set(user.id, new Set());
      }
      clientsByUser.get(user.id).add(client);

      sendJson(client.socket, {
        type: 'auth:ok',
        userId: user.id,
        serverTime: Date.now()
      });

      // Strictly scoped presence snapshot: only authorized contacts/conversations
      const relatedPeers = getRelatedPeerIds(db, user.id);
      sendJson(client.socket, {
        type: 'presence:snapshot',
        onlineUserIds: getOnlineUserIdsForPeers(relatedPeers)
      });

      if (!wasOnline) {
        broadcastPresenceToContacts(user.id, true, Date.now());
      }
      markPendingDeliveredForUser(user.id);
      return;
    }

    switch (data.type) {
      case 'ping':
        sendJson(client.socket, { type: 'pong', ts: Date.now() });
        break;
      case 'client:state':
        client.visible = Boolean(data.visible);
        client.activeConvId = data.activeConvId ? String(data.activeConvId) : null;
        break;
      case 'message:send':
        handleMessageSend(client, data);
        break;
      case 'message:read':
        handleMessageRead(client, data);
        break;
      case 'typing:start':
        handleTyping(client, data, true);
        break;
      case 'typing:stop':
        handleTyping(client, data, false);
        break;
      default:
        break;
    }
  }

  function handleUpgrade(req, socket, head) {
    const key = req.headers['sec-websocket-key'];
    if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');

    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n'
    ];
    socket.write(responseHeaders.join('\r\n'));

    const client = {
      socket,
      userId: null,
      lastActivity: Date.now(),
      buffer: head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0),
      fragChunks: [],
      fragOpcode: 0,
      authTimer: setTimeout(() => {
        if (!client.userId) closeSocket(socket, 4001, 'Auth timeout');
      }, AUTH_TIMEOUT_MS)
    };
    allClients.add(client);

    function parseFrames() {
      while (client.buffer.length >= 2) {
        const b0 = client.buffer[0];
        const b1 = client.buffer[1];
        const fin = Boolean(b0 & 0x80);
        const opcode = b0 & 0x0f;
        const masked = Boolean(b1 & 0x80);
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (client.buffer.length < 4) return;
          payloadLen = client.buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (client.buffer.length < 10) return;
          const bigLen = client.buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(4 * 1024 * 1024)) {
            closeSocket(socket, 1009, 'Frame too large');
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        const maskLen = masked ? 4 : 0;
        if (client.buffer.length < offset + maskLen + payloadLen) return;

        let mask = null;
        if (masked) {
          mask = client.buffer.subarray(offset, offset + 4);
          offset += 4;
        }

        const payload = Buffer.from(client.buffer.subarray(offset, offset + payloadLen));
        client.buffer = client.buffer.subarray(offset + payloadLen);

        if (masked && mask) {
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= mask[i % 4];
          }
        }

        if (opcode === 0x8) {
          closeSocket(socket, 1000, 'Bye');
          detachClient(client);
          return;
        }
        if (opcode === 0x9) {
          client.lastActivity = Date.now();
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeFrame(0xa, payload));
          }
          continue;
        }
        if (opcode === 0xa) {
          client.lastActivity = Date.now();
          continue;
        }

        if (opcode === 0x0) {
          client.fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(client.fragChunks);
            const fullOpcode = client.fragOpcode;
            client.fragChunks = [];
            client.fragOpcode = 0;
            if (fullOpcode === 0x1) {
              handleTextMessage(client, full.toString('utf8'));
            }
          }
        } else if (opcode === 0x1) {
          if (fin) {
            handleTextMessage(client, payload.toString('utf8'));
          } else {
            client.fragOpcode = 0x1;
            client.fragChunks = [payload];
          }
        }
      }
    }

    socket.on('data', (chunk) => {
      client.buffer = Buffer.concat([client.buffer, chunk]);
      parseFrames();
    });

    socket.on('close', () => detachClient(client));
    socket.on('end', () => detachClient(client));
    socket.on('error', () => detachClient(client));

    if (client.buffer.length > 0) {
      parseFrames();
    }
  }

  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const client of allClients) {
      if (now - client.lastActivity > HEARTBEAT_TIMEOUT_MS) {
        closeSocket(client.socket, 4000, 'Heartbeat timeout');
        detachClient(client);
      }
    }
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();

  function shutdown() {
    clearInterval(sweepTimer);
    for (const client of allClients) {
      clearTimeout(client.authTimer);
      client.socket.destroy();
    }
    allClients.clear();
    clientsByUser.clear();
  }

  return {
    handleUpgrade,
    isUserOnline,
    getOnlineUserIdsForPeers,
    notifyContactAdded,
    notifyProfileUpdated,
    notifyConversationEvent,
    clientsByUser,
    shutdown
  };
}
