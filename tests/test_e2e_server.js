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

      function emit(msg) {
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
  const digest = await crypto.webcrypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify({ crv: publicKeyJwk.crv, kty: publicKeyJwk.kty, x: publicKeyJwk.x, y: publicKeyJwk.y }))
  );
  const fingerprint = Buffer.from(digest).toString('hex').slice(0, 32).toUpperCase();
  return { pair, publicKeyJwk, fingerprint };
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

console.log('=== Flux End-to-End Server & Crypto Tests ===');
fs.mkdirSync(TMP_DIR, { recursive: true });

const { server, db, close } = createFluxServer({ dbPath: DB_PATH, uploadDir: UPLOAD_DIR });

try {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // 1. Health check
  const healthRes = await fetch(`${baseUrl}/api/health`);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.version, '0.1.0');
  console.log('  [PASS] GET /api/health');

  // 2. Register Alice & Bob with real Web Crypto ECDH P-256 keys
  const aliceId = await generateEcdhIdentity();
  const bobId = await generateEcdhIdentity();

  const aliceReg = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'alice',
      displayName: 'Alice Test',
      password: 'password123',
      publicKeyJwk: aliceId.publicKeyJwk,
      keyFingerprint: aliceId.fingerprint
    })
  }).then((r) => r.json());

  const bobReg = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'bob',
      displayName: 'Bob Test',
      password: 'password123',
      publicKeyJwk: bobId.publicKeyJwk,
      keyFingerprint: bobId.fingerprint
    })
  }).then((r) => r.json());

  assert.ok(aliceReg.token && bobReg.token);
  console.log('  [PASS] Registered Alice and Bob with ECDH P-256 keys');

  // 3. Create 1:1 conversation
  const convRes = await fetch(`${baseUrl}/api/conversations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${aliceReg.token}`
    },
    body: JSON.stringify({ peerUserId: bobReg.user.id })
  }).then((r) => r.json());
  const convId = convRes.conversation.id;
  assert.ok(convId);
  console.log('  [PASS] Created 1:1 conversation');

  // 4. Connect both WebSockets & verify online presence
  const wsAlice = await connectWs(port);
  wsAlice.send({ type: 'auth', token: aliceReg.token });
  await wsAlice.waitFor((m) => m.type === 'auth:ok');

  const wsBob = await connectWs(port);
  wsBob.send({ type: 'auth', token: bobReg.token });
  await wsBob.waitFor((m) => m.type === 'auth:ok');

  await wsAlice.waitFor((m) => m.type === 'presence:update' && m.userId === bobReg.user.id && m.online === true);
  console.log('  [PASS] Realtime WebSocket auth & online presence verified');

  // 5. Typing indicator relay
  wsBob.send({ type: 'typing:start', conversationId: convId });
  const typingEvt = await wsAlice.waitFor((m) => m.type === 'typing:update' && m.conversationId === convId && m.isTyping === true);
  assert.equal(typingEvt.userId, bobReg.user.id);
  console.log('  [PASS] Typing indicator relayed in realtime');

  // 6. Encrypt message text (AES-GCM-256) and send via WS
  const secretPlaintext = 'TOP_SECRET_FLUX_MESSAGE_42';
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
  assert.equal(ack.message.status, 'sent');
  const msgId = ack.message.id;

  const delivered = await wsAlice.waitFor((m) => m.type === 'message:status' && m.messageId === msgId && m.status === 'delivered');
  assert.ok(delivered.deliveredAt);

  const bobNew = await wsBob.waitFor((m) => m.type === 'message:new' && m.message.id === msgId);
  assert.equal(bobNew.message.ciphertext, ciphertext);

  // Verify SQLite stores ONLY ciphertext (never plaintext)
  const rawDbRow = db.prepare('SELECT ciphertext FROM messages WHERE id = ?').get(msgId);
  assert.equal(rawDbRow.ciphertext, ciphertext);
  assert.ok(!rawDbRow.ciphertext.includes(secretPlaintext));
  console.log('  [PASS] SQLite stores ONLY ciphertext (zero plaintext leakage)');

  // Bob decrypts text
  const bobKey = await deriveKey(bobId.pair.privateKey, aliceId.publicKeyJwk, convId);
  const decryptedBuf = await crypto.webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(bobNew.message.iv, 'base64'), additionalData: aad },
    bobKey,
    Buffer.from(bobNew.message.ciphertext, 'base64')
  );
  assert.equal(new TextDecoder().decode(decryptedBuf), secretPlaintext);
  console.log('  [PASS] Recipient decrypted AES-GCM-256 message accurately');

  // 7. Read receipt (2 blue ticks with readAt timestamp)
  wsBob.send({ type: 'message:read', conversationId: convId });
  const readEvt = await wsAlice.waitFor((m) => m.type === 'message:status' && m.messageId === msgId && m.status === 'read');
  assert.ok(readEvt.readAt);
  console.log('  [PASS] Read receipt progression: sent -> delivered -> read (with timestamps)');

  // 8. Unencrypted binary attachment upload + authorized download byte-for-byte check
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

  assert.ok(uploadRes.attachment.id);
  assert.equal(uploadRes.attachment.originalName, 'report finale.bin');
  assert.equal(uploadRes.attachment.sizeBytes, sampleBytes.length);

  const dlRes = await fetch(`${baseUrl}/api/attachments/${uploadRes.attachment.id}?mode=download`, {
    headers: { Authorization: `Bearer ${bobReg.token}` }
  });
  assert.equal(dlRes.status, 200);
  const dlBytes = Buffer.from(await dlRes.arrayBuffer());
  assert.deepEqual(dlBytes, sampleBytes);
  console.log('  [PASS] Unencrypted attachment upload & download byte-for-byte intact');

  // 9. Offline presence update on disconnect
  wsBob.close();
  const offlineEvt = await wsAlice.waitFor((m) => m.type === 'presence:update' && m.userId === bobReg.user.id && m.online === false);
  assert.ok(offlineEvt.lastSeenAt);
  console.log('  [PASS] Clean disconnect broadcasts offline presence with lastSeenAt');

  wsAlice.close();
  console.log('All E2E tests passed!\n');
} finally {
  await close();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
}
