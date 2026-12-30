import {
  createSession,
  deleteSession,
  extractBearerToken,
  getUserByToken,
  hashPassword,
  pickAvatarColor,
  sha256Hex,
  verifyPassword
} from './auth.js';
import {
  areContacts,
  formatMessage,
  formatPublicUser,
  generateInviteCode,
  getRelatedPeerIds,
  isConversationMember,
  isValidVaultObject,
  MESSAGE_SELECT_SQL,
  normalizeInviteCode,
  sanitizeFilename
} from './format.js';
import { isVapidConfigured, sendStealthPushToUser } from './push.js';

export { FluxRealtimeDO } from './realtime-do.js';

const APP_VERSION = '0.4.0';
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_ACTIVE_INVITES = 10;
const INLINE_PREVIEW_MIMES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain'
]);

function jsonResponse(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY'
    }
  });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function getScopedOnlineSet(env, peerIds) {
  if (!peerIds || peerIds.length === 0) return new Set();
  try {
    const stub = env.REALTIME.getByName('flux-global-hub');
    const onlineIds = await stub.getOnlinePeers(peerIds);
    return new Set(onlineIds || []);
  } catch {
    return new Set();
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method;

    try {
      // Realtime WebSocket upgrade -> Durable Object
      if (pathname === '/ws') {
        const stub = env.REALTIME.getByName('flux-global-hub');
        return stub.fetch(request);
      }

      // Override manifest.json paths for root-domain Worker deployment
      if (method === 'GET' && pathname === '/manifest.json') {
        const assetRes = await env.ASSETS.fetch(request);
        if (assetRes.ok) {
          const manifest = await assetRes.json();
          manifest.id = '/';
          manifest.start_url = '/';
          manifest.scope = '/';
          return new Response(JSON.stringify(manifest, null, 2), {
            status: 200,
            headers: {
              'Content-Type': 'application/manifest+json; charset=utf-8',
              'Cache-Control': 'no-cache'
            }
          });
        }
        return assetRes;
      }

      // API Health
      if (method === 'GET' && pathname === '/api/health') {
        return jsonResponse(200, {
          ok: true,
          version: APP_VERSION,
          runtime: 'cloudflare-workers',
          r2Enabled: Boolean(env.ATTACHMENTS),
          pushEnabled: isVapidConfigured(env)
        });
      }

      // Auth: Register
      if (method === 'POST' && pathname === '/api/auth/register') {
        const body = await readJson(request);
        if (!body) return jsonResponse(400, { error: 'Invalid JSON payload.' });

        const username = String(body.username || '').trim().toLowerCase();
        const displayName = String(body.displayName || username).trim().slice(0, 48);
        const password = String(body.password || '');
        const publicKeyJwk = body.publicKeyJwk ? JSON.stringify(body.publicKeyJwk) : null;
        const keyFingerprint = body.keyFingerprint ? String(body.keyFingerprint).slice(0, 128) : null;
        const encryptedKeyVault = isValidVaultObject(body.encryptedKeyVault)
          ? JSON.stringify(body.encryptedKeyVault)
          : null;

        if (!/^[a-z0-9_.-]{3,32}$/.test(username)) {
          return jsonResponse(400, { error: 'Username must be 3-32 characters (letters, numbers, _, ., -).' });
        }
        if (password.length < 6) {
          return jsonResponse(400, { error: 'Password must be at least 6 characters long.' });
        }

        const existing = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
        if (existing) {
          return jsonResponse(409, { error: 'This username is already taken.' });
        }

        const id = crypto.randomUUID();
        const now = Date.now();
        const { hash, salt } = await hashPassword(password);
        const avatarColor = await pickAvatarColor(username);

        await env.DB.prepare(`
          INSERT INTO users (
            id, username, display_name, password_hash, password_salt,
            avatar_color, status_text, public_key_jwk, key_fingerprint,
            encrypted_key_vault, last_seen_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'Available', ?, ?, ?, ?, ?)
        `).bind(
          id, username, displayName || username, hash, salt,
          avatarColor, publicKeyJwk, keyFingerprint, encryptedKeyVault, now, now
        ).run();

        const session = await createSession(env.DB, id);
        const userRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
        return jsonResponse(201, {
          token: session.token,
          expiresAt: session.expiresAt,
          user: formatPublicUser(userRow, new Set([id]), { includePrivateVault: true })
        });
      }

      // Auth: Login (never overwrites existing public key!)
      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJson(request);
        if (!body) return jsonResponse(400, { error: 'Invalid JSON payload.' });

        const username = String(body.username || '').trim().toLowerCase();
        const password = String(body.password || '');

        const userRow = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
        if (!userRow || !(await verifyPassword(password, userRow.password_salt, userRow.password_hash))) {
          return jsonResponse(401, { error: 'Invalid username or password.' });
        }

        // Only initialize public key if account had none yet
        if (body.publicKeyJwk && !userRow.public_key_jwk) {
          const vaultStr = isValidVaultObject(body.encryptedKeyVault)
            ? JSON.stringify(body.encryptedKeyVault)
            : null;
          await env.DB.prepare(
            'UPDATE users SET public_key_jwk = ?, key_fingerprint = ?, encrypted_key_vault = COALESCE(encrypted_key_vault, ?) WHERE id = ?'
          ).bind(
            JSON.stringify(body.publicKeyJwk),
            body.keyFingerprint ? String(body.keyFingerprint).slice(0, 128) : null,
            vaultStr,
            userRow.id
          ).run();
        }

        const session = await createSession(env.DB, userRow.id);
        const refreshed = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userRow.id).first();
        return jsonResponse(200, {
          token: session.token,
          expiresAt: session.expiresAt,
          user: formatPublicUser(refreshed, new Set([userRow.id]), { includePrivateVault: true })
        });
      }

      // Auth: Logout
      if (method === 'POST' && pathname === '/api/auth/logout') {
        const token = extractBearerToken(request, url);
        await deleteSession(env.DB, token);
        return jsonResponse(200, { ok: true });
      }

      // Authenticated API routes
      if (pathname.startsWith('/api/')) {
        const token = extractBearerToken(request, url);
        const user = await getUserByToken(env.DB, token);
        if (!user) {
          return jsonResponse(401, { error: 'Authentication required or session expired.' });
        }

        // GET /api/me
        if (method === 'GET' && pathname === '/api/me') {
          return jsonResponse(200, {
            user: formatPublicUser(user, new Set([user.id]), { includePrivateVault: true })
          });
        }

        // PATCH /api/me
        if (method === 'PATCH' && pathname === '/api/me') {
          const body = await readJson(request);
          if (!body) return jsonResponse(400, { error: 'Invalid JSON payload.' });

          const displayName = body.displayName !== undefined
            ? String(body.displayName).trim().slice(0, 48) || user.display_name
            : user.display_name;
          const statusText = body.statusText !== undefined
            ? String(body.statusText).trim().slice(0, 80)
            : user.status_text;
          const avatarColor = body.avatarColor && /^#[0-9a-fA-F]{6}$/.test(body.avatarColor)
            ? body.avatarColor
            : user.avatar_color;

          await env.DB.prepare(
            'UPDATE users SET display_name = ?, status_text = ?, avatar_color = ? WHERE id = ?'
          ).bind(displayName, statusText, avatarColor, user.id).run();

          const updated = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
          return jsonResponse(200, {
            user: formatPublicUser(updated, new Set([user.id]), { includePrivateVault: true })
          });
        }

        // PUT /api/me/public-key (protected against accidental overwrite)
        if (method === 'PUT' && pathname === '/api/me/public-key') {
          const body = await readJson(request);
          if (!body?.publicKeyJwk || typeof body.publicKeyJwk !== 'object') {
            return jsonResponse(400, { error: 'Valid publicKeyJwk object is required.' });
          }
          const fp = body.keyFingerprint ? String(body.keyFingerprint).slice(0, 128) : null;
          if (user.public_key_jwk && user.key_fingerprint && fp !== user.key_fingerprint && !body.force) {
            return jsonResponse(409, {
              error: 'A public key already exists for this account. Unlock your Key Vault instead of overwriting it.'
            });
          }
          const vaultStr = isValidVaultObject(body.encryptedKeyVault)
            ? JSON.stringify(body.encryptedKeyVault)
            : user.encrypted_key_vault;
          await env.DB.prepare(
            'UPDATE users SET public_key_jwk = ?, key_fingerprint = ?, encrypted_key_vault = ? WHERE id = ?'
          ).bind(JSON.stringify(body.publicKeyJwk), fp, vaultStr, user.id).run();
          const updated = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
          return jsonResponse(200, {
            user: formatPublicUser(updated, new Set([user.id]), { includePrivateVault: true })
          });
        }

        // PUT /api/me/key-vault (upload or re-encrypt multi-device key vault)
        if (method === 'PUT' && pathname === '/api/me/key-vault') {
          const body = await readJson(request);
          if (!isValidVaultObject(body?.encryptedKeyVault)) {
            return jsonResponse(400, { error: 'Valid encryptedKeyVault payload is required.' });
          }

          const vault = body.encryptedKeyVault;
          const forceRotate = Boolean(body.forceRotate);
          const nextPubJwk = body.publicKeyJwk && typeof body.publicKeyJwk === 'object'
            ? JSON.stringify(body.publicKeyJwk)
            : user.public_key_jwk;
          const nextFp = body.keyFingerprint
            ? String(body.keyFingerprint).slice(0, 128)
            : (vault.fingerprint ? String(vault.fingerprint).slice(0, 128) : user.key_fingerprint);

          if (user.key_fingerprint && nextFp && user.key_fingerprint !== nextFp && !forceRotate) {
            return jsonResponse(409, {
              error: 'Vault fingerprint does not match the account public key. Pass forceRotate to replace keys.'
            });
          }

          await env.DB.prepare(
            'UPDATE users SET encrypted_key_vault = ?, public_key_jwk = ?, key_fingerprint = ? WHERE id = ?'
          ).bind(JSON.stringify(vault), nextPubJwk, nextFp, user.id).run();

          const updated = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
          return jsonResponse(200, {
            user: formatPublicUser(updated, new Set([user.id]), { includePrivateVault: true })
          });
        }

        // GET /api/push/vapid-public-key
        if (method === 'GET' && pathname === '/api/push/vapid-public-key') {
          if (!isVapidConfigured(env)) {
            return jsonResponse(503, { configured: false, error: 'Web Push VAPID non configurato sul server.' });
          }
          return jsonResponse(200, { configured: true, publicKey: env.VAPID_PUBLIC_KEY });
        }

        // GET /api/push/status
        if (method === 'GET' && pathname === '/api/push/status') {
          const row = await env.DB.prepare(
            'SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE user_id = ?'
          ).bind(user.id).first();
          return jsonResponse(200, {
            configured: isVapidConfigured(env),
            deviceCount: Number(row?.cnt || 0)
          });
        }

        // POST /api/push/subscribe (register or reassign device endpoint to authenticated user)
        if (method === 'POST' && pathname === '/api/push/subscribe') {
          const body = await readJson(request);
          const endpoint = String(body?.endpoint || '').trim();
          const p256dh = String(body?.keys?.p256dh || '').trim();
          const auth = String(body?.keys?.auth || '').trim();
          const userAgent = String(body?.userAgent || request.headers.get('User-Agent') || '').slice(0, 200);

          let parsedEndpoint;
          try {
            parsedEndpoint = new URL(endpoint);
          } catch {
            return jsonResponse(400, { error: 'Endpoint push non valido.' });
          }
          if (parsedEndpoint.protocol !== 'https:' || endpoint.length > 1024) {
            return jsonResponse(400, { error: 'Endpoint push deve usare HTTPS.' });
          }
          if (!p256dh || !auth || p256dh.length > 256 || auth.length > 256) {
            return jsonResponse(400, { error: 'Chiavi subscription push mancanti o non valide.' });
          }

          const now = Date.now();
          const existing = await env.DB.prepare(
            'SELECT id FROM push_subscriptions WHERE endpoint = ?'
          ).bind(endpoint).first();

          if (existing) {
            await env.DB.prepare(`
              UPDATE push_subscriptions
              SET user_id = ?, p256dh = ?, auth = ?, user_agent = ?, updated_at = ?
              WHERE id = ?
            `).bind(user.id, p256dh, auth, userAgent, now, existing.id).run();
          } else {
            const id = crypto.randomUUID();
            await env.DB.prepare(`
              INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).bind(id, user.id, endpoint, p256dh, auth, userAgent, now, now).run();
          }

          const countRow = await env.DB.prepare(
            'SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE user_id = ?'
          ).bind(user.id).first();
          return jsonResponse(200, { ok: true, deviceCount: Number(countRow?.cnt || 0) });
        }

        // POST /api/push/unsubscribe (revoke single device endpoint or all for account)
        if (method === 'POST' && pathname === '/api/push/unsubscribe') {
          const body = await readJson(request) || {};
          const endpoint = String(body.endpoint || '').trim();
          if (endpoint) {
            await env.DB.prepare(
              'DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?'
            ).bind(user.id, endpoint).run();
          } else if (body.all === true) {
            await env.DB.prepare(
              'DELETE FROM push_subscriptions WHERE user_id = ?'
            ).bind(user.id).run();
          }
          const countRow = await env.DB.prepare(
            'SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE user_id = ?'
          ).bind(user.id).first();
          return jsonResponse(200, { ok: true, deviceCount: Number(countRow?.cnt || 0) });
        }

        // POST /api/push/test (trigger a stealth test push immediately)
        if (method === 'POST' && pathname === '/api/push/test') {
          const result = await sendStealthPushToUser(env, user.id);
          return jsonResponse(200, result);
        }

        // GET /api/contacts (strictly scoped to connected contacts only; NO public user list)
        if (method === 'GET' && pathname === '/api/contacts') {
          const peerIds = Array.from(await getRelatedPeerIds(env.DB, user.id));
          if (peerIds.length === 0) {
            return jsonResponse(200, { contacts: [] });
          }
          const onlineSet = await getScopedOnlineSet(env, peerIds);
          const placeholders = peerIds.map(() => '?').join(',');
          const res = await env.DB.prepare(`
            SELECT * FROM users WHERE id IN (${placeholders}) ORDER BY display_name ASC
          `).bind(...peerIds).all();
          return jsonResponse(200, {
            contacts: (res.results || []).map((r) => formatPublicUser(r, onlineSet))
          });
        }

        // GET /api/invites (list own invites)
        if (method === 'GET' && pathname === '/api/invites') {
          const now = Date.now();
          const res = await env.DB.prepare(`
            SELECT id, label, expires_at, used_at, revoked_at, created_at
            FROM invites
            WHERE creator_id = ?
            ORDER BY created_at DESC
            LIMIT 20
          `).bind(user.id).all();

          const invites = (res.results || []).map((r) => {
            let status = 'active';
            if (r.revoked_at) status = 'revoked';
            else if (r.used_at) status = 'used';
            else if (r.expires_at <= now) status = 'expired';
            return {
              id: r.id,
              label: r.label || '',
              status,
              expiresAt: r.expires_at,
              usedAt: r.used_at || null,
              revokedAt: r.revoked_at || null,
              createdAt: r.created_at
            };
          });
          return jsonResponse(200, { invites });
        }

        // POST /api/invites (generate single-use invite code)
        if (method === 'POST' && pathname === '/api/invites') {
          const body = await readJson(request) || {};
          const now = Date.now();
          const activeRow = await env.DB.prepare(`
            SELECT COUNT(*) AS cnt FROM invites
            WHERE creator_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
          `).bind(user.id, now).first();

          if (Number(activeRow?.cnt || 0) >= MAX_ACTIVE_INVITES) {
            return jsonResponse(429, {
              error: `Hai raggiunto il limite di ${MAX_ACTIVE_INVITES} inviti attivi. Revoca un invito esistente prima di crearne uno nuovo.`
            });
          }

          const ttlHours = Math.min(Math.max(Number(body.ttlHours || 24), 1), 168);
          const label = String(body.label || '').trim().slice(0, 48);
          const code = generateInviteCode();
          const normalized = normalizeInviteCode(code);
          const codeHash = await sha256Hex(`flux-invite:${normalized}`);
          const id = crypto.randomUUID();
          const expiresAt = now + ttlHours * 60 * 60 * 1000;

          await env.DB.prepare(`
            INSERT INTO invites (id, code_hash, creator_id, label, expires_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).bind(id, codeHash, user.id, label, expiresAt, now).run();

          return jsonResponse(201, {
            invite: {
              id,
              code,
              label,
              status: 'active',
              expiresAt,
              createdAt: now
            }
          });
        }

        // DELETE /api/invites/:id (revoke own invite)
        const invDelMatch = pathname.match(/^\/api\/invites\/([^/]+)$/);
        if (method === 'DELETE' && invDelMatch) {
          const inviteId = decodeURIComponent(invDelMatch[1]);
          const now = Date.now();
          const res = await env.DB.prepare(`
            UPDATE invites SET revoked_at = ?
            WHERE id = ? AND creator_id = ? AND used_at IS NULL AND revoked_at IS NULL
          `).bind(now, inviteId, user.id).run();

          if (!res.meta?.changes) {
            return jsonResponse(404, { error: 'Invito non trovato o già utilizzato/revocato.' });
          }
          return jsonResponse(200, { ok: true });
        }

        // POST /api/invites/redeem (redeem invite code -> create contact + 1:1 conversation)
        if (method === 'POST' && pathname === '/api/invites/redeem') {
          const body = await readJson(request);
          const normalized = normalizeInviteCode(body?.code);
          if (normalized.length < 8) {
            return jsonResponse(400, { error: 'Formato codice invito non valido.' });
          }

          const codeHash = await sha256Hex(`flux-invite:${normalized}`);
          const invite = await env.DB.prepare(
            'SELECT * FROM invites WHERE code_hash = ?'
          ).bind(codeHash).first();

          const now = Date.now();
          if (!invite || invite.revoked_at || invite.used_at || invite.expires_at <= now) {
            return jsonResponse(404, { error: 'Codice invito non valido, già utilizzato o scaduto.' });
          }

          if (invite.creator_id === user.id) {
            return jsonResponse(400, { error: 'Non puoi riscattare un codice invito generato da te.' });
          }

          // Atomic single-use claim
          const claim = await env.DB.prepare(`
            UPDATE invites SET used_by = ?, used_at = ?
            WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
          `).bind(user.id, now, invite.id, now).run();

          if (!claim.meta?.changes) {
            return jsonResponse(409, { error: 'Questo codice invito è già stato utilizzato.' });
          }

          const peerRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(invite.creator_id).first();
          if (!peerRow) {
            return jsonResponse(404, { error: 'Account creatore non più disponibile.' });
          }

          const [userA, userB] = [user.id, peerRow.id].sort();
          await env.DB.prepare(
            'INSERT OR IGNORE INTO contacts (user_a_id, user_b_id, created_at) VALUES (?, ?, ?)'
          ).bind(userA, userB, now).run();

          let conv = await env.DB.prepare(
            'SELECT * FROM conversations WHERE user_a_id = ? AND user_b_id = ?'
          ).bind(userA, userB).first();

          if (!conv) {
            const convId = crypto.randomUUID();
            await env.DB.prepare(
              'INSERT INTO conversations (id, user_a_id, user_b_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
            ).bind(convId, userA, userB, now, now).run();
            conv = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(convId).first();
          }

          // Notify invite creator in realtime
          try {
            const stub = env.REALTIME.getByName('flux-global-hub');
            await stub.notifyContactAdded(peerRow.id, user.id, conv.id);
          } catch {
            // Non-blocking notification
          }

          const onlineSet = await getScopedOnlineSet(env, [peerRow.id]);
          const lastMsgRow = await env.DB.prepare(`
            ${MESSAGE_SELECT_SQL}
            WHERE m.conversation_id = ?
            ORDER BY m.created_at DESC LIMIT 1
          `).bind(conv.id).first();
          const unreadRow = await env.DB.prepare(`
            SELECT COUNT(*) AS cnt FROM messages
            WHERE conversation_id = ? AND recipient_id = ? AND status != 'read'
          `).bind(conv.id, user.id).first();

          return jsonResponse(200, {
            conversation: {
              id: conv.id,
              createdAt: conv.created_at,
              updatedAt: conv.updated_at,
              peer: formatPublicUser(peerRow, onlineSet),
              lastMessage: formatMessage(lastMsgRow),
              unreadCount: Number(unreadRow?.cnt || 0)
            }
          });
        }

        // GET /api/conversations
        if (method === 'GET' && pathname === '/api/conversations') {
          const convsRes = await env.DB.prepare(`
            SELECT * FROM conversations
            WHERE user_a_id = ? OR user_b_id = ?
            ORDER BY updated_at DESC
          `).bind(user.id, user.id).all();

          const convRows = convsRes.results || [];
          const peerIds = convRows.map((c) => (c.user_a_id === user.id ? c.user_b_id : c.user_a_id));
          const onlineSet = await getScopedOnlineSet(env, peerIds);

          const conversations = [];
          for (const c of convRows) {
            const peerId = c.user_a_id === user.id ? c.user_b_id : c.user_a_id;
            const peerRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(peerId).first();
            const lastMsgRow = await env.DB.prepare(`
              ${MESSAGE_SELECT_SQL}
              WHERE m.conversation_id = ?
              ORDER BY m.created_at DESC LIMIT 1
            `).bind(c.id).first();
            const unreadRow = await env.DB.prepare(`
              SELECT COUNT(*) AS cnt FROM messages
              WHERE conversation_id = ? AND recipient_id = ? AND status != 'read'
            `).bind(c.id, user.id).first();

            conversations.push({
              id: c.id,
              createdAt: c.created_at,
              updatedAt: c.updated_at,
              peer: formatPublicUser(peerRow, onlineSet),
              lastMessage: formatMessage(lastMsgRow),
              unreadCount: Number(unreadRow?.cnt || 0)
            });
          }
          return jsonResponse(200, { conversations });
        }

        // POST /api/conversations (restricted strictly to existing contacts)
        if (method === 'POST' && pathname === '/api/conversations') {
          const body = await readJson(request);
          const peerUserId = String(body?.peerUserId || '').trim();
          if (!peerUserId || peerUserId === user.id) {
            return jsonResponse(400, { error: 'Valid peerUserId is required.' });
          }
          if (!(await areContacts(env.DB, user.id, peerUserId))) {
            return jsonResponse(403, { error: 'Collegamento non autorizzato: riscatta prima un codice invito.' });
          }
          const peerRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(peerUserId).first();
          if (!peerRow) return jsonResponse(404, { error: 'User not found.' });

          const [userA, userB] = [user.id, peerUserId].sort();
          let conv = await env.DB.prepare(
            'SELECT * FROM conversations WHERE user_a_id = ? AND user_b_id = ?'
          ).bind(userA, userB).first();

          if (!conv) {
            const convId = crypto.randomUUID();
            const now = Date.now();
            await env.DB.prepare(
              'INSERT INTO conversations (id, user_a_id, user_b_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
            ).bind(convId, userA, userB, now, now).run();
            conv = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(convId).first();
          }

          const onlineSet = await getScopedOnlineSet(env, [peerUserId]);
          const lastMsgRow = await env.DB.prepare(`
            ${MESSAGE_SELECT_SQL}
            WHERE m.conversation_id = ?
            ORDER BY m.created_at DESC LIMIT 1
          `).bind(conv.id).first();
          const unreadRow = await env.DB.prepare(`
            SELECT COUNT(*) AS cnt FROM messages
            WHERE conversation_id = ? AND recipient_id = ? AND status != 'read'
          `).bind(conv.id, user.id).first();

          return jsonResponse(200, {
            conversation: {
              id: conv.id,
              createdAt: conv.created_at,
              updatedAt: conv.updated_at,
              peer: formatPublicUser(peerRow, onlineSet),
              lastMessage: formatMessage(lastMsgRow),
              unreadCount: Number(unreadRow?.cnt || 0)
            }
          });
        }

        const msgMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/messages$/);
        if (method === 'GET' && msgMatch) {
          const conversationId = decodeURIComponent(msgMatch[1]);
          const conv = await isConversationMember(env.DB, conversationId, user.id);
          if (!conv) return jsonResponse(403, { error: 'Forbidden.' });

          const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 60), 1), 200);
          const before = Number(url.searchParams.get('before') || 0);

          const res = before > 0
            ? await env.DB.prepare(`
                ${MESSAGE_SELECT_SQL}
                WHERE m.conversation_id = ? AND m.created_at < ?
                ORDER BY m.created_at DESC LIMIT ?
              `).bind(conversationId, before, limit).all()
            : await env.DB.prepare(`
                ${MESSAGE_SELECT_SQL}
                WHERE m.conversation_id = ?
                ORDER BY m.created_at DESC LIMIT ?
              `).bind(conversationId, limit).all();

          const rows = (res.results || []).reverse();
          return jsonResponse(200, { messages: rows.map(formatMessage) });
        }

        // POST /api/attachments (unencrypted R2 upload)
        if (method === 'POST' && pathname === '/api/attachments') {
          if (!env.ATTACHMENTS) {
            return jsonResponse(503, {
              error: 'Allegati non ancora attivi: abilita Cloudflare R2 nella dashboard Cloudflare e collega il bucket "flux-attachments".'
            });
          }
          const conversationId = String(request.headers.get('X-Conversation-Id') || '').trim();
          if (!conversationId) return jsonResponse(400, { error: 'Missing X-Conversation-Id header.' });
          const conv = await isConversationMember(env.DB, conversationId, user.id);
          if (!conv) return jsonResponse(403, { error: 'Forbidden.' });

          const contentLength = Number(request.headers.get('Content-Length') || 0);
          if (contentLength > MAX_UPLOAD_BYTES) {
            return jsonResponse(413, { error: 'File exceeds maximum size of 50 MB.' });
          }

          const originalName = sanitizeFilename(request.headers.get('X-File-Name'));
          const mimeType = String(request.headers.get('Content-Type') || 'application/octet-stream')
            .split(';')[0].trim() || 'application/octet-stream';

          const attachmentId = crypto.randomUUID();
          const dotIdx = originalName.lastIndexOf('.');
          const ext = dotIdx >= 0 ? originalName.slice(dotIdx).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 16) : '';
          const storedName = `${attachmentId}${ext}`;

          const bytes = await request.arrayBuffer();
          if (bytes.byteLength === 0) return jsonResponse(400, { error: 'Cannot upload an empty file.' });
          if (bytes.byteLength > MAX_UPLOAD_BYTES) return jsonResponse(413, { error: 'File exceeds maximum size of 50 MB.' });

          await env.ATTACHMENTS.put(storedName, bytes, {
            httpMetadata: { contentType: mimeType }
          });

          const createdAt = Date.now();
          await env.DB.prepare(`
            INSERT INTO attachments (id, conversation_id, uploader_id, original_name, stored_name, mime_type, size_bytes, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(attachmentId, conversationId, user.id, originalName, storedName, mimeType, bytes.byteLength, createdAt).run();

          return jsonResponse(201, {
            attachment: {
              id: attachmentId,
              conversationId,
              originalName,
              mimeType,
              sizeBytes: bytes.byteLength,
              createdAt,
              url: `/api/attachments/${attachmentId}`
            }
          });
        }

        // GET /api/attachments/:id
        const attMatch = pathname.match(/^\/api\/attachments\/([^/]+)$/);
        if (method === 'GET' && attMatch) {
          if (!env.ATTACHMENTS) {
            return jsonResponse(503, {
              error: 'Allegati non ancora attivi: abilita Cloudflare R2 nella dashboard.'
            });
          }
          const attachmentId = decodeURIComponent(attMatch[1]);
          const row = await env.DB.prepare(`
            SELECT a.*, c.user_a_id, c.user_b_id
            FROM attachments a
            JOIN conversations c ON c.id = a.conversation_id
            WHERE a.id = ?
          `).bind(attachmentId).first();
          if (!row) return jsonResponse(404, { error: 'Attachment not found.' });
          if (row.user_a_id !== user.id && row.user_b_id !== user.id) {
            return jsonResponse(403, { error: 'Forbidden.' });
          }

          const obj = await env.ATTACHMENTS.get(row.stored_name);
          if (!obj) return jsonResponse(404, { error: 'Attachment file missing in R2.' });

          const mode = url.searchParams.get('mode') || 'download';
          const mimeLower = String(row.mime_type || '').toLowerCase().split(';')[0].trim();
          const dispositionType = mode === 'preview' && INLINE_PREVIEW_MIMES.has(mimeLower) ? 'inline' : 'attachment';
          const asciiFallback = row.original_name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
          const utf8Encoded = encodeURIComponent(row.original_name);

          return new Response(obj.body, {
            status: 200,
            headers: {
              'Content-Type': row.mime_type || 'application/octet-stream',
              'Content-Length': String(row.size_bytes),
              'Content-Disposition': `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`,
              'X-Content-Type-Options': 'nosniff',
              'Cache-Control': 'private, max-age=3600'
            }
          });
        }

        return jsonResponse(404, { error: 'API endpoint not found.' });
      }

      // Static PWA assets from public/
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(JSON.stringify({ event: 'worker_error', path: pathname, message: err?.message || String(err) }));
      return jsonResponse(500, { error: err?.message || 'Internal server error.' });
    }
  }
};
