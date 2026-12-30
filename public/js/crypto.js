import { STORAGE_KEYS } from './config.js';

const IDB_NAME = 'flux_e2ee_v1';
const IDB_STORE = 'keys';
const CRYPTO_ALGO_LABEL = 'ECDH-P256-AES-GCM-256';

const derivedKeyCache = new Map();
let cachedIdentity = null;

function bufToBase64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBuf(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bufToHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB non disponibile in questo browser.'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Errore apertura IndexedDB'));
  });
}

async function idbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly');
    const req = tx.objectStore(IDB_STORE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function assertWebCrypto() {
  if (!window.crypto || !window.crypto.subtle) {
    throw new Error('Web Crypto API non disponibile: apri Flux su HTTPS o http://localhost.');
  }
}

export async function computeFingerprint(publicKeyJwk) {
  assertWebCrypto();
  const canonical = JSON.stringify({
    crv: publicKeyJwk.crv,
    kty: publicKeyJwk.kty,
    x: publicKeyJwk.x,
    y: publicKeyJwk.y
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return bufToHex(digest).slice(0, 32).toUpperCase();
}

export async function getOrCreateIdentityKeyPair() {
  assertWebCrypto();
  if (cachedIdentity) return cachedIdentity;

  const stored = await idbGet('identity_ecdh_p256');
  if (stored && stored.privateKey && stored.publicKeyJwk) {
    cachedIdentity = stored;
    return cachedIdentity;
  }

  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits', 'deriveKey']
  );

  const publicKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const fingerprint = await computeFingerprint(publicKeyJwk);

  const record = {
    privateKey: keyPair.privateKey,
    publicKey: keyPair.publicKey,
    publicKeyJwk,
    fingerprint
  };

  await idbSet('identity_ecdh_p256', record);
  derivedKeyCache.clear();
  cachedIdentity = record;
  return cachedIdentity;
}

async function deriveConversationKey(conversationId, peerPublicKeyJwk) {
  assertWebCrypto();
  const cacheKey = `${conversationId}:${peerPublicKeyJwk.x}:${peerPublicKeyJwk.y}`;
  if (derivedKeyCache.has(cacheKey)) {
    return derivedKeyCache.get(cacheKey);
  }

  const identity = await getOrCreateIdentityKeyPair();
  const peerPublicKey = await crypto.subtle.importKey(
    'jwk',
    peerPublicKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerPublicKey },
    identity.privateKey,
    256
  );

  const hkdfKey = await crypto.subtle.importKey(
    'raw',
    sharedBits,
    { name: 'HKDF' },
    false,
    ['deriveKey']
  );

  const aesKey = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: new TextEncoder().encode(`flux-e2ee-v1:${conversationId}`)
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  derivedKeyCache.set(cacheKey, aesKey);
  return aesKey;
}

export async function encryptTextMessage(conversationId, peerPublicKeyJwk, plaintext) {
  assertWebCrypto();
  if (!peerPublicKeyJwk) {
    throw new Error('Chiave pubblica del contatto mancante.');
  }
  const identity = await getOrCreateIdentityKeyPair();
  const key = await deriveConversationKey(conversationId, peerPublicKeyJwk);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(conversationId);
  const data = new TextEncoder().encode(plaintext);

  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    data
  );

  const peerFp = await computeFingerprint(peerPublicKeyJwk);
  return {
    ciphertext: bufToBase64(cipherBuf),
    iv: bufToBase64(iv),
    cryptoAlgo: CRYPTO_ALGO_LABEL,
    senderKeyFp: identity.fingerprint,
    recipientKeyFp: peerFp
  };
}

export async function decryptTextMessage(conversationId, peerPublicKeyJwk, ciphertextB64, ivB64) {
  assertWebCrypto();
  if (!peerPublicKeyJwk || !ciphertextB64 || !ivB64) {
    return { text: '', error: 'Dati di cifratura incompleti.' };
  }
  try {
    const key = await deriveConversationKey(conversationId, peerPublicKeyJwk);
    const iv = base64ToBuf(ivB64);
    const cipherBytes = base64ToBuf(ciphertextB64);
    const aad = new TextEncoder().encode(conversationId);

    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      key,
      cipherBytes
    );
    return { text: new TextDecoder().decode(plainBuf), error: null };
  } catch {
    return {
      text: '',
      error: 'Impossibile decifrare con le chiavi attuali di questo dispositivo.'
    };
  }
}

export async function computeSafetyCode(fpA, fpB) {
  if (!fpA || !fpB) return 'Non disponibile';
  const sorted = [fpA, fpB].sort().join(':');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sorted));
  const hex = bufToHex(digest).slice(0, 20).toUpperCase();
  return hex.match(/.{1,4}/g).join(' ');
}

export async function exportKeyBackupJson(passphrase) {
  assertWebCrypto();
  const identity = await getOrCreateIdentityKeyPair();
  const privateJwk = await crypto.subtle.exportKey('jwk', identity.privateKey);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  const wrapKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );

  const payload = JSON.stringify({ privateJwk, publicKeyJwk: identity.publicKeyJwk, fingerprint: identity.fingerprint });
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    wrapKey,
    new TextEncoder().encode(payload)
  );

  return JSON.stringify({
    format: 'flux-key-backup-v1',
    salt: bufToBase64(salt),
    iv: bufToBase64(iv),
    data: bufToBase64(encrypted)
  }, null, 2);
}

export async function importKeyBackupJson(jsonText, passphrase) {
  assertWebCrypto();
  const parsed = JSON.parse(jsonText);
  if (parsed.format !== 'flux-key-backup-v1') {
    throw new Error('Formato backup non riconosciuto.');
  }

  const salt = base64ToBuf(parsed.salt);
  const iv = base64ToBuf(parsed.iv);
  const data = base64ToBuf(parsed.data);

  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  const wrapKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );

  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, wrapKey, data);
  const inner = JSON.parse(new TextDecoder().decode(decrypted));

  const privateKey = await crypto.subtle.importKey(
    'jwk',
    inner.privateJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits', 'deriveKey']
  );
  const publicKey = await crypto.subtle.importKey(
    'jwk',
    inner.publicKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    []
  );

  const fingerprint = await computeFingerprint(inner.publicKeyJwk);
  const record = {
    privateKey,
    publicKey,
    publicKeyJwk: inner.publicKeyJwk,
    fingerprint
  };
  await idbSet('identity_ecdh_p256', record);
  derivedKeyCache.clear();
  cachedIdentity = record;
  return record;
}

// ==================== OPTIONAL CLIENT PIN (PBKDF2) ====================
export function getPinConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.PIN_CONFIG);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function clearPinConfig() {
  localStorage.removeItem(STORAGE_KEYS.PIN_CONFIG);
}

export async function setPinCode(pin) {
  assertWebCrypto();
  if (!/^\d{4,6}$/.test(pin)) {
    throw new Error('Il PIN deve contenere da 4 a 6 cifre.');
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(pin),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    baseKey,
    256
  );
  const config = {
    length: pin.length,
    salt: bufToBase64(salt),
    hash: bufToBase64(bits)
  };
  localStorage.setItem(STORAGE_KEYS.PIN_CONFIG, JSON.stringify(config));
  return config;
}

export async function verifyPinCode(pin) {
  const config = getPinConfig();
  if (!config) return true;
  assertWebCrypto();
  const salt = base64ToBuf(config.salt);
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(pin),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    baseKey,
    256
  );
  return bufToBase64(bits) === config.hash;
}
