import { DurableObject } from 'cloudflare:workers';
import { getUserByToken } from './auth.js';
import { formatMessage, getRelatedPeerIds, isConversationMember, MESSAGE_SELECT_SQL } from './format.js';
import { sendStealthPushToUser } from './push.js';

/**
 * Durable Object handling realtime WebSocket connections via the
 * WebSocket Hibernation API.
 * Presence snapshots and updates are strictly scoped to connected contacts only.
 */
export class FluxRealtimeDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
  }

  async fetch(request) {
    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ userId: null, connectedAt: Date.now() });

    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * RPC method: returns only the subset of peerIds that are currently online.
   */
  getOnlinePeers(peerIds = []) {
    const allowed = new Set(peerIds);
    const online = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment();
      if (meta && meta.userId && allowed.has(meta.userId)) {
        online.add(meta.userId);
      }
    }
    return Array.from(online);
  }

  /**
   * RPC method: notify both users when an invite is redeemed so their chat lists
   * and mutual online presence update immediately.
   */
  notifyContactAdded(creatorId, redeemerId, conversationId) {
    const now = Date.now();
    this.emitToUser(creatorId, {
      type: 'contact:added',
      conversationId,
      peerUserId: redeemerId
    });
    if (this.isUserOnline(redeemerId)) {
      this.emitToUser(creatorId, {
        type: 'presence:update',
        userId: redeemerId,
        online: true,
        lastSeenAt: now
      });
    }
    if (this.isUserOnline(creatorId)) {
      this.emitToUser(redeemerId, {
        type: 'presence:update',
        userId: creatorId,
        online: true,
        lastSeenAt: now
      });
    }
  }

  /**
   * RPC method: notify connected contacts when a user updates their profile (name/status/avatar).
   */
  async notifyProfileUpdated(userId, publicUser) {
    const relatedPeers = await getRelatedPeerIds(this.env.DB, userId);
    if (relatedPeers.size === 0) return;
    const msg = {
      type: 'profile:updated',
      user: publicUser
    };
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment();
      if (meta && meta.userId && relatedPeers.has(meta.userId)) {
        this.sendJson(ws, msg);
      }
    }
  }

  /**
   * RPC method: notify both participants when a conversation is cleared or deleted.
   */
  async notifyConversationEvent(type, conversationId, userIds = [], extra = {}) {
    const payload = { type, conversationId, ...extra };
    for (const uid of userIds) {
      this.emitToUser(uid, payload);
    }
  }

  isUserOnline(userId) {
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment();
      if (meta && meta.userId === userId) return true;
    }
    return false;
  }

  /**
   * Returns true only when the user currently has a visible, recently active
   * WebSocket viewing this exact conversation. Otherwise background push must fire.
   */
  isActivelyViewingConversation(userId, conversationId) {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment();
      if (
        meta &&
        meta.userId === userId &&
        meta.visible === true &&
        meta.activeConvId === conversationId &&
        now - (meta.lastSeen || meta.connectedAt || 0) < 35000
      ) {
        return true;
      }
    }
    return false;
  }

  sendJson(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Socket closed concurrently
    }
  }

  emitToUser(userId, payload, excludeWs = null) {
    let delivered = false;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      const meta = ws.deserializeAttachment();
      if (meta && meta.userId === userId) {
        this.sendJson(ws, payload);
        delivered = true;
      }
    }
    return delivered;
  }

  async broadcastPresenceToContacts(userId, online, lastSeenAt = null) {
    const relatedPeers = await getRelatedPeerIds(this.env.DB, userId);
    if (relatedPeers.size === 0) return;
    const msg = {
      type: 'presence:update',
      userId,
      online,
      lastSeenAt: lastSeenAt || Date.now()
    };
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment();
      if (meta && meta.userId && relatedPeers.has(meta.userId)) {
        this.sendJson(ws, msg);
      }
    }
  }

  async markPendingDeliveredForUser(userId) {
    const db = this.env.DB;
    const now = Date.now();
    const { results } = await db.prepare(`
      SELECT id, conversation_id, sender_id
      FROM messages
      WHERE recipient_id = ? AND status = 'sent'
    `).bind(userId).all();

    if (!results || results.length === 0) return;

    const stmt = db.prepare('UPDATE messages SET status = ?, delivered_at = ? WHERE id = ?');
    for (const row of results) {
      await stmt.bind('delivered', now, row.id).run();
      this.emitToUser(row.sender_id, {
        type: 'message:status',
        conversationId: row.conversation_id,
        messageId: row.id,
        status: 'delivered',
        deliveredAt: now
      });
    }
  }

  async handleMessageSend(ws, userId, data) {
    const db = this.env.DB;
    const conversationId = String(data.conversationId || '').trim();
    const clientMsgId = data.clientMsgId ? String(data.clientMsgId).slice(0, 80) : null;
    const conv = await isConversationMember(db, conversationId, userId);

    if (!conv) {
      this.sendJson(ws, {
        type: 'error',
        code: 'FORBIDDEN',
        message: 'Not a member of this conversation.',
        clientMsgId
      });
      return;
    }

    const recipientId = conv.user_a_id === userId ? conv.user_b_id : conv.user_a_id;
    const ciphertext = typeof data.ciphertext === 'string' && data.ciphertext.length > 0 ? data.ciphertext : null;
    const iv = typeof data.iv === 'string' && data.iv.length > 0 ? data.iv : null;
    const cryptoAlgo = ciphertext ? String(data.cryptoAlgo || 'ECDH-P256-AES-GCM-256') : null;
    const senderKeyFp = data.senderKeyFp ? String(data.senderKeyFp).slice(0, 128) : null;
    const recipientKeyFp = data.recipientKeyFp ? String(data.recipientKeyFp).slice(0, 128) : null;
    const attachmentId = data.attachmentId ? String(data.attachmentId).trim() : null;

    let validatedAttachmentId = null;
    if (attachmentId) {
      const att = await db.prepare(
        'SELECT id, conversation_id, uploader_id FROM attachments WHERE id = ?'
      ).bind(attachmentId).first();
      if (!att || att.conversation_id !== conversationId || att.uploader_id !== userId) {
        this.sendJson(ws, {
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
      this.sendJson(ws, {
        type: 'error',
        code: 'EMPTY_MESSAGE',
        message: 'Message must contain encrypted text or an attachment.',
        clientMsgId
      });
      return;
    }

    const msgId = crypto.randomUUID();
    const now = Date.now();
    const recipientOnline = this.isUserOnline(recipientId);

    await db.prepare(`
      INSERT INTO messages (
        id, client_msg_id, conversation_id, sender_id, recipient_id,
        kind, ciphertext, iv, crypto_algo, sender_key_fp, recipient_key_fp,
        attachment_id, status, created_at, delivered_at, read_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?, NULL, NULL)
    `).bind(
      msgId, clientMsgId, conversationId, userId, recipientId,
      kind, ciphertext, iv, cryptoAlgo, senderKeyFp, recipientKeyFp,
      validatedAttachmentId, now
    ).run();

    await db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').bind(now, conversationId).run();

    const row = await db.prepare(`${MESSAGE_SELECT_SQL} WHERE m.id = ?`).bind(msgId).first();
    const sentMsg = formatMessage(row);

    // 1 tick: persisted on server
    this.sendJson(ws, {
      type: 'message:ack',
      clientMsgId,
      message: sentMsg
    });

    if (recipientOnline) {
      this.emitToUser(recipientId, {
        type: 'message:new',
        message: sentMsg
      });
      await db.prepare('UPDATE messages SET status = ?, delivered_at = ? WHERE id = ?')
        .bind('delivered', now, msgId).run();

      this.emitToUser(userId, {
        type: 'message:status',
        conversationId,
        messageId: msgId,
        status: 'delivered',
        deliveredAt: now
      });
    }

    // Dispatch stealth Web Push whenever recipient is NOT actively viewing this exact chat
    // (covers closed app, locked screen, background tab, Pomodoro cover, other chat, or zombie socket).
    if (!this.isActivelyViewingConversation(recipientId, conversationId)) {
      this.ctx.waitUntil(sendStealthPushToUser(this.env, recipientId));
    }

    // Mirror to sender's other open tabs
    this.emitToUser(userId, {
      type: 'message:new',
      message: { ...sentMsg, status: recipientOnline ? 'delivered' : 'sent', deliveredAt: recipientOnline ? now : null }
    }, ws);
  }

  async handleMessageRead(userId, data) {
    const db = this.env.DB;
    const conversationId = String(data.conversationId || '').trim();
    const conv = await isConversationMember(db, conversationId, userId);
    if (!conv) return;

    const now = Date.now();
    const { results } = await db.prepare(`
      SELECT id, sender_id
      FROM messages
      WHERE conversation_id = ? AND recipient_id = ? AND status != 'read'
    `).bind(conversationId, userId).all();

    if (!results || results.length === 0) return;

    const stmt = db.prepare(
      'UPDATE messages SET status = ?, delivered_at = COALESCE(delivered_at, ?), read_at = ? WHERE id = ?'
    );
    for (const row of results) {
      await stmt.bind('read', now, now, row.id).run();
      this.emitToUser(row.sender_id, {
        type: 'message:status',
        conversationId,
        messageId: row.id,
        status: 'read',
        deliveredAt: now,
        readAt: now
      });
    }
  }

  async handleTyping(userId, data, isTyping) {
    const conversationId = String(data.conversationId || '').trim();
    const conv = await isConversationMember(this.env.DB, conversationId, userId);
    if (!conv) return;
    const recipientId = conv.user_a_id === userId ? conv.user_b_id : conv.user_a_id;
    this.emitToUser(recipientId, {
      type: 'typing:update',
      conversationId,
      userId,
      isTyping
    });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') return;
    let data;
    try {
      data = JSON.parse(message);
    } catch {
      this.sendJson(ws, { type: 'error', code: 'BAD_JSON', message: 'Invalid JSON frame.' });
      return;
    }

    if (!data || typeof data.type !== 'string') return;
    const meta = ws.deserializeAttachment() || { userId: null };

    if (!meta.userId) {
      if (data.type !== 'auth') {
        ws.close(4001, 'Auth required');
        return;
      }
      const user = await getUserByToken(this.env.DB, data.token);
      if (!user) {
        this.sendJson(ws, { type: 'auth:error', message: 'Invalid or expired session token.' });
        ws.close(4001, 'Unauthorized');
        return;
      }

      const wasOnline = this.isUserOnline(user.id);
      ws.serializeAttachment({
        userId: user.id,
        connectedAt: Date.now(),
        lastSeen: Date.now(),
        visible: false,
        activeConvId: null
      });

      this.sendJson(ws, {
        type: 'auth:ok',
        userId: user.id,
        serverTime: Date.now()
      });

      // Only expose online status of users with a valid contact/conversation relationship
      const relatedPeers = await getRelatedPeerIds(this.env.DB, user.id);
      const scopedOnline = this.getOnlinePeers(Array.from(relatedPeers));
      this.sendJson(ws, {
        type: 'presence:snapshot',
        onlineUserIds: scopedOnline
      });

      if (!wasOnline) {
        await this.broadcastPresenceToContacts(user.id, true, Date.now());
      }
      await this.markPendingDeliveredForUser(user.id);
      return;
    }

    switch (data.type) {
      case 'ping':
        ws.serializeAttachment({ ...meta, lastSeen: Date.now() });
        this.sendJson(ws, { type: 'pong', ts: Date.now() });
        break;
      case 'client:state':
        ws.serializeAttachment({
          ...meta,
          lastSeen: Date.now(),
          visible: Boolean(data.visible),
          activeConvId: data.activeConvId ? String(data.activeConvId) : null
        });
        break;
      case 'message:send':
        await this.handleMessageSend(ws, meta.userId, data);
        break;
      case 'message:read':
        await this.handleMessageRead(meta.userId, data);
        break;
      case 'typing:start':
        await this.handleTyping(meta.userId, data, true);
        break;
      case 'typing:stop':
        await this.handleTyping(meta.userId, data, false);
        break;
      default:
        break;
    }
  }

  async handleDisconnect(ws) {
    const meta = ws.deserializeAttachment();
    if (!meta || !meta.userId) return;
    const userId = meta.userId;
    ws.serializeAttachment({ userId: null, closedAt: Date.now() });

    if (!this.isUserOnline(userId)) {
      const now = Date.now();
      await this.env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(now, userId).run();
      await this.broadcastPresenceToContacts(userId, false, now);
    }
  }

  async webSocketClose(ws) {
    await this.handleDisconnect(ws);
  }

  async webSocketError(ws) {
    await this.handleDisconnect(ws);
  }
}
