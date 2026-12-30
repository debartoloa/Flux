import { STORAGE_KEYS } from './config.js';

const IDB_NAME = 'flux_e2ee_v1';
const IDB_STORE = 'keys';
const LEGACY_KEY_ID = 'identity_ecdh_p256';
const CRYPTO_ALGO_LABEL = 'ECDH-P256-AES-GCM-256';
const VAULT_KDF_ITERATIONS = 210000;

const derivedKeyCache = new Map();
let activeUserId = null;
let activeIdentity = null;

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

function userKeySlot(userId) {
  return `${LEGACY_KEY_ID}:${userId}`;
}

export function clearActiveIdentity() {
  activeUserId = null;
  activeIdentity = null;
  derivedKeyCache.clear();
}

export function getActiveIdentity() {
  return activeIdentity;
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

export async function generateIdentityKeyPair() {
  assertWebCrypto();
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits', 'deriveKey']
  );
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const fingerprint = await computeFingerprint(publicKeyJwk);
  return {
    privateKey: keyPair.privateKey,
    publicKey: keyPair.publicKey,
    publicKeyJwk,
    fingerprint
  };
}

export async function persistIdentityForUser(userId, record) {
  if (!userId || !record?.privateKey || !record?.publicKeyJwk) {
    throw new Error('Identità crittografica non valida.');
  }
  await idbSet(userKeySlot(userId), record);
  activeUserId = userId;
  activeIdentity = record;
  derivedKeyCache.clear();
  return record;
}

/**
 * Loads the stored local identity key for userId without ever generating a new one.
 * Automatically migrates a matching legacy key (v0.1/v0.2) into the per-user slot.
 */
export async function loadLocalIdentity(userId, expectedFingerprint = null) {
  assertWebCrypto();
  if (!userId) return null;

  if (activeIdentity && activeUserId === userId) {
    if (!expectedFingerprint || activeIdentity.fingerprint === expectedFingerprint) {
      return activeIdentity;
    }
  }

  const stored = await idbGet(userKeySlot(userId));
  if (stored?.privateKey && stored?.publicKeyJwk) {
    if (!expectedFingerprint || stored.fingerprint === expectedFingerprint) {
      activeUserId = userId;
      activeIdentity = stored;
      derivedKeyCache.clear();
      return stored;
    }
  }

  // Non-destructive migration from pre-v0.3 single-slot IndexedDB key
  const legacy = await idbGet(LEGACY_KEY_ID);
  if (legacy?.privateKey && legacy?.publicKeyJwk) {
    if (!expectedFingerprint || legacy.fingerprint === expectedFingerprint) {
      await persistIdentityForUser(userId, legacy);
      return legacy;
    }
  }

  return null;
}

/**
 * Zero-knowledge client-side encrypted Key Vault (PBKDF2-SHA256 + AES-GCM-256).
 * Encrypts the ECDH P-256 private key so other devices can recover full message history.
 */
export async function createEncryptedKeyVault(identity, secret, username, usesAccountPassword = true) {
  assertWebCrypto();
  if (!identity?.privateKey || !identity?.publicKeyJwk) {
    throw new Error('Nessuna chiave locale da cifrare.');
  }
  if (!secret || String(secret).length < 4) {
    throw new Error('La passphrase del vault deve contenere almeno 4 caratteri.');
  }

  const privateJwk = await crypto.subtle.exportKey('jwk', identity.privateKey);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(`flux-vault-v1:${String(username || '').toLowerCase()}`);

  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(secret)),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  const wrapKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: VAULT_KDF_ITERATIONS, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );

  const payload = JSON.stringify({
    privateJwk,
    publicKeyJwk: identity.publicKeyJwk,
    fingerprint: identity.fingerprint
  });

  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    wrapKey,
    new TextEncoder().encode(payload)
  );

  return {
    version: 1,
    kdf: 'PBKDF2-SHA256',
    iterations: VAULT_KDF_ITERATIONS,
    salt: bufToBase64(salt),
    iv: bufToBase64(iv),
    ciphertext: bufToBase64(cipherBuf),
    fingerprint: identity.fingerprint,
    usesAccountPassword: Boolean(usesAccountPassword)
  };
}

/**
 * Decrypts a server-synced Key Vault on any device and stores the recovered
 * private key locally in IndexedDB under userId.
 */
export async function unlockEncryptedKeyVault(vault, secret, username, userId) {
  assertWebCrypto();
  if (!vault || vault.version !== 1 || !vault.salt || !vault.iv || !vault.ciphertext) {
    throw new Error('Formato Key Vault non valido.');
  }

  const salt = base64ToBuf(vault.salt);
  const iv = base64ToBuf(vault.iv);
  const cipherBytes = base64ToBuf(vault.ciphertext);
  const iterations = Number(vault.iterations || VAULT_KDF_ITERATIONS);
  const aad = new TextEncoder().encode(`flux-vault-v1:${String(username || '').toLowerCase()}`);

  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(secret)),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  const wrapKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );

  let plainBuf;
  try {
    plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      wrapKey,
      cipherBytes
    );
  } catch {
    throw new Error('Passphrase del Key Vault non corretta.');
  }

  const inner = JSON.parse(new TextDecoder().decode(plainBuf));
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

  if (vault.fingerprint && fingerprint !== vault.fingerprint) {
    throw new Error('Verifica integrità chiave fallita (fingerprint non coerente).');
  }

  const record = {
    privateKey,
    publicKey,
    publicKeyJwk: inner.publicKeyJwk,
    fingerprint
  };

  if (userId) {
    await persistIdentityForUser(userId, record);
  } else {
    activeIdentity = record;
    derivedKeyCache.clear();
  }
  return record;
}

async function deriveConversationKey(conversationId, peerPublicKeyJwk) {
  assertWebCrypto();
  if (!activeIdentity?.privateKey) {
    throw new Error('Chiave privata non sbloccata su questo dispositivo.');
  }

  const cacheKey = `${activeIdentity.fingerprint}:${conversationId}:${peerPublicKeyJwk.x}:${peerPublicKeyJwk.y}`;
  if (derivedKeyCache.has(cacheKey)) {
    return derivedKeyCache.get(cacheKey);
  }

  const peerPublicKey = await crypto.subtle.importKey(
    'jwk',
    peerPublicKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerPublicKey },
    activeIdentity.privateKey,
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
  if (!activeIdentity?.privateKey) {
    throw new Error('Sblocca prima il Key Vault per inviare messaggi cifrati.');
  }
  if (!peerPublicKeyJwk) {
    throw new Error('Chiave pubblica del contatto mancante.');
  }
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
    senderKeyFp: activeIdentity.fingerprint,
    recipientKeyFp: peerFp
  };
}

export async function decryptTextMessage(conversationId, peerPublicKeyJwk, ciphertextB64, ivB64) {
  assertWebCrypto();
  if (!activeIdentity?.privateKey) {
    return { text: '', error: 'Sblocca il Key Vault nelle Impostazioni per leggere questo messaggio.' };
  }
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
  if (!activeIdentity?.privateKey) {
    throw new Error('Nessuna chiave attiva da esportare.');
  }
  const privateJwk = await crypto.subtle.exportKey('jwk', activeIdentity.privateKey);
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

  const payload = JSON.stringify({
    privateJwk,
    publicKeyJwk: activeIdentity.publicKeyJwk,
    fingerprint: activeIdentity.fingerprint
  });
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

export async function importKeyBackupJson(jsonText, passphrase, userId) {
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

  if (userId) {
    await persistIdentityForUser(userId, record);
  } else {
    activeIdentity = record;
    derivedKeyCache.clear();
  }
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
