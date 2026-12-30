import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Zero-dependency Web Push (RFC 8030) + VAPID (RFC 8292) sender for local Node.js server.
 * Auto-generates and persists a VAPID ECDSA P-256 keypair in server/data/vapid.json if env vars are absent.
 */

function toBase64Url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export async function initLocalVapidConfig(dataDir) {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_JWK) {
    return {
      publicKey: process.env.VAPID_PUBLIC_KEY,
      privateJwk: JSON.parse(process.env.VAPID_PRIVATE_JWK),
      subject: process.env.VAPID_SUBJECT || 'https://flux.debartoloa.workers.dev'
    };
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const filePath = path.join(dataDir, 'vapid.json');
  if (fs.existsSync(filePath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (existing.publicKey && existing.privateJwk) {
        return existing;
      }
    } catch {
      // regenerate
    }
  }

  const pair = await crypto.webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const rawPub = new Uint8Array(await crypto.webcrypto.subtle.exportKey('raw', pair.publicKey));
  const privateJwk = await crypto.webcrypto.subtle.exportKey('jwk', pair.privateKey);
  const cfg = {
    publicKey: toBase64Url(rawPub),
    privateJwk,
    subject: 'https://flux.debartoloa.workers.dev'
  };
  fs.writeFileSync(filePath, JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}

export function createPushService(db, vapidPromise) {
  let cachedKey = null;

  async function getConfigAndKey() {
    const cfg = await vapidPromise;
    if (!cachedKey) {
      cachedKey = await crypto.webcrypto.subtle.importKey(
        'jwk',
        cfg.privateJwk,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign']
      );
    }
    return { cfg, privateKey: cachedKey };
  }

  async function getPublicKey() {
    const cfg = await vapidPromise;
    return cfg.publicKey;
  }

  async function buildVapidAuthHeader(endpointUrl) {
    const { cfg, privateKey } = await getConfigAndKey();
    const aud = new URL(endpointUrl).origin;
    const exp = Math.floor(Date.now() / 1000) + 12 * 60 * 60;
    const headerB64 = toBase64Url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const payloadB64 = toBase64Url(JSON.stringify({ aud, exp, sub: cfg.subject }));
    const unsigned = `${headerB64}.${payloadB64}`;

    const sigBuf = await crypto.webcrypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      privateKey,
      new TextEncoder().encode(unsigned)
    );
    const jwt = `${unsigned}.${toBase64Url(sigBuf)}`;
    return `vapid t=${jwt}, k=${cfg.publicKey}`;
  }

  async function sendStealthPushToUser(userId) {
    const subs = db.prepare(
      'SELECT id, endpoint FROM push_subscriptions WHERE user_id = ?'
    ).all(userId);
    if (subs.length === 0) {
      return { sent: 0, pruned: 0, failed: 0, configured: true };
    }

    let sent = 0;
    let pruned = 0;
    let failed = 0;
    const details = [];
    const now = Date.now();

    await Promise.allSettled(subs.map(async (sub) => {
      try {
        const authHeader = await buildVapidAuthHeader(sub.endpoint);
        const pushRes = await fetch(sub.endpoint, {
          method: 'POST',
          headers: {
            Authorization: authHeader,
            TTL: '86400',
            Urgency: 'high'
          }
        });
        if (pushRes.status === 404 || pushRes.status === 410) {
          db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
          pruned += 1;
          details.push({ status: pushRes.status, ok: false, pruned: true });
        } else if (pushRes.ok) {
          db.prepare('UPDATE push_subscriptions SET last_pushed_at = ? WHERE id = ?').run(now, sub.id);
          sent += 1;
          details.push({ status: pushRes.status, ok: true });
        } else {
          const errText = (await pushRes.text().catch(() => '')).slice(0, 160);
          failed += 1;
          details.push({ status: pushRes.status, ok: false, error: errText });
        }
      } catch (err) {
        failed += 1;
        details.push({ status: 0, ok: false, error: err?.message || 'network_error' });
      }
    }));

    return { sent, pruned, failed, configured: true, details };
  }

  return {
    getPublicKey,
    sendStealthPushToUser
  };
}
