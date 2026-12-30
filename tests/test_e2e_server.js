import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFluxServer } from '../server/server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TMP_DIR = path.join(__dirname, 'output', `e2e-${Date.now()}`);
const DB_PATH = path.join(TMP_DIR, 'flux-test.db');
const UPLOAD_DIR = path.join(TMP_DIR, 'uploads');

function encodeClientTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = 0x80 | len;
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i % 4];
  }
  return Buffer.concat([header, mask, masked]);
}

function connectWs(port) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/ws',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13'
      }
    });

    req.on('upgrade', (res, socket, head) => {
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const queue = [];
      const waiters = [];
      const receivedAll = [];

      function emit(msg) {
        receivedAll.push(msg);
        if (waiters.length > 0) {
          const w = waiters.shift();
          w(msg);
        } else {
          queue.push(msg);
        }
      }

      function parse() {
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            offset = 10;
          }
          if (buf.length < offset + len) return;
          const payload = buf.subarray(offset, offset + len);
          buf = buf.subarray(offset + len);
          if (opcode === 0x1) {
            emit(JSON.parse(payload.toString('utf8')));
          }
        }
      }

      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        parse();
      });

      function waitFor(predicate, timeoutMs = 4000) {
        const idx = queue.findIndex(predicate);
        if (idx >= 0) {
          return Promise.resolve(queue.splice(idx, 1)[0]);
        }
        return new Promise((resWait, rejWait) => {
          const timer = setTimeout(() => {
            rejWait(new Error('WebSocket waitFor timeout'));
          }, timeoutMs);
          function checkNext(msg) {
            if (predicate(msg)) {
              clearTimeout(timer);
              resWait(msg);
            } else {
              queue.push(msg);
              waiters.push(checkNext);
            }
          }
          waiters.push(checkNext);
        });
      }

      resolve({
        socket,
        receivedAll,
        send: (obj) => socket.write(encodeClientTextFrame(JSON.stringify(obj))),
        waitFor,
        close: () => socket.end()
      });
    });

    req.on('error', reject);
    req.end();
  });
}

async function generateEcdhIdentity() {
  const pair = await crypto.webcrypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits', 'deriveKey']
  );
  const publicKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', pair.publicKey);
  const privateKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', pair.privateKey);
  const digest = await crypto.webcrypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify({ crv: publicKeyJwk.crv, kty: publicKeyJwk.kty, x: publicKeyJwk.x, y: publicKeyJwk.y }))
  );
  const fingerprint = Buffer.from(digest).toString('hex').slice(0, 32).toUpperCase();
  return { pair, publicKeyJwk, privateKeyJwk, fingerprint };
}

async function createVault(identity, secret, username) {
  const salt = crypto.webcrypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.webcrypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(`flux-vault-v1:${username.toLowerCase()}`);
  const baseKey = await crypto.webcrypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  const wrapKey = await crypto.webcrypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 210000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const payload = JSON.stringify({
    privateJwk: identity.privateKeyJwk,
    publicKeyJwk: identity.publicKeyJwk,
    fingerprint: identity.fingerprint
  });
  const cipher = await crypto.webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    wrapKey,
    new TextEncoder().encode(payload)
  );
  return {
    version: 1,
    kdf: 'PBKDF2-SHA256',
    iterations: 210000,
    salt: Buffer.from(salt).toString('base64'),
    iv: Buffer.from(iv).toString('base64'),
    ciphertext: Buffer.from(cipher).toString('base64'),
    fingerprint: identity.fingerprint,
    usesAccountPassword: true
  };
}

async function unlockVault(vault, secret, username) {
  const salt = Buffer.from(vault.salt, 'base64');
  const iv = Buffer.from(vault.iv, 'base64');
  const aad = new TextEncoder().encode(`flux-vault-v1:${username.toLowerCase()}`);
  const baseKey = await crypto.webcrypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  const wrapKey = await crypto.webcrypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: vault.iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const plain = await crypto.webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    wrapKey,
    Buffer.from(vault.ciphertext, 'base64')
  );
  const inner = JSON.parse(new TextDecoder().decode(plain));
  const privateKey = await crypto.webcrypto.subtle.importKey(
    'jwk',
    inner.privateJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits', 'deriveKey']
  );
  return { privateKey, publicKeyJwk: inner.publicKeyJwk, fingerprint: inner.fingerprint };
}

async function deriveKey(myPrivateKey, peerPubJwk, conversationId) {
  const peerKey = await crypto.webcrypto.subtle.importKey(
    'jwk',
    peerPubJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const bits = await crypto.webcrypto.subtle.deriveBits(
    { name: 'ECDH', public: peerKey },
    myPrivateKey,
    256
  );
  const hkdf = await crypto.webcrypto.subtle.importKey('raw', bits, { name: 'HKDF' }, false, ['deriveKey']);
  return crypto.webcrypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: new TextEncoder().encode(`flux-e2ee-v1:${conversationId}`)
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

console.log('=== Flux End-to-End Security, Vault & Invite Tests ===');
fs.mkdirSync(TMP_DIR, { recursive: true });

const { server, db, close } = createFluxServer({
  dbPath: DB_PATH,
  uploadDir: UPLOAD_DIR,
  allowLocalPushEndpoints: true
});

// Mock Push Service to validate RFC 8292 VAPID headers, zero-payload privacy, and 410 pruning
const receivedPushes = [];
const mockPushServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    receivedPushes.push({
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8')
    });
    if (req.url === '/gone') {
      res.writeHead(410);
      res.end();
    } else {
      res.writeHead(201);
      res.end();
    }
  });
});

try {
  await new Promise((r) => mockPushServer.listen(0, '127.0.0.1', r));
  const pushPort = mockPushServer.address().port;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // 1. Health check
  const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
  assert.equal(health.ok, true);
  assert.equal(health.version, '0.9.0');
  assert.equal(health.pushEnabled, true);
  console.log('  [PASS] GET /api/health (v0.9.0, pushEnabled=true)');

  // 2. Register Alice (with encrypted Key Vault), Bob, and stranger Charlie
  const aliceId = await generateEcdhIdentity();
  const bobId = await generateEcdhIdentity();
  const charlieId = await generateEcdhIdentity();
  const aliceVault = await createVault(aliceId, 'alice-secret-pw', 'alice');

  const aliceReg = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'alice',
      displayName: 'Alice Test',
      password: 'alice-secret-pw',
      publicKeyJwk: aliceId.publicKeyJwk,
      keyFingerprint: aliceId.fingerprint,
      encryptedKeyVault: aliceVault
    })
  }).then((r) => r.json());

  const bobReg = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'bob',
      displayName: 'Bob Test',
      password: 'bob-secret-pw',
      publicKeyJwk: bobId.publicKeyJwk,
      keyFingerprint: bobId.fingerprint
    })
  }).then((r) => r.json());

  const charlieReg = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'charlie',
      displayName: 'Charlie Stranger',
      password: 'charlie-secret-pw',
      publicKeyJwk: charlieId.publicKeyJwk,
      keyFingerprint: charlieId.fingerprint
    })
  }).then((r) => r.json());

  assert.ok(aliceReg.token && bobReg.token && charlieReg.token);
  assert.equal(aliceReg.user.hasKeyVault, true);
  console.log('  [PASS] Registered Alice (with Key Vault), Bob, and Charlie');

  // 3. Privacy check: NO public user directory & NO unauthorized conversation creation
  const usersEnumRes = await fetch(`${baseUrl}/api/users`, {
    headers: { Authorization: `Bearer ${charlieReg.token}` }
  });
  assert.equal(usersEnumRes.status, 404);

  const charlieContacts = await fetch(`${baseUrl}/api/contacts`, {
    headers: { Authorization: `Bearer ${charlieReg.token}` }
  }).then((r) => r.json());
  assert.deepEqual(charlieContacts.contacts, []);

  const unauthConvRes = await fetch(`${baseUrl}/api/conversations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${charlieReg.token}`
    },
    body: JSON.stringify({ peerUserId: aliceReg.user.id })
  });
  assert.equal(unauthConvRes.status, 403);
  console.log('  [PASS] Zero user enumeration (/api/users 404) & unauthorized chat blocked (403)');

  // 4. Invite-only contact flow (single-use)
  const inviteCreate = await fetch(`${baseUrl}/api/invites`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${aliceReg.token}`
    },
    body: JSON.stringify({ label: 'For Bob', ttlHours: 24 })
  }).then((r) => r.json());
  assert.ok(inviteCreate.invite?.code?.startsWith('FLUX-'));

  const redeemRes = await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bobReg.token}`
    },
    body: JSON.stringify({ code: inviteCreate.invite.code })
  }).then((r) => r.json());
  const convId = redeemRes.conversation.id;
  assert.ok(convId);
  assert.equal(redeemRes.conversation.peer.encryptedKeyVault, undefined); // peer never receives vault!

  // Second redeem attempt by Charlie must fail
  const replayRes = await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${charlieReg.token}`
    },
    body: JSON.stringify({ code: inviteCreate.invite.code })
  });
  assert.equal(replayRes.status, 404);
  console.log('  [PASS] Single-use invite code connects Alice & Bob and blocks replay by Charlie');

  // 5. Scoped WebSocket presence: Charlie must NOT see Alice or Bob
  const wsAlice = await connectWs(port);
  wsAlice.send({ type: 'auth', token: aliceReg.token });
  await wsAlice.waitFor((m) => m.type === 'auth:ok');

  const wsCharlie = await connectWs(port);
  wsCharlie.send({ type: 'auth', token: charlieReg.token });
  await wsCharlie.waitFor((m) => m.type === 'auth:ok');
  const charlieSnap = await wsCharlie.waitFor((m) => m.type === 'presence:snapshot');
  assert.deepEqual(charlieSnap.onlineUserIds, []);

  const wsBob = await connectWs(port);
  wsBob.send({ type: 'auth', token: bobReg.token });
  await wsBob.waitFor((m) => m.type === 'auth:ok');

  await wsAlice.waitFor((m) => m.type === 'presence:update' && m.userId === bobReg.user.id && m.online === true);
  assert.equal(
    wsCharlie.receivedAll.some((m) => m.type === 'presence:update' && (m.userId === aliceReg.user.id || m.userId === bobReg.user.id)),
    false
  );
  console.log('  [PASS] WebSocket presence strictly scoped (Charlie receives zero presence leaks)');

  // 6. Typing indicator & E2EE text message + receipts
  wsBob.send({ type: 'typing:start', conversationId: convId });
  await wsAlice.waitFor((m) => m.type === 'typing:update' && m.conversationId === convId && m.isTyping === true);

  const secretPlaintext = 'MULTI_DEVICE_E2EE_SECRET_99';
  const aliceKey = await deriveKey(aliceId.pair.privateKey, bobId.publicKeyJwk, convId);
  const iv = crypto.webcrypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(convId);
  const cipherBuf = await crypto.webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    aliceKey,
    new TextEncoder().encode(secretPlaintext)
  );
  const ciphertext = Buffer.from(cipherBuf).toString('base64');
  const ivB64 = Buffer.from(iv).toString('base64');

  wsAlice.send({
    type: 'message:send',
    conversationId: convId,
    clientMsgId: 'cmsg-1',
    ciphertext,
    iv: ivB64,
    cryptoAlgo: 'ECDH-P256-AES-GCM-256',
    senderKeyFp: aliceId.fingerprint,
    recipientKeyFp: bobId.fingerprint
  });

  const ack = await wsAlice.waitFor((m) => m.type === 'message:ack' && m.clientMsgId === 'cmsg-1');
  const msgId = ack.message.id;
  await wsAlice.waitFor((m) => m.type === 'message:status' && m.messageId === msgId && m.status === 'delivered');
  const bobNew = await wsBob.waitFor((m) => m.type === 'message:new' && m.message.id === msgId);

  const rawDbRow = db.prepare('SELECT ciphertext FROM messages WHERE id = ?').get(msgId);
  assert.ok(!rawDbRow.ciphertext.includes(secretPlaintext));

  const bobKey = await deriveKey(bobId.pair.privateKey, aliceId.publicKeyJwk, convId);
  const bobDecrypted = await crypto.webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(bobNew.message.iv, 'base64'), additionalData: aad },
    bobKey,
    Buffer.from(bobNew.message.ciphertext, 'base64')
  );
  assert.equal(new TextDecoder().decode(bobDecrypted), secretPlaintext);

  wsBob.send({ type: 'message:read', conversationId: convId });
  const readEvt = await wsAlice.waitFor((m) => m.type === 'message:status' && m.messageId === msgId && m.status === 'read');
  assert.ok(readEvt.readAt);
  console.log('  [PASS] E2EE ciphertext-only DB storage, decryption, typing, and read ticks verified');

  // 7. Multi-device Key Vault continuity + anti-overwrite protection
  const aliceSecondDeviceLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-secret-pw' })
  }).then((r) => r.json());

  assert.ok(aliceSecondDeviceLogin.user.encryptedKeyVault);
  const recoveredAlice = await unlockVault(
    aliceSecondDeviceLogin.user.encryptedKeyVault,
    'alice-secret-pw',
    'alice'
  );
  assert.equal(recoveredAlice.fingerprint, aliceId.fingerprint);

  // Second device fetches history and decrypts old message!
  const hist = await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
    headers: { Authorization: `Bearer ${aliceSecondDeviceLogin.token}` }
  }).then((r) => r.json());
  const oldMsg = hist.messages.find((m) => m.id === msgId);
  const recoveredKey = await deriveKey(recoveredAlice.privateKey, bobId.publicKeyJwk, convId);
  const recoveredPlain = await crypto.webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(oldMsg.iv, 'base64'), additionalData: aad },
    recoveredKey,
    Buffer.from(oldMsg.ciphertext, 'base64')
  );
  assert.equal(new TextDecoder().decode(recoveredPlain), secretPlaintext);

  // Guard: overwriting existing public key without force=true must return 409 Conflict
  const bogusId = await generateEcdhIdentity();
  const overwriteRes = await fetch(`${baseUrl}/api/me/public-key`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${aliceSecondDeviceLogin.token}`
    },
    body: JSON.stringify({
      publicKeyJwk: bogusId.publicKeyJwk,
      keyFingerprint: bogusId.fingerprint
    })
  });
  assert.equal(overwriteRes.status, 409);
  console.log('  [PASS] Multi-device Key Vault unlocks old history & blocks accidental key overwrite (409)');

  // 8. Unencrypted attachment upload/download + stranger forbidden (403)
  const sampleBytes = crypto.randomBytes(2048);
  const uploadRes = await fetch(`${baseUrl}/api/attachments`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${aliceReg.token}`,
      'X-Conversation-Id': convId,
      'X-File-Name': encodeURIComponent('report finale.bin'),
      'Content-Type': 'application/octet-stream'
    },
    body: sampleBytes
  }).then((r) => r.json());

  const dlBob = await fetch(`${baseUrl}/api/attachments/${uploadRes.attachment.id}?mode=download`, {
    headers: { Authorization: `Bearer ${bobReg.token}` }
  });
  assert.equal(dlBob.status, 200);
  assert.deepEqual(Buffer.from(await dlBob.arrayBuffer()), sampleBytes);

  const dlCharlie = await fetch(`${baseUrl}/api/attachments/${uploadRes.attachment.id}?mode=download`, {
    headers: { Authorization: `Bearer ${charlieReg.token}` }
  });
  assert.equal(dlCharlie.status, 403);
  console.log('  [PASS] Attachment byte-for-byte intact for Bob and forbidden (403) for Charlie');

  // 9. Clean disconnect broadcasts offline presence ONLY to Alice (never Charlie)
  wsBob.close();
  const offlineEvt = await wsAlice.waitFor((m) => m.type === 'presence:update' && m.userId === bobReg.user.id && m.online === false);
  assert.ok(offlineEvt.lastSeenAt);
  assert.equal(
    wsCharlie.receivedAll.some((m) => m.type === 'presence:update' && m.userId === bobReg.user.id),
    false
  );
  console.log('  [PASS] Clean disconnect presence update scoped strictly to Alice');

  // 10. Stealth Web Push (VAPID RFC 8292): offline message triggers zero-payload push + 410 cleanup
  const vapidRes = await fetch(`${baseUrl}/api/push/vapid-public-key`, {
    headers: { Authorization: `Bearer ${bobReg.token}` }
  }).then((r) => r.json());
  assert.equal(vapidRes.configured, true);
  assert.ok(vapidRes.publicKey.length > 60);

  const okEndpoint = `http://127.0.0.1:${pushPort}/ok`;
  const goneEndpoint = `http://127.0.0.1:${pushPort}/gone`;

  await fetch(`${baseUrl}/api/push/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobReg.token}` },
    body: JSON.stringify({ endpoint: okEndpoint, keys: { p256dh: 'test-p256dh-1', auth: 'test-auth-1' } })
  });
  const sub2 = await fetch(`${baseUrl}/api/push/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobReg.token}` },
    body: JSON.stringify({ endpoint: goneEndpoint, keys: { p256dh: 'test-p256dh-2', auth: 'test-auth-2' } })
  }).then((r) => r.json());
  assert.equal(sub2.deviceCount, 2);

  // Bob is offline: Alice sends another encrypted message -> server dispatches stealth push
  wsAlice.send({
    type: 'message:send',
    conversationId: convId,
    clientMsgId: 'cmsg-offline-push',
    ciphertext,
    iv: ivB64,
    cryptoAlgo: 'ECDH-P256-AES-GCM-256',
    senderKeyFp: aliceId.fingerprint,
    recipientKeyFp: bobId.fingerprint
  });
  await wsAlice.waitFor((m) => m.type === 'message:ack' && m.clientMsgId === 'cmsg-offline-push');

  // Wait briefly for async push delivery to local mock push server
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(receivedPushes.length, 2);
  const okPush = receivedPushes.find((p) => p.url === '/ok');
  assert.ok(okPush);
  assert.equal(okPush.body, ''); // ZERO payload: no sender/text/conversation ever leaks!
  assert.equal(okPush.headers.ttl, '86400');
  assert.ok(okPush.headers.authorization.startsWith('vapid t='));
  assert.ok(okPush.headers.authorization.includes(`, k=${vapidRes.publicKey}`));

  // Verify 410 Gone subscription was auto-pruned
  const statusAfter = await fetch(`${baseUrl}/api/push/status`, {
    headers: { Authorization: `Bearer ${bobReg.token}` }
  }).then((r) => r.json());
  assert.equal(statusAfter.deviceCount, 1);

  // Verify unsubscribe revokes remaining device
  const unsub = await fetch(`${baseUrl}/api/push/unsubscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobReg.token}` },
    body: JSON.stringify({ endpoint: okEndpoint })
  }).then((r) => r.json());
  assert.equal(unsub.deviceCount, 0);
  console.log('  [PASS] Stealth Web Push VAPID headers, zero-payload privacy, 410 pruning & revoke verified');

  // 11. Profile Avatar upload, SVG XSS rejection, realtime propagation & removal
  const tinyJpegDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';
  const badSvgRes = await fetch(`${baseUrl}/api/me`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceReg.token}` },
    body: JSON.stringify({ avatarUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' })
  });
  assert.equal(badSvgRes.status, 400);

  const goodAvatarRes = await fetch(`${baseUrl}/api/me`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceReg.token}` },
    body: JSON.stringify({ avatarUrl: tinyJpegDataUrl })
  }).then((r) => r.json());
  assert.equal(goodAvatarRes.user.avatarUrl, tinyJpegDataUrl);

  const removedAvatarRes = await fetch(`${baseUrl}/api/me`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceReg.token}` },
    body: JSON.stringify({ avatarUrl: null })
  }).then((r) => r.json());
  assert.equal(removedAvatarRes.user.avatarUrl, null);
  console.log('  [PASS] Profile avatar JPEG upload, SVG rejection (400), and removal verified');

  // 12. Clear chat & Delete conversation (+ removeContact) with authorization checks
  const strClear = await fetch(`${baseUrl}/api/conversations/${convId}/clear`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${charlieReg.token}` }
  });
  assert.equal(strClear.status, 403);

  const clearOk = await fetch(`${baseUrl}/api/conversations/${convId}/clear`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aliceReg.token}` }
  });
  assert.equal(clearOk.status, 200);
  const afterClearMsgs = await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
    headers: { Authorization: `Bearer ${aliceReg.token}` }
  }).then((r) => r.json());
  assert.equal(afterClearMsgs.messages.length, 0);

  const delOk = await fetch(`${baseUrl}/api/conversations/${convId}?removeContact=true`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${aliceReg.token}` }
  });
  assert.equal(delOk.status, 200);
  const afterDelConvs = await fetch(`${baseUrl}/api/conversations`, {
    headers: { Authorization: `Bearer ${bobReg.token}` }
  }).then((r) => r.json());
  assert.equal(afterDelConvs.conversations.length, 0);
  const afterDelContacts = await fetch(`${baseUrl}/api/contacts`, {
    headers: { Authorization: `Bearer ${aliceReg.token}` }
  }).then((r) => r.json());
  assert.equal(afterDelContacts.contacts.length, 0);
  console.log('  [PASS] Clear chat & delete conversation (+ removeContact) with 403 guard verified');

  wsAlice.close();
  wsCharlie.close();
  console.log('All E2E security, vault, privacy, and push tests passed!\n');
} finally {
  mockPushServer.closeAllConnections?.();
  mockPushServer.close();
  await close();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
}
process.exit(0);
