/**
 * Zero-dependency Web Push (RFC 8030) + VAPID (RFC 8292) sender for Cloudflare Workers.
 * Uses payload-less ("tickle") pushes so ZERO sender, conversation, or message data
 * ever touches Apple/Google/Mozilla/Microsoft push servers.
 * Compatible with FCM (/fcm/send & /wp), Apple APNs, Windows WNS, and Mozilla Autopush.
 */

function toBase64Url(input) {
  const bytes = typeof input === 'string'
    ? new TextEncoder().encode(input)
    : (input instanceof Uint8Array ? input : new Uint8Array(input));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

let cachedPrivateKey = null;
let cachedPrivateJwkRaw = null;

async function getVapidPrivateKey(jwkStr) {
  if (cachedPrivateKey && cachedPrivateJwkRaw === jwkStr) {
    return cachedPrivateKey;
  }
  const jwk = JSON.parse(jwkStr);
  cachedPrivateKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  cachedPrivateJwkRaw = jwkStr;
  return cachedPrivateKey;
}

export function isVapidConfigured(env) {
  return Boolean(env?.VAPID_PUBLIC_KEY && env?.VAPID_PRIVATE_JWK);
}

async function buildVapidAuthHeader(endpointUrl, env) {
  const aud = new URL(endpointUrl).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 60 * 60;
  const sub = env.VAPID_SUBJECT || 'https://flux.debartoloa.workers.dev';

  const headerB64 = toBase64Url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payloadB64 = toBase64Url(JSON.stringify({ aud, exp, sub }));
  const unsigned = `${headerB64}.${payloadB64}`;

  const privateKey = await getVapidPrivateKey(env.VAPID_PRIVATE_JWK);
  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(unsigned)
  );
  const jwt = `${unsigned}.${toBase64Url(sigBuf)}`;
  return `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`;
}

/**
 * Send a payload-less stealth push notification to all registered devices for userId.
 * Automatically prunes expired (404 / 410 Gone) subscriptions from D1.
 */
export async function sendStealthPushToUser(env, userId) {
  if (!isVapidConfigured(env)) {
    return { sent: 0, pruned: 0, failed: 0, configured: false, details: [] };
  }

  const res = await env.DB.prepare(
    'SELECT id, endpoint FROM push_subscriptions WHERE user_id = ?'
  ).bind(userId).all();
  const subs = res.results || [];
  if (subs.length === 0) {
    return { sent: 0, pruned: 0, failed: 0, configured: true, details: [] };
  }

  let sent = 0;
  let pruned = 0;
  let failed = 0;
  const details = [];
  const now = Date.now();

  await Promise.allSettled(subs.map(async (sub) => {
    try {
      const authHeader = await buildVapidAuthHeader(sub.endpoint, env);
      const pushRes = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          TTL: '86400',
          Urgency: 'high'
        }
      });

      if (pushRes.status === 404 || pushRes.status === 410) {
        await env.DB.prepare('DELETE FROM push_subscriptions WHERE id = ?').bind(sub.id).run();
        pruned += 1;
        details.push({ status: pushRes.status, ok: false, pruned: true });
      } else if (pushRes.ok) {
        await env.DB.prepare('UPDATE push_subscriptions SET last_pushed_at = ? WHERE id = ?')
          .bind(now, sub.id).run();
        sent += 1;
        details.push({ status: pushRes.status, ok: true });
      } else {
        const errText = (await pushRes.text().catch(() => '')).slice(0, 160);
        failed += 1;
        details.push({ status: pushRes.status, ok: false, error: errText });
        console.error(JSON.stringify({
          event: 'push_delivery_failed',
          status: pushRes.status,
          origin: new URL(sub.endpoint).origin,
          error: errText
        }));
      }
    } catch (err) {
      failed += 1;
      details.push({ status: 0, ok: false, error: err?.message || 'network_error' });
    }
  }));

  return { sent, pruned, failed, configured: true, details };
}
