import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkAuthRateLimit,
  createSession,
  deleteSession,
  extractBearerToken,
  getUserByToken,
  hashPassword,
  hashToken,
  pickAvatarColor,
  verifyPassword
} from './auth.js';
import {
  areContacts,
  formatMessage,
  formatPublicUser,
  getRelatedPeerIds,
  initDatabase,
  MESSAGE_SELECT_SQL
} from './db.js';
import {
  handleAttachmentDownload,
  handleUploadStream,
  isConversationMember
} from './uploads.js';
import { createPushService, initLocalVapidConfig } from './push.js';
import { createRealtimeHub } from './ws-server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const APP_VERSION = '0.16.0';
const DEFAULT_MEDIA_TTL_DAYS = 30;
const MAX_ACTIVE_INVITES = 10;
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

function generateInviteCode() {
  const bytes = crypto.randomBytes(12);
  let raw = '';
  for (let i = 0; i < 12; i++) {
    raw += INVITE_ALPHABET[bytes[i] % INVITE_ALPHABET.length];
  }
  return `FLUX-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function normalizeInviteCode(input) {
  return String(input || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^FLUX/, '');
}

function isValidVaultObject(vault) {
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

function validateAvatarDataUrl(value) {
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

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject({ status: 413, message: 'JSON body too large.' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject({ status: 400, message: 'Invalid JSON payload.' });
      }
    });
    req.on('error', () => reject({ status: 400, message: 'Request stream error.' }));
  });
}

function serveStaticFile(req, res, pathname) {
  let cleanPath = pathname === '/' ? '/index.html' : pathname;
  try {
    cleanPath = decodeURIComponent(cleanPath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const resolved = path.normalize(path.join(PUBLIC_DIR, cleanPath));
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    if (!path.extname(cleanPath) && !cleanPath.startsWith('/api/')) {
      const fallback = path.join(PUBLIC_DIR, 'index.html');
      if (fs.existsSync(fallback)) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        fs.createReadStream(fallback).pipe(res);
        return;
      }
    }
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  const ext = path.extname(resolved).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const isNoCache = cleanPath === '/index.html' || cleanPath === '/sw.js' || cleanPath === '/manifest.json';

  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': isNoCache ? 'no-cache, no-store, must-revalidate' : 'public, max-age=3600',
    'X-Content-Type-Options': 'nosniff'
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(resolved).pipe(res);
}

export function createFluxServer(options = {}) {
  const dbPath = options.dbPath || process.env.FLUX_DB_PATH || path.join(ROOT, 'server', 'data', 'flux.db');
  const uploadDir = options.uploadDir || process.env.FLUX_UPLOAD_DIR || path.join(ROOT, 'server', 'uploads');
  const maxUploadBytes = options.maxUploadBytes || Number(process.env.FLUX_MAX_UPLOAD_BYTES || 50 * 1024 * 1024);

  const db = initDatabase(dbPath);
  const vapidPromise = initLocalVapidConfig(path.dirname(dbPath));
  const pushService = createPushService(db, vapidPromise);
  const allowLocalPushEndpoints = Boolean(options.allowLocalPushEndpoints);
  const hub = createRealtimeHub(db, pushService);
  const startedAt = Date.now();

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const method = req.method || 'GET';

    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');

    try {
      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          version: APP_VERSION,
          pushEnabled: true,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000)
        });
        return;
      }

      // Auth: Register
      if (method === 'POST' && pathname === '/api/auth/register') {
        if (!checkAuthRateLimit(req.socket.remoteAddress)) {
          sendJson(res, 429, { error: 'Too many authentication attempts. Try again shortly.' });
          return;
        }
        const body = await readJsonBody(req);
        const username = String(body.username || '').trim().toLowerCase();
        const displayName = String(body.displayName || username).trim().slice(0, 48);
        const password = String(body.password || '');
        const publicKeyJwk = body.publicKeyJwk ? JSON.stringify(body.publicKeyJwk) : null;
        const keyFingerprint = body.keyFingerprint ? String(body.keyFingerprint).slice(0, 128) : null;
        const encryptedKeyVault = isValidVaultObject(body.encryptedKeyVault)
          ? JSON.stringify(body.encryptedKeyVault)
          : null;

        if (!/^[a-z0-9_.-]{3,32}$/.test(username)) {
          sendJson(res, 400, { error: 'Username must be 3-32 characters (letters, numbers, _, ., -).' });
          return;
        }
        if (password.length < 6) {
          sendJson(res, 400, { error: 'Password must be at least 6 characters long.' });
          return;
        }

        const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
        if (existing) {
          sendJson(res, 409, { error: 'This username is already taken.' });
          return;
        }

        const id = crypto.randomUUID();
        const now = Date.now();
        const { hash, salt } = hashPassword(password);
        const avatarColor = pickAvatarColor(username);

        db.prepare(`
          INSERT INTO users (
            id, username, display_name, password_hash, password_salt,
            avatar_color, status_text, public_key_jwk, key_fingerprint,
            encrypted_key_vault, last_seen_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, username, displayName || username, hash, salt,
          avatarColor, 'Available', publicKeyJwk, keyFingerprint,
          encryptedKeyVault, now, now
        );

        const session = createSession(db, id);
        const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
        sendJson(res, 201, {
          token: session.token,
          expiresAt: session.expiresAt,
          user: formatPublicUser(userRow, new Set([id]), { includePrivateVault: true })
        });
        return;
      }

      // Auth: Login
      if (method === 'POST' && pathname === '/api/auth/login') {
        if (!checkAuthRateLimit(req.socket.remoteAddress)) {
          sendJson(res, 429, { error: 'Too many authentication attempts. Try again shortly.' });
          return;
        }
        const body = await readJsonBody(req);
        const username = String(body.username || '').trim().toLowerCase();
        const password = String(body.password || '');

        const userRow = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
        if (!userRow || !verifyPassword(password, userRow.password_salt, userRow.password_hash)) {
          sendJson(res, 401, { error: 'Invalid username or password.' });
          return;
        }

        // Only initialize public key if account had none yet
        if (body.publicKeyJwk && !userRow.public_key_jwk) {
          const vaultStr = isValidVaultObject(body.encryptedKeyVault)
            ? JSON.stringify(body.encryptedKeyVault)
            : null;
          db.prepare(
            'UPDATE users SET public_key_jwk = ?, key_fingerprint = ?, encrypted_key_vault = COALESCE(encrypted_key_vault, ?) WHERE id = ?'
          ).run(
            JSON.stringify(body.publicKeyJwk),
            body.keyFingerprint ? String(body.keyFingerprint).slice(0, 128) : null,
            vaultStr,
            userRow.id
          );
        }

        const session = createSession(db, userRow.id);
        const refreshed = db.prepare('SELECT * FROM users WHERE id = ?').get(userRow.id);
        sendJson(res, 200, {
          token: session.token,
          expiresAt: session.expiresAt,
          user: formatPublicUser(refreshed, new Set([userRow.id]), { includePrivateVault: true })
        });
        return;
      }

      // Auth: Logout
      if (method === 'POST' && pathname === '/api/auth/logout') {
        const token = extractBearerToken(req, parsedUrl);
        deleteSession(db, token);
        sendJson(res, 200, { ok: true });
        return;
      }

      // Authenticated API guard
      if (pathname.startsWith('/api/')) {
        const token = extractBearerToken(req, parsedUrl);
        const user = getUserByToken(db, token);
        if (!user) {
          sendJson(res, 401, { error: 'Authentication required or session expired.' });
          return;
        }

        // GET /api/me
        if (method === 'GET' && pathname === '/api/me') {
          sendJson(res, 200, {
            user: formatPublicUser(user, new Set([user.id]), { includePrivateVault: true })
          });
          return;
        }

        // PATCH /api/me
        if (method === 'PATCH' && pathname === '/api/me') {
          const body = await readJsonBody(req);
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
            if (!check.ok) {
              sendJson(res, 400, { error: check.error });
              return;
            }
            avatarUrl = check.value;
          }

          db.prepare(
            'UPDATE users SET display_name = ?, status_text = ?, avatar_color = ?, avatar_url = ? WHERE id = ?'
          ).run(displayName, statusText, avatarColor, avatarUrl, user.id);

          const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
          hub.notifyProfileUpdated(user.id, formatPublicUser(updated, new Set([user.id])));
          sendJson(res, 200, {
            user: formatPublicUser(updated, new Set([user.id]), { includePrivateVault: true })
          });
          return;
        }

        // PUT /api/me/public-key (protected against accidental overwrite)
        if (method === 'PUT' && pathname === '/api/me/public-key') {
          const body = await readJsonBody(req);
          if (!body.publicKeyJwk || typeof body.publicKeyJwk !== 'object') {
            sendJson(res, 400, { error: 'Valid publicKeyJwk object is required.' });
            return;
          }
          const fp = body.keyFingerprint ? String(body.keyFingerprint).slice(0, 128) : null;
          if (user.public_key_jwk && user.key_fingerprint && fp !== user.key_fingerprint && !body.force) {
            sendJson(res, 409, {
              error: 'A public key already exists for this account. Unlock your Key Vault instead of overwriting it.'
            });
            return;
          }
          const vaultStr = isValidVaultObject(body.encryptedKeyVault)
            ? JSON.stringify(body.encryptedKeyVault)
            : user.encrypted_key_vault;
          db.prepare(
            'UPDATE users SET public_key_jwk = ?, key_fingerprint = ?, encrypted_key_vault = ? WHERE id = ?'
          ).run(JSON.stringify(body.publicKeyJwk), fp, vaultStr, user.id);
          const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
          sendJson(res, 200, {
            user: formatPublicUser(updated, new Set([user.id]), { includePrivateVault: true })
          });
          return;
        }

        // PUT /api/me/key-vault
        if (method === 'PUT' && pathname === '/api/me/key-vault') {
          const body = await readJsonBody(req);
          if (!isValidVaultObject(body.encryptedKeyVault)) {
            sendJson(res, 400, { error: 'Valid encryptedKeyVault payload is required.' });
            return;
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
            sendJson(res, 409, {
              error: 'Vault fingerprint does not match the account public key. Pass forceRotate to replace keys.'
            });
            return;
          }

          db.prepare(
            'UPDATE users SET encrypted_key_vault = ?, public_key_jwk = ?, key_fingerprint = ? WHERE id = ?'
          ).run(JSON.stringify(vault), nextPubJwk, nextFp, user.id);

          const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
          sendJson(res, 200, {
            user: formatPublicUser(updated, new Set([user.id]), { includePrivateVault: true })
          });
          return;
        }

        // GET /api/push/vapid-public-key
        if (method === 'GET' && pathname === '/api/push/vapid-public-key') {
          const publicKey = await pushService.getPublicKey();
          sendJson(res, 200, { configured: true, publicKey });
          return;
        }

        // GET /api/push/status
        if (method === 'GET' && pathname === '/api/push/status') {
          const row = db.prepare(
            'SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE user_id = ?'
          ).get(user.id);
          sendJson(res, 200, { configured: true, deviceCount: Number(row?.cnt || 0) });
          return;
        }

        // POST /api/push/subscribe
        if (method === 'POST' && pathname === '/api/push/subscribe') {
          const body = await readJsonBody(req);
          const endpoint = String(body.endpoint || '').trim();
          const p256dh = String(body.keys?.p256dh || '').trim();
          const auth = String(body.keys?.auth || '').trim();
          const userAgent = String(body.userAgent || req.headers['user-agent'] || '').slice(0, 200);

          let parsedEndpoint;
          try {
            parsedEndpoint = new URL(endpoint);
          } catch {
            sendJson(res, 400, { error: 'Endpoint push non valido.' });
            return;
          }
          const isLocalTest = allowLocalPushEndpoints && (parsedEndpoint.hostname === '127.0.0.1' || parsedEndpoint.hostname === 'localhost');
          if ((parsedEndpoint.protocol !== 'https:' && !isLocalTest) || endpoint.length > 1024) {
            sendJson(res, 400, { error: 'Endpoint push deve usare HTTPS.' });
            return;
          }
          if (!p256dh || !auth || p256dh.length > 256 || auth.length > 256) {
            sendJson(res, 400, { error: 'Chiavi subscription push mancanti o non valide.' });
            return;
          }

          const now = Date.now();
          const existing = db.prepare(
            'SELECT id FROM push_subscriptions WHERE endpoint = ?'
          ).get(endpoint);
          if (existing) {
            db.prepare(`
              UPDATE push_subscriptions
              SET user_id = ?, p256dh = ?, auth = ?, user_agent = ?, updated_at = ?
              WHERE id = ?
            `).run(user.id, p256dh, auth, userAgent, now, existing.id);
          } else {
            db.prepare(`
              INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(crypto.randomUUID(), user.id, endpoint, p256dh, auth, userAgent, now, now);
          }

          const countRow = db.prepare(
            'SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE user_id = ?'
          ).get(user.id);
          sendJson(res, 200, { ok: true, deviceCount: Number(countRow?.cnt || 0) });
          return;
        }

        // POST /api/push/unsubscribe
        if (method === 'POST' && pathname === '/api/push/unsubscribe') {
          const body = await readJsonBody(req);
          const endpoint = String(body.endpoint || '').trim();
          if (endpoint) {
            db.prepare(
              'DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?'
            ).run(user.id, endpoint);
          } else if (body.all === true) {
            db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(user.id);
          }
          const countRow = db.prepare(
            'SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE user_id = ?'
          ).get(user.id);
          sendJson(res, 200, { ok: true, deviceCount: Number(countRow?.cnt || 0) });
          return;
        }

        // POST /api/push/test
        if (method === 'POST' && pathname === '/api/push/test') {
          const result = await pushService.sendStealthPushToUser(user.id);
          sendJson(res, 200, result);
          return;
        }

        // GET /api/contacts (strictly scoped to connected contacts only; NO public user list)
        if (method === 'GET' && pathname === '/api/contacts') {
          const peerIds = Array.from(getRelatedPeerIds(db, user.id));
          if (peerIds.length === 0) {
            sendJson(res, 200, { contacts: [] });
            return;
          }
          const onlineSet = new Set(hub.getOnlineUserIdsForPeers(peerIds));
          const placeholders = peerIds.map(() => '?').join(',');
          const rows = db.prepare(`
            SELECT * FROM users WHERE id IN (${placeholders}) ORDER BY display_name ASC
          `).all(...peerIds);
          sendJson(res, 200, {
            contacts: rows.map((r) => formatPublicUser(r, onlineSet))
          });
          return;
        }

        // GET /api/invites
        if (method === 'GET' && pathname === '/api/invites') {
          const now = Date.now();
          const rows = db.prepare(`
            SELECT id, label, expires_at, used_at, revoked_at, reusable, use_count, created_at
            FROM invites
            WHERE creator_id = ?
            ORDER BY created_at DESC
            LIMIT 20
          `).all(user.id);

          const invites = rows.map((r) => {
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
          sendJson(res, 200, { invites });
          return;
        }

        // POST /api/invites
        if (method === 'POST' && pathname === '/api/invites') {
          const body = await readJsonBody(req);
          const now = Date.now();
          const activeRow = db.prepare(`
            SELECT COUNT(*) AS cnt FROM invites
            WHERE creator_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
          `).get(user.id, now);

          if (Number(activeRow?.cnt || 0) >= MAX_ACTIVE_INVITES) {
            sendJson(res, 429, {
              error: `Hai raggiunto il limite di ${MAX_ACTIVE_INVITES} inviti attivi. Revoca un invito esistente prima di crearne uno nuovo.`
            });
            return;
          }

          const ttlHours = Math.min(Math.max(Number(body.ttlHours || 24), 1), 168);
          const label = String(body.label || '').trim().slice(0, 48);
          const code = generateInviteCode();
          const normalized = normalizeInviteCode(code);
          const codeHash = hashToken(`flux-invite:${normalized}`);
          const id = crypto.randomUUID();
          const expiresAt = now + ttlHours * 60 * 60 * 1000;

          db.prepare(`
            INSERT INTO invites (id, code_hash, creator_id, label, expires_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(id, codeHash, user.id, label, expiresAt, now);

          sendJson(res, 201, {
            invite: {
              id,
              code,
              label,
              status: 'active',
              expiresAt,
              createdAt: now
            }
          });
          return;
        }

        // DELETE /api/invites/:id
        const invDelMatch = pathname.match(/^\/api\/invites\/([^/]+)$/);
        if (method === 'DELETE' && invDelMatch) {
          const inviteId = decodeURIComponent(invDelMatch[1]);
          const now = Date.now();
          const info = db.prepare(`
            UPDATE invites SET revoked_at = ?
            WHERE id = ? AND creator_id = ? AND revoked_at IS NULL AND (used_at IS NULL OR reusable = 1)
          `).run(now, inviteId, user.id);

          if (!info.changes) {
            sendJson(res, 404, { error: 'Invito non trovato o già utilizzato/revocato.' });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        // POST /api/invites/redeem
        if (method === 'POST' && pathname === '/api/invites/redeem') {
          if (!checkAuthRateLimit(req.socket.remoteAddress)) {
            sendJson(res, 429, { error: 'Troppi tentativi. Riprova tra un minuto.' });
            return;
          }
          const body = await readJsonBody(req);
          const normalized = normalizeInviteCode(body.code);
          if (normalized.length < 8) {
            sendJson(res, 400, { error: 'Formato codice invito non valido.' });
            return;
          }

          const codeHash = hashToken(`flux-invite:${normalized}`);
          const invite = db.prepare('SELECT * FROM invites WHERE code_hash = ?').get(codeHash);
          const now = Date.now();
          const isReusable = Boolean(invite?.reusable);

          if (!invite || invite.revoked_at || (!isReusable && invite.used_at) || invite.expires_at <= now) {
            sendJson(res, 404, { error: 'Codice invito non valido, già utilizzato o scaduto.' });
            return;
          }

          if (invite.creator_id === user.id) {
            sendJson(res, 400, { error: 'Non puoi riscattare un codice invito generato da te.' });
            return;
          }

          const peerRow = db.prepare('SELECT * FROM users WHERE id = ?').get(invite.creator_id);
          if (!peerRow) {
            sendJson(res, 404, { error: 'Account creatore non più disponibile.' });
            return;
          }

          if (isReusable && peerRow.role === 'SUPERADMIN') {
            sendJson(res, 200, {
              requiresSuperAuth: true,
              adminUsername: peerRow.username,
              adminDisplayName: peerRow.display_name || 'Super Tecnico'
            });
            return;
          }

          if (isReusable) {
            db.prepare(`
              UPDATE invites SET used_by = ?, used_at = ?, use_count = COALESCE(use_count, 0) + 1
              WHERE id = ? AND revoked_at IS NULL AND expires_at > ?
            `).run(user.id, now, invite.id, now);
          } else {
            const claim = db.prepare(`
              UPDATE invites SET used_by = ?, used_at = ?, use_count = 1
              WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
            `).run(user.id, now, invite.id, now);

            if (!claim.changes) {
              sendJson(res, 409, { error: 'Questo codice invito è già stato utilizzato.' });
              return;
            }
          }

          const [userA, userB] = [user.id, peerRow.id].sort();
          db.prepare(
            'INSERT OR IGNORE INTO contacts (user_a_id, user_b_id, created_at) VALUES (?, ?, ?)'
          ).run(userA, userB, now);

          let conv = db.prepare(
            'SELECT * FROM conversations WHERE user_a_id = ? AND user_b_id = ?'
          ).get(userA, userB);

          if (!conv) {
            const convId = crypto.randomUUID();
            db.prepare(
              'INSERT INTO conversations (id, user_a_id, user_b_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
            ).run(convId, userA, userB, now, now);
            conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(convId);
          }

          hub.notifyContactAdded(peerRow.id, user.id, conv.id);

          const onlineSet = new Set(hub.getOnlineUserIdsForPeers([peerRow.id]));
          const lastMsgRow = db.prepare(`
            ${MESSAGE_SELECT_SQL}
            WHERE m.conversation_id = ?
            ORDER BY m.created_at DESC
            LIMIT 1
          `).get(conv.id);
          const unreadRow = db.prepare(`
            SELECT COUNT(*) AS cnt FROM messages
            WHERE conversation_id = ? AND recipient_id = ? AND status != 'read'
          `).get(conv.id, user.id);

          sendJson(res, 200, {
            conversation: {
              id: conv.id,
              createdAt: conv.created_at,
              updatedAt: conv.updated_at,
              peer: formatPublicUser(peerRow, onlineSet),
              lastMessage: formatMessage(lastMsgRow),
              unreadCount: Number(unreadRow?.cnt || 0)
            }
          });
          return;
        }

        // GET /api/conversations
        if (method === 'GET' && pathname === '/api/conversations') {
          const convs = db.prepare(`
            SELECT * FROM conversations
            WHERE user_a_id = ? OR user_b_id = ?
            ORDER BY updated_at DESC
          `).all(user.id, user.id);

          const peerIds = convs.map((c) => (c.user_a_id === user.id ? c.user_b_id : c.user_a_id));
          const onlineSet = new Set(hub.getOnlineUserIdsForPeers(peerIds));

          const result = convs.map((c) => {
            const peerId = c.user_a_id === user.id ? c.user_b_id : c.user_a_id;
            const peerRow = db.prepare('SELECT * FROM users WHERE id = ?').get(peerId);
            const lastMsgRow = db.prepare(`
              ${MESSAGE_SELECT_SQL}
              WHERE m.conversation_id = ?
              ORDER BY m.created_at DESC
              LIMIT 1
            `).get(c.id);
            const unreadRow = db.prepare(`
              SELECT COUNT(*) AS cnt
              FROM messages
              WHERE conversation_id = ? AND recipient_id = ? AND status != 'read'
            `).get(c.id, user.id);

            return {
              id: c.id,
              createdAt: c.created_at,
              updatedAt: c.updated_at,
              peer: formatPublicUser(peerRow, onlineSet),
              lastMessage: formatMessage(lastMsgRow),
              unreadCount: Number(unreadRow?.cnt || 0)
            };
          });

          sendJson(res, 200, { conversations: result });
          return;
        }

        // POST /api/conversations (restricted strictly to existing contacts)
        if (method === 'POST' && pathname === '/api/conversations') {
          const body = await readJsonBody(req);
          const peerUserId = String(body.peerUserId || '').trim();
          if (!peerUserId || peerUserId === user.id) {
            sendJson(res, 400, { error: 'Valid peerUserId is required.' });
            return;
          }
          if (!areContacts(db, user.id, peerUserId)) {
            sendJson(res, 403, { error: 'Collegamento non autorizzato: riscatta prima un codice invito.' });
            return;
          }
          const peerRow = db.prepare('SELECT * FROM users WHERE id = ?').get(peerUserId);
          if (!peerRow) {
            sendJson(res, 404, { error: 'User not found.' });
            return;
          }

          const [userA, userB] = [user.id, peerUserId].sort();
          let conv = db.prepare(
            'SELECT * FROM conversations WHERE user_a_id = ? AND user_b_id = ?'
          ).get(userA, userB);

          if (!conv) {
            const convId = crypto.randomUUID();
            const now = Date.now();
            db.prepare(
              'INSERT INTO conversations (id, user_a_id, user_b_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
            ).run(convId, userA, userB, now, now);
            conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(convId);
          }

          const onlineSet = new Set(hub.getOnlineUserIdsForPeers([peerUserId]));
          const lastMsgRow = db.prepare(`
            ${MESSAGE_SELECT_SQL}
            WHERE m.conversation_id = ?
            ORDER BY m.created_at DESC
            LIMIT 1
          `).get(conv.id);

          const unreadRow = db.prepare(`
            SELECT COUNT(*) AS cnt
            FROM messages
            WHERE conversation_id = ? AND recipient_id = ? AND status != 'read'
          `).get(conv.id, user.id);

          sendJson(res, 200, {
            conversation: {
              id: conv.id,
              createdAt: conv.created_at,
              updatedAt: conv.updated_at,
              peer: formatPublicUser(peerRow, onlineSet),
              lastMessage: formatMessage(lastMsgRow),
              unreadCount: Number(unreadRow?.cnt || 0)
            }
          });
          return;
        }

        // GET /api/conversations/:id/messages
        const msgMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/messages$/);
        if (method === 'GET' && msgMatch) {
          const conversationId = decodeURIComponent(msgMatch[1]);
          const conv = isConversationMember(db, conversationId, user.id);
          if (!conv) {
            sendJson(res, 403, { error: 'Forbidden.' });
            return;
          }
          const limit = Math.min(Math.max(Number(parsedUrl.searchParams.get('limit') || 60), 1), 200);
          const before = Number(parsedUrl.searchParams.get('before') || 0);

          let rows;
          if (before > 0) {
            rows = db.prepare(`
              ${MESSAGE_SELECT_SQL}
              WHERE m.conversation_id = ? AND m.created_at < ?
              ORDER BY m.created_at DESC
              LIMIT ?
            `).all(conversationId, before, limit);
          } else {
            rows = db.prepare(`
              ${MESSAGE_SELECT_SQL}
              WHERE m.conversation_id = ?
              ORDER BY m.created_at DESC
              LIMIT ?
            `).all(conversationId, limit);
          }
          rows.reverse();
          sendJson(res, 200, { messages: rows.map(formatMessage) });
          return;
        }

        // POST /api/conversations/:id/clear
        const clearMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/clear$/);
        if (method === 'POST' && clearMatch) {
          const conversationId = decodeURIComponent(clearMatch[1]);
          const conv = isConversationMember(db, conversationId, user.id);
          if (!conv) {
            sendJson(res, 403, { error: 'Forbidden.' });
            return;
          }
          const attRows = db.prepare('SELECT stored_name FROM attachments WHERE conversation_id = ?').all(conversationId);
          for (const a of attRows) {
            const p = path.join(uploadDir, path.basename(a.stored_name));
            if (fs.existsSync(p)) {
              fs.unlink(p, () => {});
            }
          }
          db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(conversationId);
          db.prepare('DELETE FROM attachments WHERE conversation_id = ?').run(conversationId);
          hub.notifyConversationEvent('conversation:cleared', conversationId, [conv.user_a_id, conv.user_b_id]);
          sendJson(res, 200, { ok: true, conversationId });
          return;
        }

        // DELETE /api/conversations/:id (?removeContact=true)
        const convDelMatch = pathname.match(/^\/api\/conversations\/([^/]+)$/);
        if (method === 'DELETE' && convDelMatch) {
          const conversationId = decodeURIComponent(convDelMatch[1]);
          const conv = isConversationMember(db, conversationId, user.id);
          if (!conv) {
            sendJson(res, 403, { error: 'Forbidden.' });
            return;
          }
          const removeContact = parsedUrl.searchParams.get('removeContact') === 'true';
          const attRows = db.prepare('SELECT stored_name FROM attachments WHERE conversation_id = ?').all(conversationId);
          for (const a of attRows) {
            const p = path.join(uploadDir, path.basename(a.stored_name));
            if (fs.existsSync(p)) {
              fs.unlink(p, () => {});
            }
          }
          db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(conversationId);
          db.prepare('DELETE FROM attachments WHERE conversation_id = ?').run(conversationId);
          db.prepare('DELETE FROM conversations WHERE id = ?').run(conversationId);
          if (removeContact) {
            const [userA, userB] = [conv.user_a_id, conv.user_b_id].sort();
            db.prepare('DELETE FROM contacts WHERE user_a_id = ? AND user_b_id = ?').run(userA, userB);
          }
          hub.notifyConversationEvent('conversation:deleted', conversationId, [conv.user_a_id, conv.user_b_id], { removeContact });
          sendJson(res, 200, { ok: true, conversationId, removeContact });
          return;
        }

        // POST /api/attachments (raw binary unencrypted upload)
        if (method === 'POST' && pathname === '/api/attachments') {
          const attachment = await handleUploadStream(req, db, user, uploadDir, maxUploadBytes);
          sendJson(res, 201, { attachment });
          return;
        }

        // GET /api/attachments/:id
        const attMatch = pathname.match(/^\/api\/attachments\/([^/]+)$/);
        if (method === 'GET' && attMatch) {
          const attachmentId = decodeURIComponent(attMatch[1]);
          const mode = parsedUrl.searchParams.get('mode') || 'download';
          handleAttachmentDownload(req, res, db, user, uploadDir, attachmentId, mode);
          return;
        }

        // ==================== SUPERADMIN TECHNICAL ENDPOINTS ====================
        if (pathname.startsWith('/api/admin/')) {
          if (method === 'POST' && pathname === '/api/admin/elevate') {
            const body = await readJsonBody(req);
            const normalized = normalizeInviteCode(body.code);
            const password = String(body.password || '');
            if (normalized.length < 8 || !password) {
              sendJson(res, 400, { error: 'Codice tecnico e Super Password obbligatori.' });
              return;
            }
            const now = Date.now();
            const lockKey = `elevate:${user.id}`;
            const lockRow = db.prepare('SELECT fails, locked_until FROM admin_lockouts WHERE key = ?').get(lockKey);
            if (lockRow && Number(lockRow.locked_until || 0) > now) {
              const mins = Math.max(1, Math.ceil((Number(lockRow.locked_until) - now) / 60000));
              sendJson(res, 429, { error: `Troppi tentativi falliti. Riprova tra ${mins} min.` });
              return;
            }

            const codeHash = hashToken(`flux-invite:${normalized}`);
            const invite = db.prepare(
              'SELECT * FROM invites WHERE code_hash = ? AND reusable = 1 AND revoked_at IS NULL AND expires_at > ?'
            ).get(codeHash, now);
            const adminRow = invite
              ? db.prepare("SELECT * FROM users WHERE id = ? AND role = 'SUPERADMIN'").get(invite.creator_id)
              : null;
            const validPw = adminRow
              ? verifyPassword(password, adminRow.password_salt, adminRow.password_hash)
              : false;

            if (!adminRow || !validPw) {
              const nextFails = Number(lockRow?.fails || 0) + 1;
              const lockedUntil = nextFails >= 5 ? now + 5 * 60 * 1000 : 0;
              db.prepare(`
                INSERT INTO admin_lockouts (key, fails, locked_until, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET fails = ?, locked_until = ?, updated_at = ?
              `).run(lockKey, nextFails, lockedUntil, now, nextFails, lockedUntil, now);
              if (lockedUntil > now) {
                sendJson(res, 429, { error: 'Troppi tentativi falliti: accesso tecnico bloccato per 5 minuti.' });
              } else {
                sendJson(res, 401, { error: `Super Password Tecnica non valida (${5 - nextFails} tentativi rimasti).` });
              }
              return;
            }

            db.prepare('DELETE FROM admin_lockouts WHERE key = ?').run(lockKey);
            db.prepare('UPDATE invites SET used_by = ?, used_at = ?, use_count = COALESCE(use_count, 0) + 1 WHERE id = ?').run(user.id, now, invite.id);
            const tempSession = createSession(db, adminRow.id, 30 * 60 * 1000);
            sendJson(res, 200, {
              ok: true,
              adminToken: tempSession.token,
              expiresAt: tempSession.expiresAt,
              adminUser: { id: adminRow.id, username: adminRow.username, displayName: adminRow.display_name || 'Super Tecnico', role: 'SUPERADMIN' }
            });
            return;
          }

          if (user.role !== 'SUPERADMIN') {
            sendJson(res, 403, { error: 'Accesso riservato al Super Tecnico.' });
            return;
          }

          if (method === 'GET' && pathname === '/api/admin/users') {
            const now = Date.now();
            const rows = db.prepare(`
              SELECT
                u.id, u.username, u.display_name, u.role, u.last_seen_at, u.created_at,
                (u.encrypted_key_vault IS NOT NULL) AS has_key_vault,
                (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS active_sessions,
                (SELECT COUNT(*) FROM push_subscriptions p WHERE p.user_id = u.id) AS push_devices
              FROM users u
              ORDER BY CASE WHEN u.role = 'SUPERADMIN' THEN 0 ELSE 1 END, u.created_at DESC
            `).all(now);
            const convRows = db.prepare(`
              SELECT
                c.id, c.updated_at,
                ua.username AS user_a_username, ua.display_name AS user_a_name,
                ub.username AS user_b_username, ub.display_name AS user_b_name,
                (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS msg_count
              FROM conversations c
              JOIN users ua ON ua.id = c.user_a_id
              JOIN users ub ON ub.id = c.user_b_id
              ORDER BY c.updated_at DESC
              LIMIT 50
            `).all();
            const msgCnt = db.prepare('SELECT COUNT(*) AS cnt FROM messages').get();
            const attStats = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM attachments WHERE purged_at IS NULL').get();
            const pushCnt = db.prepare('SELECT COUNT(*) AS cnt FROM push_subscriptions').get();

            sendJson(res, 200, {
              users: rows.map((r) => ({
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
              conversations: convRows.map((c) => ({
                id: c.id,
                userA: c.user_a_name || c.user_a_username,
                userB: c.user_b_name || c.user_b_username,
                messageCount: Number(c.msg_count || 0),
                updatedAt: c.updated_at
              })),
              stats: {
                totalUsers: rows.length,
                totalConversations: convRows.length,
                totalMessages: Number(msgCnt?.cnt || 0),
                totalAttachments: Number(attStats?.cnt || 0),
                totalAttachmentBytes: Number(attStats?.bytes || 0),
                totalPushDevices: Number(pushCnt?.cnt || 0)
              }
            });
            return;
          }

          const adminClearConv = pathname.match(/^\/api\/admin\/conversations\/([^/]+)\/clear$/);
          if (method === 'POST' && adminClearConv) {
            const convId = decodeURIComponent(adminClearConv[1]);
            const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(convId);
            if (!conv) { sendJson(res, 404, { error: 'Conversazione non trovata.' }); return; }
            const atts = db.prepare('SELECT stored_name FROM attachments WHERE conversation_id = ?').all(convId);
            for (const row of atts) {
              const p = path.join(uploadDir, row.stored_name);
              if (fs.existsSync(p)) fs.unlink(p, () => {});
            }
            db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(convId);
            db.prepare('DELETE FROM attachments WHERE conversation_id = ?').run(convId);
            db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(Date.now(), convId);
            hub.notifyConversationEvent('conversation:cleared', convId, [conv.user_a_id, conv.user_b_id], {});
            sendJson(res, 200, { ok: true });
            return;
          }

          const adminDelConv = pathname.match(/^\/api\/admin\/conversations\/([^/]+)$/);
          if (method === 'DELETE' && adminDelConv) {
            const convId = decodeURIComponent(adminDelConv[1]);
            const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(convId);
            if (!conv) { sendJson(res, 404, { error: 'Conversazione non trovata.' }); return; }
            const atts = db.prepare('SELECT stored_name FROM attachments WHERE conversation_id = ?').all(convId);
            for (const row of atts) {
              const p = path.join(uploadDir, row.stored_name);
              if (fs.existsSync(p)) fs.unlink(p, () => {});
            }
            db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(convId);
            db.prepare('DELETE FROM attachments WHERE conversation_id = ?').run(convId);
            db.prepare('DELETE FROM conversations WHERE id = ?').run(convId);
            hub.notifyConversationEvent('conversation:deleted', convId, [conv.user_a_id, conv.user_b_id], { removeContact: false });
            sendJson(res, 200, { ok: true });
            return;
          }

          const resetPwMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/reset-password$/);
          if (method === 'POST' && resetPwMatch) {
            const targetId = decodeURIComponent(resetPwMatch[1]);
            const body = await readJsonBody(req);
            const newPassword = String(body.newPassword || '');
            if (newPassword.length < 8) {
              sendJson(res, 400, { error: 'La nuova password deve avere almeno 8 caratteri.' });
              return;
            }
            const target = db.prepare('SELECT id, username FROM users WHERE id = ?').get(targetId);
            if (!target) {
              sendJson(res, 404, { error: 'Utente non trovato.' });
              return;
            }
            const { salt, hash } = hashPassword(newPassword);
            db.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?').run(hash, salt, targetId);
            db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
            sendJson(res, 200, { ok: true, username: target.username });
            return;
          }

          const revokeSessMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/revoke-sessions$/);
          if (method === 'POST' && revokeSessMatch) {
            const targetId = decodeURIComponent(revokeSessMatch[1]);
            if (targetId === user.id) {
              sendJson(res, 400, { error: 'Usa il pulsante Esci per chiudere la tua sessione attuale.' });
              return;
            }
            const info = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
            sendJson(res, 200, { ok: true, revoked: Number(info.changes || 0) });
            return;
          }

          const delUserMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
          if (method === 'DELETE' && delUserMatch) {
            const targetId = decodeURIComponent(delUserMatch[1]);
            if (targetId === user.id) {
              sendJson(res, 400, { error: 'Non puoi eliminare il tuo stesso account Super Tecnico.' });
              return;
            }
            const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(targetId);
            if (!target) {
              sendJson(res, 404, { error: 'Utente non trovato.' });
              return;
            }
            if (target.role === 'SUPERADMIN') {
              const cnt = db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'SUPERADMIN'").get();
              if (Number(cnt?.cnt || 0) <= 1) {
                sendJson(res, 400, { error: 'Impossibile eliminare l\'ultimo account Super Tecnico.' });
                return;
              }
            }
            db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
            sendJson(res, 200, { ok: true });
            return;
          }

          if (method === 'POST' && pathname === '/api/admin/rotate-password') {
            const body = await readJsonBody(req);
            const currentPassword = String(body.currentPassword || '');
            const newPassword = String(body.newPassword || '');
            if (newPassword.length < 8) {
              sendJson(res, 400, { error: 'La nuova Super Password deve avere almeno 8 caratteri.' });
              return;
            }
            if (!verifyPassword(currentPassword, user.password_salt, user.password_hash)) {
              sendJson(res, 401, { error: 'Password attuale non corretta.' });
              return;
            }
            const { salt, hash } = hashPassword(newPassword);
            db.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?').run(hash, salt, user.id);
            const currentTokenHash = hashToken(token);
            db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(user.id, currentTokenHash);
            sendJson(res, 200, { ok: true });
            return;
          }

          if (method === 'POST' && pathname === '/api/admin/storage/purge-expired') {
            const body = await readJsonBody(req);
            const days = body?.days !== undefined ? Math.max(0, Number(body.days)) : DEFAULT_MEDIA_TTL_DAYS;
            const now = Date.now();
            const cutoff = now - days * 24 * 60 * 60 * 1000;
            const expired = db.prepare('SELECT id, stored_name, size_bytes FROM attachments WHERE purged_at IS NULL AND created_at < ? LIMIT 60').all(cutoff);
            let purgedCount = 0;
            let freedBytes = 0;
            for (const row of expired) {
              const p = path.join(uploadDir, path.basename(row.stored_name));
              if (fs.existsSync(p)) fs.unlink(p, () => {});
              db.prepare('UPDATE attachments SET purged_at = ? WHERE id = ?').run(now, row.id);
              purgedCount++;
              freedBytes += Number(row.size_bytes || 0);
            }
            sendJson(res, 200, { ok: true, purgedCount, freedBytes, ttlDays: days });
            return;
          }

          if (method === 'POST' && pathname === '/api/admin/invites/custom') {
            const body = await readJsonBody(req);
            const rawCode = String(body.code || '').trim().toUpperCase();
            const normalized = normalizeInviteCode(rawCode);
            if (normalized.length < 8 || normalized.length > 24) {
              sendJson(res, 400, { error: 'Il codice personalizzato deve contenere tra 8 e 24 caratteri alfanumerici.' });
              return;
            }
            const canonicalCode = rawCode.startsWith('FLUX-')
              ? rawCode
              : `FLUX-${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}${normalized.length > 12 ? '-' + normalized.slice(12) : ''}`;
            const codeHash = hashToken(`flux-invite:${normalized}`);
            const reusable = body.reusable !== false ? 1 : 0;
            const label = String(body.label || (reusable ? 'Invito Super Tecnico (multi-uso)' : 'Invito Super Tecnico')).trim().slice(0, 48);
            const ttlHours = Math.min(Math.max(Number(body.ttlHours || 87600), 1), 87600);
            const now = Date.now();
            const expiresAt = now + ttlHours * 60 * 60 * 1000;
            const id = crypto.randomUUID();

            db.prepare('DELETE FROM invites WHERE code_hash = ? AND creator_id = ?').run(codeHash, user.id);
            try {
              db.prepare(`
                INSERT INTO invites (id, code_hash, creator_id, label, expires_at, reusable, use_count, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 0, ?)
              `).run(id, codeHash, user.id, label, expiresAt, reusable, now);
            } catch {
              sendJson(res, 409, { error: 'Questo codice invito è già registrato da un altro utente.' });
              return;
            }
            sendJson(res, 201, {
              invite: { id, code: canonicalCode, label, reusable: Boolean(reusable), status: 'active', expiresAt, createdAt: now }
            });
            return;
          }

          sendJson(res, 404, { error: 'Admin endpoint not found.' });
          return;
        }

        sendJson(res, 404, { error: 'API endpoint not found.' });
        return;
      }

      // Static frontend files
      serveStaticFile(req, res, pathname);
    } catch (err) {
      const status = err?.status || 500;
      const message = err?.message || 'Internal server error.';
      if (!res.headersSent) {
        sendJson(res, status, { error: message });
      } else {
        res.end();
      }
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (parsedUrl.pathname === '/ws') {
      hub.handleUpgrade(req, socket, head);
    } else {
      socket.destroy();
    }
  });

  function close() {
    hub.shutdown();
    server.closeAllConnections?.();
    return new Promise((resolve) => {
      server.close(() => {
        try {
          db.close();
        } catch {
          // ignore
        }
        resolve();
      });
    });
  }

  return { server, db, hub, close };
}

// Start standalone when invoked directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const PORT = Number(process.env.PORT || 3000);
  const HOST = process.env.HOST || '0.0.0.0';
  const { server } = createFluxServer();
  server.listen(PORT, HOST, () => {
    console.log(`Flux v${APP_VERSION} server listening on http://localhost:${PORT}`);
  });
}
