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
  pickAvatarColor,
  verifyPassword
} from './auth.js';
import {
  formatMessage,
  formatPublicUser,
  initDatabase,
  MESSAGE_SELECT_SQL
} from './db.js';
import {
  handleAttachmentDownload,
  handleUploadStream,
  isConversationMember
} from './uploads.js';
import { createRealtimeHub } from './ws-server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const APP_VERSION = '0.2.0';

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
    // Only fall back to index.html for extension-less SPA routes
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
  const hub = createRealtimeHub(db);
  const startedAt = Date.now();

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const method = req.method || 'GET';

    // Security headers
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');

    try {
      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          version: APP_VERSION,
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
            last_seen_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, username, displayName || username, hash, salt,
          avatarColor, 'Available', publicKeyJwk, keyFingerprint,
          now, now
        );

        const session = createSession(db, id);
        const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
        sendJson(res, 201, {
          token: session.token,
          expiresAt: session.expiresAt,
          user: formatPublicUser(userRow, new Set([id]))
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

        // Update device public key if client provides one and user had none yet
        if (body.publicKeyJwk && !userRow.public_key_jwk) {
          db.prepare('UPDATE users SET public_key_jwk = ?, key_fingerprint = ? WHERE id = ?').run(
            JSON.stringify(body.publicKeyJwk),
            body.keyFingerprint ? String(body.keyFingerprint).slice(0, 128) : null,
            userRow.id
          );
        }

        const session = createSession(db, userRow.id);
        const refreshed = db.prepare('SELECT * FROM users WHERE id = ?').get(userRow.id);
        sendJson(res, 200, {
          token: session.token,
          expiresAt: session.expiresAt,
          user: formatPublicUser(refreshed, new Set(hub.getOnlineUserIds()))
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

        const onlineSet = new Set(hub.getOnlineUserIds());

        // GET /api/me
        if (method === 'GET' && pathname === '/api/me') {
          sendJson(res, 200, { user: formatPublicUser(user, onlineSet) });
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

          db.prepare(
            'UPDATE users SET display_name = ?, status_text = ?, avatar_color = ? WHERE id = ?'
          ).run(displayName, statusText, avatarColor, user.id);

          const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
          sendJson(res, 200, { user: formatPublicUser(updated, onlineSet) });
          return;
        }

        // PUT /api/me/public-key
        if (method === 'PUT' && pathname === '/api/me/public-key') {
          const body = await readJsonBody(req);
          if (!body.publicKeyJwk || typeof body.publicKeyJwk !== 'object') {
            sendJson(res, 400, { error: 'Valid publicKeyJwk object is required.' });
            return;
          }
          const fp = body.keyFingerprint ? String(body.keyFingerprint).slice(0, 128) : null;
          db.prepare(
            'UPDATE users SET public_key_jwk = ?, key_fingerprint = ? WHERE id = ?'
          ).run(JSON.stringify(body.publicKeyJwk), fp, user.id);
          const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
          sendJson(res, 200, { user: formatPublicUser(updated, onlineSet) });
          return;
        }

        // GET /api/users?q=
        if (method === 'GET' && pathname === '/api/users') {
          const q = String(parsedUrl.searchParams.get('q') || '').trim().toLowerCase();
          let rows;
          if (q) {
            const like = `%${q}%`;
            rows = db.prepare(`
              SELECT * FROM users
              WHERE id != ? AND (LOWER(username) LIKE ? OR LOWER(display_name) LIKE ?)
              ORDER BY display_name ASC
              LIMIT 40
            `).all(user.id, like, like);
          } else {
            rows = db.prepare(`
              SELECT * FROM users
              WHERE id != ?
              ORDER BY display_name ASC
              LIMIT 40
            `).all(user.id);
          }
          sendJson(res, 200, {
            users: rows.map((r) => formatPublicUser(r, onlineSet))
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

        // POST /api/conversations (get or create 1:1)
        if (method === 'POST' && pathname === '/api/conversations') {
          const body = await readJsonBody(req);
          const peerUserId = String(body.peerUserId || '').trim();
          if (!peerUserId || peerUserId === user.id) {
            sendJson(res, 400, { error: 'Valid peerUserId is required.' });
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
