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
  sanitizeFilename,
  validateAvatarDataUrl
} from './format.js';
import { isVapidConfigured, sendStealthPushToUser } from './push.js';

export { FluxRealtimeDO } from './realtime-do.js';

const APP_VERSION = '0.16.0';
const DEFAULT_MEDIA_TTL_DAYS = 30;
const PURGE_THROTTLE_MS = 10 * 60 * 1000;
let lastOpportunisticPurgeAt = 0;

async function purgeExpiredAttachments(env, ttlDays = DEFAULT_MEDIA_TTL_DAYS) {
  const days = Math.max(0, Number(ttlDays));
  const now = Date.now();
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  const expired = await env.DB.prepare(`
    SELECT id, stored_name, size_bytes FROM attachments
    WHERE purged_at IS NULL AND created_at < ?
    ORDER BY created_at ASC
    LIMIT 60
  `).bind(cutoff).all();
  const rows = expired.results || [];
  let purgedCount = 0;
  let freedBytes = 0;

  for (const row of rows) {
    if (env.ATTACHMENTS && row.stored_name) {
      await env.ATTACHMENTS.delete(row.stored_name).catch(() => {});
    }
    await env.DB.prepare('DELETE FROM attachment_chunks WHERE attachment_id = ?').bind(row.id).run();
    await env.DB.prepare('UPDATE attachments SET purged_at = ? WHERE id = ?').bind(now, row.id).run();
    purgedCount++;
    freedBytes += Number(row.size_bytes || 0);
  }
  return { purgedCount, freedBytes, ttlDays: days };
}

function maybeTriggerBackgroundPurge(env, ctx) {
  const now = Date.now();
  if (now - lastOpportunisticPurgeAt < PURGE_THROTTLE_MS) return;
  lastOpportunisticPurgeAt = now;
  const ttlDays = Number(env.MEDIA_TTL_DAYS || DEFAULT_MEDIA_TTL_DAYS);
  const task = purgeExpiredAttachments(env, ttlDays).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(task);
  }
}
const MAX_R2_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_D1_UPLOAD_BYTES = 15 * 1024 * 1024;
const D1_CHUNK_BYTES = 256 * 1024; // 256 KB raw (~341 KB base64) per D1 row
const MAX_ACTIVE_INVITES = 10;
const INLINE_PREVIEW_MIMES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain',
  'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/wav'
]);

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || !totalSize) return null;
  const m = String(rangeHeader).trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return null;
  let start = m[1] ? Number(m[1]) : NaN;
  let end = m[2] ? Number(m[2]) : NaN;
  if (Number.isNaN(start) && Number.isNaN(end)) return null;
  if (Number.isNaN(start)) {
    const suffix = end;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    if (Number.isNaN(end) || end >= totalSize) end = totalSize - 1;
  }
  if (start < 0 || start > end || start >= totalSize) return { invalid: true };
  return { start, end };
}

function bytesToBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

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
        maybeTriggerBackgroundPurge(env, ctx);
        return jsonResponse(200, {
          ok: true,
          version: APP_VERSION,
          runtime: 'cloudflare-workers',
          r2Enabled: Boolean(env.ATTACHMENTS),
          attachmentsStorage: env.ATTACHMENTS ? 'r2' : 'd1',
          maxUploadMb: env.ATTACHMENTS ? 50 : 15,
          mediaTtlDays: Number(env.MEDIA_TTL_DAYS || DEFAULT_MEDIA_TTL_DAYS),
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

          let avatarUrl = user.avatar_url || null;
          if (body.avatarUrl !== undefined) {
            const check = validateAvatarDataUrl(body.avatarUrl);
            if (!check.ok) return jsonResponse(400, { error: check.error });
            avatarUrl = check.value;
          }

          await env.DB.prepare(
            'UPDATE users SET display_name = ?, status_text = ?, avatar_color = ?, avatar_url = ? WHERE id = ?'
          ).bind(displayName, statusText, avatarColor, avatarUrl, user.id).run();

          const updated = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
          const publicPeerProfile = formatPublicUser(updated, new Set([user.id]));
          try {
            const stub = env.REALTIME.getByName('flux-global-hub');
            await stub.notifyProfileUpdated(user.id, publicPeerProfile);
          } catch {
            // Non-blocking profile broadcast
          }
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
            SELECT id, label, expires_at, used_at, revoked_at, reusable, use_count, created_at
            FROM invites
            WHERE creator_id = ?
            ORDER BY created_at DESC
            LIMIT 20
          `).bind(user.id).all();

          const invites = (res.results || []).map((r) => {
            const isReusable = Boolean(r.reusable);
            let status = 'active';
            if (r.revoked_at) status = 'revoked';
            else if (!isReusable && r.used_at) status = 'used';
            else if (r.expires_at <= now) status = 'expired';
            return {
              id: r.id,
              label: r.label || '',
              status,
              reusable: isReusable,
              useCount: Number(r.use_count || 0),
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
            WHERE id = ? AND creator_id = ? AND revoked_at IS NULL AND (used_at IS NULL OR reusable = 1)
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
          const isReusable = Boolean(invite?.reusable);
          if (!invite || invite.revoked_at || (!isReusable && invite.used_at) || invite.expires_at <= now) {
            return jsonResponse(404, { error: 'Codice invito non valido, già utilizzato o scaduto.' });
          }

          if (invite.creator_id === user.id) {
            return jsonResponse(400, { error: 'Non puoi riscattare un codice invito generato da te.' });
          }

          const peerRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(invite.creator_id).first();
          if (!peerRow) {
            return jsonResponse(404, { error: 'Account creatore non più disponibile.' });
          }

          // Reusable invite owned by SUPERADMIN triggers temporary Super Password elevation modal
          if (isReusable && peerRow.role === 'SUPERADMIN') {
            return jsonResponse(200, {
              requiresSuperAuth: true,
              adminUsername: peerRow.username,
              adminDisplayName: peerRow.display_name || 'Super Tecnico'
            });
          }

          if (isReusable) {
            await env.DB.prepare(`
              UPDATE invites SET used_by = ?, used_at = ?, use_count = COALESCE(use_count, 0) + 1
              WHERE id = ? AND revoked_at IS NULL AND expires_at > ?
            `).bind(user.id, now, invite.id, now).run();
          } else {
            // Atomic single-use claim
            const claim = await env.DB.prepare(`
              UPDATE invites SET used_by = ?, used_at = ?, use_count = 1
              WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
            `).bind(user.id, now, invite.id, now).run();

            if (!claim.meta?.changes) {
              return jsonResponse(409, { error: 'Questo codice invito è già stato utilizzato.' });
            }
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

        // POST /api/conversations/:id/clear (delete all messages & attachments, keep chat)
        const clearMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/clear$/);
        if (method === 'POST' && clearMatch) {
          const conversationId = decodeURIComponent(clearMatch[1]);
          const conv = await isConversationMember(env.DB, conversationId, user.id);
          if (!conv) return jsonResponse(403, { error: 'Forbidden.' });

          const attRes = await env.DB.prepare(
            'SELECT stored_name FROM attachments WHERE conversation_id = ?'
          ).bind(conversationId).all();
          const storedNames = (attRes.results || []).map((r) => r.stored_name);

          if (env.ATTACHMENTS && storedNames.length > 0) {
            await Promise.allSettled(storedNames.map((name) => env.ATTACHMENTS.delete(name)));
          }

          await env.DB.batch([
            env.DB.prepare('DELETE FROM messages WHERE conversation_id = ?').bind(conversationId),
            env.DB.prepare('DELETE FROM attachments WHERE conversation_id = ?').bind(conversationId)
          ]);

          try {
            const stub = env.REALTIME.getByName('flux-global-hub');
            await stub.notifyConversationEvent('conversation:cleared', conversationId, [conv.user_a_id, conv.user_b_id]);
          } catch {
            // Non-blocking
          }

          return jsonResponse(200, { ok: true, conversationId });
        }

        // DELETE /api/conversations/:id (?removeContact=true also deletes contact bond)
        const convDelMatch = pathname.match(/^\/api\/conversations\/([^/]+)$/);
        if (method === 'DELETE' && convDelMatch) {
          const conversationId = decodeURIComponent(convDelMatch[1]);
          const conv = await isConversationMember(env.DB, conversationId, user.id);
          if (!conv) return jsonResponse(403, { error: 'Forbidden.' });

          const removeContact = url.searchParams.get('removeContact') === 'true';
          const attRes = await env.DB.prepare(
            'SELECT stored_name FROM attachments WHERE conversation_id = ?'
          ).bind(conversationId).all();
          const storedNames = (attRes.results || []).map((r) => r.stored_name);

          if (env.ATTACHMENTS && storedNames.length > 0) {
            await Promise.allSettled(storedNames.map((name) => env.ATTACHMENTS.delete(name)));
          }

          const stmts = [
            env.DB.prepare('DELETE FROM messages WHERE conversation_id = ?').bind(conversationId),
            env.DB.prepare('DELETE FROM attachments WHERE conversation_id = ?').bind(conversationId),
            env.DB.prepare('DELETE FROM conversations WHERE id = ?').bind(conversationId)
          ];
          if (removeContact) {
            const [userA, userB] = [conv.user_a_id, conv.user_b_id].sort();
            stmts.push(
              env.DB.prepare('DELETE FROM contacts WHERE user_a_id = ? AND user_b_id = ?').bind(userA, userB)
            );
          }
          await env.DB.batch(stmts);

          try {
            const stub = env.REALTIME.getByName('flux-global-hub');
            await stub.notifyConversationEvent(
              'conversation:deleted',
              conversationId,
              [conv.user_a_id, conv.user_b_id],
              { removeContact }
            );
          } catch {
            // Non-blocking
          }

          return jsonResponse(200, { ok: true, conversationId, removeContact });
        }

        // POST /api/attachments (unencrypted upload: R2 when enabled, D1 chunked storage fallback)
        if (method === 'POST' && pathname === '/api/attachments') {
          const useR2 = Boolean(env.ATTACHMENTS);
          const maxBytes = useR2 ? MAX_R2_UPLOAD_BYTES : MAX_D1_UPLOAD_BYTES;
          const maxMb = Math.round(maxBytes / (1024 * 1024));

          const conversationId = String(request.headers.get('X-Conversation-Id') || '').trim();
          if (!conversationId) return jsonResponse(400, { error: 'Missing X-Conversation-Id header.' });
          const conv = await isConversationMember(env.DB, conversationId, user.id);
          if (!conv) return jsonResponse(403, { error: 'Forbidden.' });

          const contentLength = Number(request.headers.get('Content-Length') || 0);
          if (contentLength > maxBytes) {
            return jsonResponse(413, { error: `Il file supera il limite massimo di ${maxMb} MB.` });
          }

          const originalName = sanitizeFilename(request.headers.get('X-File-Name'));
          const mimeType = String(request.headers.get('Content-Type') || 'application/octet-stream')
            .split(';')[0].trim() || 'application/octet-stream';

          const attachmentId = crypto.randomUUID();
          const dotIdx = originalName.lastIndexOf('.');
          const ext = dotIdx >= 0 ? originalName.slice(dotIdx).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 16) : '';
          const storedName = `${attachmentId}${ext}`;

          const arrayBuf = await request.arrayBuffer();
          if (arrayBuf.byteLength === 0) return jsonResponse(400, { error: 'Impossibile caricare un file vuoto.' });
          if (arrayBuf.byteLength > maxBytes) {
            return jsonResponse(413, { error: `Il file supera il limite massimo di ${maxMb} MB.` });
          }

          const createdAt = Date.now();
          if (useR2) {
            await env.ATTACHMENTS.put(storedName, arrayBuf, {
              httpMetadata: { contentType: mimeType }
            });
            await env.DB.prepare(`
              INSERT INTO attachments (id, conversation_id, uploader_id, original_name, stored_name, mime_type, size_bytes, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).bind(attachmentId, conversationId, user.id, originalName, storedName, mimeType, arrayBuf.byteLength, createdAt).run();
          } else {
            // Store metadata first, then write 256 KB base64 chunks in D1 batches
            await env.DB.prepare(`
              INSERT INTO attachments (id, conversation_id, uploader_id, original_name, stored_name, mime_type, size_bytes, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).bind(attachmentId, conversationId, user.id, originalName, storedName, mimeType, arrayBuf.byteLength, createdAt).run();

            try {
              const allBytes = new Uint8Array(arrayBuf);
              const insertChunkStmt = env.DB.prepare(
                'INSERT INTO attachment_chunks (attachment_id, chunk_index, data_b64) VALUES (?, ?, ?)'
              );
              const pending = [];
              let chunkIndex = 0;
              for (let offset = 0; offset < allBytes.length; offset += D1_CHUNK_BYTES) {
                const slice = allBytes.subarray(offset, Math.min(offset + D1_CHUNK_BYTES, allBytes.length));
                pending.push(insertChunkStmt.bind(attachmentId, chunkIndex, bytesToBase64(slice)));
                chunkIndex += 1;
                if (pending.length >= 6) {
                  await env.DB.batch(pending.splice(0, pending.length));
                }
              }
              if (pending.length > 0) {
                await env.DB.batch(pending);
              }
            } catch (chunkErr) {
              await env.DB.prepare('DELETE FROM attachments WHERE id = ?').bind(attachmentId).run().catch(() => {});
              throw chunkErr;
            }
          }

          return jsonResponse(201, {
            attachment: {
              id: attachmentId,
              conversationId,
              originalName,
              mimeType,
              sizeBytes: arrayBuf.byteLength,
              createdAt,
              url: `/api/attachments/${attachmentId}`
            }
          });
        }

        // GET /api/attachments/:id (serves from R2 if present, otherwise streams from D1 chunks)
        const attMatch = pathname.match(/^\/api\/attachments\/([^/]+)$/);
        if (method === 'GET' && attMatch) {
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
          if (row.purged_at) {
            return jsonResponse(410, {
              error: 'Media scaduto sul server (disponibile solo sui dispositivi che lo hanno già salvato).'
            });
          }

          const mode = url.searchParams.get('mode') || 'download';
          const mimeLower = String(row.mime_type || '').toLowerCase().split(';')[0].trim();
          const allowInline = mode === 'preview' && (INLINE_PREVIEW_MIMES.has(mimeLower) || mimeLower.startsWith('audio/'));
          const dispositionType = allowInline ? 'inline' : 'attachment';
          const asciiFallback = row.original_name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
          const utf8Encoded = encodeURIComponent(row.original_name);
          const totalSize = Number(row.size_bytes || 0);
          const parsedRange = parseByteRange(request.headers.get('Range'), totalSize);

          if (parsedRange?.invalid) {
            return new Response(null, {
              status: 416,
              headers: { 'Content-Range': `bytes */${totalSize}` }
            });
          }

          const baseHeaders = {
            'Content-Type': row.mime_type || 'application/octet-stream',
            'Content-Disposition': `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`,
            'Accept-Ranges': 'bytes',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, max-age=3600'
          };

          if (env.ATTACHMENTS) {
            if (parsedRange) {
              const length = parsedRange.end - parsedRange.start + 1;
              const obj = await env.ATTACHMENTS.get(row.stored_name, {
                range: { offset: parsedRange.start, length }
              });
              if (obj) {
                return new Response(obj.body, {
                  status: 206,
                  headers: {
                    ...baseHeaders,
                    'Content-Length': String(length),
                    'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`
                  }
                });
              }
            } else {
              const obj = await env.ATTACHMENTS.get(row.stored_name);
              if (obj) {
                return new Response(obj.body, {
                  status: 200,
                  headers: { ...baseHeaders, 'Content-Length': String(totalSize) }
                });
              }
            }
          }

          // Stream from D1 attachment_chunks (with HTTP 206 Range support for iOS Safari audio!)
          const rangeStart = parsedRange ? parsedRange.start : 0;
          const rangeEnd = parsedRange ? parsedRange.end : Math.max(0, totalSize - 1);
          const startChunkIdx = Math.floor(rangeStart / D1_CHUNK_BYTES);
          const endChunkIdx = Math.floor(rangeEnd / D1_CHUNK_BYTES);

          const firstChunk = await env.DB.prepare(
            'SELECT chunk_index, data_b64 FROM attachment_chunks WHERE attachment_id = ? AND chunk_index = ?'
          ).bind(attachmentId, startChunkIdx).first();
          if (!firstChunk) {
            return jsonResponse(404, { error: 'Attachment binary data not found.' });
          }

          const db = env.DB;
          let nextIndex = startChunkIdx;
          const stream = new ReadableStream({
            async pull(controller) {
              try {
                if (nextIndex > endChunkIdx) {
                  controller.close();
                  return;
                }
                const batch = nextIndex === startChunkIdx
                  ? [firstChunk]
                  : ((await db.prepare(
                      'SELECT chunk_index, data_b64 FROM attachment_chunks WHERE attachment_id = ? AND chunk_index >= ? AND chunk_index <= ? ORDER BY chunk_index ASC LIMIT 4'
                    ).bind(attachmentId, nextIndex, endChunkIdx).all()).results || []);
                if (batch.length === 0) {
                  controller.close();
                  return;
                }
                for (const c of batch) {
                  const bytes = base64ToBytes(c.data_b64);
                  const chunkOffset = c.chunk_index * D1_CHUNK_BYTES;
                  const sliceFrom = Math.max(0, rangeStart - chunkOffset);
                  const sliceTo = Math.min(bytes.length, rangeEnd - chunkOffset + 1);
                  if (sliceTo > sliceFrom) {
                    controller.enqueue(bytes.subarray(sliceFrom, sliceTo));
                  }
                  nextIndex = c.chunk_index + 1;
                }
                if (nextIndex > endChunkIdx) {
                  controller.close();
                }
              } catch (streamErr) {
                controller.error(streamErr);
              }
            }
          });

          if (parsedRange) {
            return new Response(stream, {
              status: 206,
              headers: {
                ...baseHeaders,
                'Content-Length': String(rangeEnd - rangeStart + 1),
                'Content-Range': `bytes ${rangeStart}-${rangeEnd}/${totalSize}`
              }
            });
          }

          return new Response(stream, {
            status: 200,
            headers: { ...baseHeaders, 'Content-Length': String(totalSize) }
          });
        }

        // ==================== SUPERADMIN TECHNICAL ENDPOINTS ====================
        if (pathname.startsWith('/api/admin/')) {
          // POST /api/admin/elevate (temporary 30-min SUPERADMIN session from any logged-in account)
          if (method === 'POST' && pathname === '/api/admin/elevate') {
            const body = await readJson(request);
            const normalized = normalizeInviteCode(body?.code);
            const password = String(body?.password || '');
            if (normalized.length < 8 || !password) {
              return jsonResponse(400, { error: 'Codice tecnico e Super Password obbligatori.' });
            }

            const now = Date.now();
            const lockKey = `elevate:${user.id}`;
            const lockRow = await env.DB.prepare(
              'SELECT fails, locked_until FROM admin_lockouts WHERE key = ?'
            ).bind(lockKey).first();

            if (lockRow && Number(lockRow.locked_until || 0) > now) {
              const mins = Math.max(1, Math.ceil((Number(lockRow.locked_until) - now) / 60000));
              return jsonResponse(429, { error: `Troppi tentativi falliti. Riprova tra ${mins} min.` });
            }

            const codeHash = await sha256Hex(`flux-invite:${normalized}`);
            const invite = await env.DB.prepare(
              'SELECT * FROM invites WHERE code_hash = ? AND reusable = 1 AND revoked_at IS NULL AND expires_at > ?'
            ).bind(codeHash, now).first();

            const adminRow = invite
              ? await env.DB.prepare("SELECT * FROM users WHERE id = ? AND role = 'SUPERADMIN'").bind(invite.creator_id).first()
              : null;

            const validPw = adminRow
              ? await verifyPassword(password, adminRow.password_salt, adminRow.password_hash)
              : false;

            if (!adminRow || !validPw) {
              const nextFails = Number(lockRow?.fails || 0) + 1;
              const lockedUntil = nextFails >= 5 ? now + 5 * 60 * 1000 : 0;
              await env.DB.prepare(`
                INSERT INTO admin_lockouts (key, fails, locked_until, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET fails = ?, locked_until = ?, updated_at = ?
              `).bind(lockKey, nextFails, lockedUntil, now, nextFails, lockedUntil, now).run();

              if (lockedUntil > now) {
                return jsonResponse(429, { error: 'Troppi tentativi falliti: accesso tecnico bloccato per 5 minuti.' });
              }
              return jsonResponse(401, { error: `Super Password Tecnica non valida (${5 - nextFails} tentativi rimasti).` });
            }

            // Reset lockout & increment invite use_count
            await env.DB.prepare('DELETE FROM admin_lockouts WHERE key = ?').bind(lockKey).run();
            await env.DB.prepare(
              'UPDATE invites SET used_by = ?, used_at = ?, use_count = COALESCE(use_count, 0) + 1 WHERE id = ?'
            ).bind(user.id, now, invite.id).run();

            const tempSession = await createSession(env.DB, adminRow.id, 30 * 60 * 1000);
            return jsonResponse(200, {
              ok: true,
              adminToken: tempSession.token,
              expiresAt: tempSession.expiresAt,
              adminUser: {
                id: adminRow.id,
                username: adminRow.username,
                displayName: adminRow.display_name || 'Super Tecnico',
                role: 'SUPERADMIN'
              }
            });
          }

          if (user.role !== 'SUPERADMIN') {
            return jsonResponse(403, { error: 'Accesso riservato al Super Tecnico.' });
          }

          // GET /api/admin/users (users + conversations + full live DB stats)
          if (method === 'GET' && pathname === '/api/admin/users') {
            const now = Date.now();
            const usersRes = await env.DB.prepare(`
              SELECT
                u.id, u.username, u.display_name, u.role, u.last_seen_at, u.created_at,
                (u.encrypted_key_vault IS NOT NULL) AS has_key_vault,
                (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS active_sessions,
                (SELECT COUNT(*) FROM push_subscriptions p WHERE p.user_id = u.id) AS push_devices
              FROM users u
              ORDER BY CASE WHEN u.role = 'SUPERADMIN' THEN 0 ELSE 1 END, u.created_at DESC
            `).bind(now).all();
            const convsRes = await env.DB.prepare(`
              SELECT
                c.id, c.updated_at, c.created_at,
                ua.username AS user_a_username, ua.display_name AS user_a_name,
                ub.username AS user_b_username, ub.display_name AS user_b_name,
                (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS msg_count
              FROM conversations c
              JOIN users ua ON ua.id = c.user_a_id
              JOIN users ub ON ub.id = c.user_b_id
              ORDER BY c.updated_at DESC
              LIMIT 50
            `).all();
            const msgCnt = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM messages').first();
            const attStats = await env.DB.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM attachments WHERE purged_at IS NULL').first();
            const pushCnt = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM push_subscriptions').first();

            return jsonResponse(200, {
              users: (usersRes.results || []).map((r) => ({
                id: r.id,
                username: r.username,
                displayName: r.display_name,
                role: r.role || 'USER',
                lastSeenAt: r.last_seen_at || null,
                createdAt: r.created_at,
                hasKeyVault: Boolean(r.has_key_vault),
                activeSessions: Number(r.active_sessions || 0),
                pushDevices: Number(r.push_devices || 0)
              })),
              conversations: (convsRes.results || []).map((c) => ({
                id: c.id,
                userA: c.user_a_name || c.user_a_username,
                userB: c.user_b_name || c.user_b_username,
                messageCount: Number(c.msg_count || 0),
                updatedAt: c.updated_at
              })),
              stats: {
                totalUsers: (usersRes.results || []).length,
                totalConversations: (convsRes.results || []).length,
                totalMessages: Number(msgCnt?.cnt || 0),
                totalAttachments: Number(attStats?.cnt || 0),
                totalAttachmentBytes: Number(attStats?.bytes || 0),
                totalPushDevices: Number(pushCnt?.cnt || 0)
              }
            });
          }

          // POST /api/admin/conversations/:id/clear
          const adminClearConv = pathname.match(/^\/api\/admin\/conversations\/([^/]+)\/clear$/);
          if (method === 'POST' && adminClearConv) {
            const convId = decodeURIComponent(adminClearConv[1]);
            const conv = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(convId).first();
            if (!conv) return jsonResponse(404, { error: 'Conversazione non trovata.' });
            if (env.ATTACHMENTS) {
              const atts = await env.DB.prepare('SELECT stored_name FROM attachments WHERE conversation_id = ?').bind(convId).all();
              for (const row of (atts.results || [])) {
                if (row.stored_name) await env.ATTACHMENTS.delete(row.stored_name).catch(() => {});
              }
            }
            await env.DB.prepare('DELETE FROM messages WHERE conversation_id = ?').bind(convId).run();
            await env.DB.prepare('DELETE FROM attachments WHERE conversation_id = ?').bind(convId).run();
            await env.DB.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').bind(Date.now(), convId).run();
            try {
              const stub = env.REALTIME.getByName('flux-global-hub');
              await stub.notifyConversationEvent('conversation:cleared', convId, [conv.user_a_id, conv.user_b_id], {});
            } catch { /* non-blocking */ }
            return jsonResponse(200, { ok: true });
          }

          // DELETE /api/admin/conversations/:id
          const adminDelConv = pathname.match(/^\/api\/admin\/conversations\/([^/]+)$/);
          if (method === 'DELETE' && adminDelConv) {
            const convId = decodeURIComponent(adminDelConv[1]);
            const conv = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(convId).first();
            if (!conv) return jsonResponse(404, { error: 'Conversazione non trovata.' });
            if (env.ATTACHMENTS) {
              const atts = await env.DB.prepare('SELECT stored_name FROM attachments WHERE conversation_id = ?').bind(convId).all();
              for (const row of (atts.results || [])) {
                if (row.stored_name) await env.ATTACHMENTS.delete(row.stored_name).catch(() => {});
              }
            }
            await env.DB.prepare('DELETE FROM messages WHERE conversation_id = ?').bind(convId).run();
            await env.DB.prepare('DELETE FROM attachments WHERE conversation_id = ?').bind(convId).run();
            await env.DB.prepare('DELETE FROM conversations WHERE id = ?').bind(convId).run();
            try {
              const stub = env.REALTIME.getByName('flux-global-hub');
              await stub.notifyConversationEvent('conversation:deleted', convId, [conv.user_a_id, conv.user_b_id], { removeContact: false });
            } catch { /* non-blocking */ }
            return jsonResponse(200, { ok: true });
          }

          // POST /api/admin/users/:id/reset-password
          const resetPwMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/reset-password$/);
          if (method === 'POST' && resetPwMatch) {
            const targetId = decodeURIComponent(resetPwMatch[1]);
            const body = await readJson(request);
            const newPassword = String(body?.newPassword || '');
            if (newPassword.length < 8) {
              return jsonResponse(400, { error: 'La nuova password deve avere almeno 8 caratteri.' });
            }
            const target = await env.DB.prepare('SELECT id, username FROM users WHERE id = ?').bind(targetId).first();
            if (!target) return jsonResponse(404, { error: 'Utente non trovato.' });

            const { salt, hash } = await hashPassword(newPassword);
            await env.DB.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?')
              .bind(hash, salt, targetId).run();
            await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetId).run();
            return jsonResponse(200, { ok: true, username: target.username });
          }

          // POST /api/admin/users/:id/revoke-sessions
          const revokeSessMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/revoke-sessions$/);
          if (method === 'POST' && revokeSessMatch) {
            const targetId = decodeURIComponent(revokeSessMatch[1]);
            if (targetId === user.id) {
              return jsonResponse(400, { error: 'Usa il pulsante Esci per chiudere la tua sessione attuale.' });
            }
            const res = await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetId).run();
            return jsonResponse(200, { ok: true, revoked: Number(res.meta?.changes || 0) });
          }

          // DELETE /api/admin/users/:id
          const delUserMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
          if (method === 'DELETE' && delUserMatch) {
            const targetId = decodeURIComponent(delUserMatch[1]);
            if (targetId === user.id) {
              return jsonResponse(400, { error: 'Non puoi eliminare il tuo stesso account Super Tecnico.' });
            }
            const target = await env.DB.prepare('SELECT id, role FROM users WHERE id = ?').bind(targetId).first();
            if (!target) return jsonResponse(404, { error: 'Utente non trovato.' });
            if (target.role === 'SUPERADMIN') {
              const cnt = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'SUPERADMIN'").first();
              if (Number(cnt?.cnt || 0) <= 1) {
                return jsonResponse(400, { error: 'Impossibile eliminare l\'ultimo account Super Tecnico.' });
              }
            }
            if (env.ATTACHMENTS) {
              const attRows = await env.DB.prepare(`
                SELECT a.stored_name FROM attachments a
                JOIN conversations c ON c.id = a.conversation_id
                WHERE c.user_a_id = ? OR c.user_b_id = ?
              `).bind(targetId, targetId).all();
              for (const row of (attRows.results || [])) {
                if (row.stored_name) await env.ATTACHMENTS.delete(row.stored_name).catch(() => {});
              }
            }
            await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(targetId).run();
            return jsonResponse(200, { ok: true });
          }

          // POST /api/admin/rotate-password (rotate own SUPERADMIN password, keep current session)
          if (method === 'POST' && pathname === '/api/admin/rotate-password') {
            const body = await readJson(request);
            const currentPassword = String(body?.currentPassword || '');
            const newPassword = String(body?.newPassword || '');
            if (newPassword.length < 8) {
              return jsonResponse(400, { error: 'La nuova Super Password deve avere almeno 8 caratteri.' });
            }
            const ok = await verifyPassword(currentPassword, user.password_salt, user.password_hash);
            if (!ok) {
              return jsonResponse(401, { error: 'Password attuale non corretta.' });
            }
            const { salt, hash } = await hashPassword(newPassword);
            await env.DB.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?')
              .bind(hash, salt, user.id).run();
            const currentTokenHash = await sha256Hex(token);
            await env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?')
              .bind(user.id, currentTokenHash).run();
            return jsonResponse(200, { ok: true });
          }

          // POST /api/admin/storage/purge-expired (manual server media TTL purge)
          if (method === 'POST' && pathname === '/api/admin/storage/purge-expired') {
            const body = await readJson(request) || {};
            const days = body.days !== undefined ? Number(body.days) : Number(env.MEDIA_TTL_DAYS || DEFAULT_MEDIA_TTL_DAYS);
            const result = await purgeExpiredAttachments(env, days);
            return jsonResponse(200, { ok: true, ...result });
          }

          // POST /api/admin/invites/custom (create custom & optionally multi-use invite)
          if (method === 'POST' && pathname === '/api/admin/invites/custom') {
            const body = await readJson(request) || {};
            const rawCode = String(body.code || '').trim().toUpperCase();
            const normalized = normalizeInviteCode(rawCode);
            if (normalized.length < 8 || normalized.length > 24) {
              return jsonResponse(400, { error: 'Il codice personalizzato deve contenere tra 8 e 24 caratteri alfanumerici (es. FLUX-0000-0000-0000).' });
            }
            const canonicalCode = rawCode.startsWith('FLUX-')
              ? rawCode
              : `FLUX-${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}${normalized.length > 12 ? '-' + normalized.slice(12) : ''}`;
            const codeHash = await sha256Hex(`flux-invite:${normalized}`);
            const reusable = body.reusable !== false ? 1 : 0;
            const label = String(body.label || (reusable ? 'Invito Super Tecnico (multi-uso)' : 'Invito Super Tecnico')).trim().slice(0, 48);
            const ttlHours = Math.min(Math.max(Number(body.ttlHours || 87600), 1), 87600); // up to 10 years
            const now = Date.now();
            const expiresAt = now + ttlHours * 60 * 60 * 1000;
            const id = crypto.randomUUID();

            // Replace any previous invite with the same code hash owned by this SUPERADMIN
            await env.DB.prepare('DELETE FROM invites WHERE code_hash = ? AND creator_id = ?').bind(codeHash, user.id).run();
            try {
              await env.DB.prepare(`
                INSERT INTO invites (id, code_hash, creator_id, label, expires_at, reusable, use_count, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 0, ?)
              `).bind(id, codeHash, user.id, label, expiresAt, reusable, now).run();
            } catch {
              return jsonResponse(409, { error: 'Questo codice invito è già registrato da un altro utente.' });
            }

            return jsonResponse(201, {
              invite: {
                id,
                code: canonicalCode,
                label,
                reusable: Boolean(reusable),
                status: 'active',
                expiresAt,
                createdAt: now
              }
            });
          }

          return jsonResponse(404, { error: 'Admin endpoint not found.' });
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
