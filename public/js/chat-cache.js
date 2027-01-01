/**
 * Local Offline Chat Cache (`flux_chat_cache_v1` IndexedDB, isolated per `userId`).
 * Stores conversation metadata and E2EE ciphertext messages locally so Flux opens
 * conversations and message history instantaneously and remains readable offline.
 * Plaintext is NEVER persisted — messages are decrypted in RAM on load.
 */

const CHAT_DB_NAME = 'flux_chat_cache_v1';
const CONV_STORE = 'conversations';
const MSG_STORE = 'messages';

function openChatDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(CHAT_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CONV_STORE)) {
        const cs = db.createObjectStore(CONV_STORE, { keyPath: ['userId', 'id'] });
        cs.createIndex('byUser', 'userId', { unique: false });
      }
      if (!db.objectStoreNames.contains(MSG_STORE)) {
        const ms = db.createObjectStore(MSG_STORE, { keyPath: ['userId', 'id'] });
        ms.createIndex('byUser', 'userId', { unique: false });
        ms.createIndex('byUserConv', ['userId', 'conversationId'], { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function loadCachedConversations(userId) {
  if (!userId) return [];
  try {
    const db = await openChatDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(CONV_STORE, 'readonly');
      const req = tx.objectStore(CONV_STORE).index('byUser').getAll(userId);
      req.onsuccess = () => {
        const rows = (req.result || []).map((r) => r.data).filter(Boolean);
        rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        resolve(rows);
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveCachedConversations(userId, conversations) {
  if (!userId || !Array.isArray(conversations)) return;
  try {
    const db = await openChatDb();
    await new Promise((resolve) => {
      const tx = db.transaction(CONV_STORE, 'readwrite');
      const store = tx.objectStore(CONV_STORE);
      const idx = store.index('byUser');
      const keepIds = new Set(conversations.map((c) => c.id));
      const keysReq = idx.getAllKeys(userId);
      keysReq.onsuccess = () => {
        (keysReq.result || []).forEach((key) => {
          if (!keepIds.has(key[1])) store.delete(key);
        });
        for (const conv of conversations) {
          if (!conv?.id) continue;
          store.put({ userId, id: conv.id, updatedAt: conv.updatedAt || 0, data: conv });
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore quota/private-mode errors gracefully
  }
}

export async function loadCachedMessages(userId, conversationId) {
  if (!userId || !conversationId) return [];
  try {
    const db = await openChatDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(MSG_STORE, 'readonly');
      const req = tx.objectStore(MSG_STORE).index('byUserConv').getAll([userId, conversationId]);
      req.onsuccess = () => {
        const rows = (req.result || []).map((r) => r.data).filter(Boolean);
        rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        resolve(rows);
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveCachedMessages(userId, conversationId, messages) {
  if (!userId || !conversationId || !Array.isArray(messages)) return;
  try {
    const db = await openChatDb();
    await new Promise((resolve) => {
      const tx = db.transaction(MSG_STORE, 'readwrite');
      const store = tx.objectStore(MSG_STORE);
      for (const msg of messages) {
        if (!msg?.id) continue;
        store.put({
          userId,
          id: msg.id,
          conversationId,
          createdAt: msg.createdAt || 0,
          data: msg
        });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore
  }
}

export async function upsertCachedMessage(userId, msg) {
  if (!userId || !msg?.id || !msg?.conversationId) return;
  try {
    const db = await openChatDb();
    await new Promise((resolve) => {
      const tx = db.transaction(MSG_STORE, 'readwrite');
      tx.objectStore(MSG_STORE).put({
        userId,
        id: msg.id,
        conversationId: msg.conversationId,
        createdAt: msg.createdAt || 0,
        data: msg
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore
  }
}

export async function deleteCachedConversation(userId, conversationId, { deleteConvRow = false } = {}) {
  if (!userId || !conversationId) return;
  try {
    const db = await openChatDb();
    await new Promise((resolve) => {
      const tx = db.transaction([CONV_STORE, MSG_STORE], 'readwrite');
      const msgStore = tx.objectStore(MSG_STORE);
      const keysReq = msgStore.index('byUserConv').getAllKeys([userId, conversationId]);
      keysReq.onsuccess = () => {
        (keysReq.result || []).forEach((k) => msgStore.delete(k));
      };
      if (deleteConvRow) {
        tx.objectStore(CONV_STORE).delete([userId, conversationId]);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore
  }
}

export async function clearUserChatCache(userId) {
  if (!userId) return;
  try {
    const db = await openChatDb();
    await new Promise((resolve) => {
      const tx = db.transaction([CONV_STORE, MSG_STORE], 'readwrite');
      const cs = tx.objectStore(CONV_STORE);
      const ms = tx.objectStore(MSG_STORE);
      const cReq = cs.index('byUser').getAllKeys(userId);
      cReq.onsuccess = () => (cReq.result || []).forEach((k) => cs.delete(k));
      const mReq = ms.index('byUser').getAllKeys(userId);
      mReq.onsuccess = () => (mReq.result || []).forEach((k) => ms.delete(k));
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore
  }
}
