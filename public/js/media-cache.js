/**
 * Hybrid Local Media Cache (`flux_media_v1` IndexedDB).
 * Caches images, voice messages, and downloaded attachments directly on the device
 * so they open instantaneously offline and remain playable/viewable even after
 * server-side TTL expiration (default 30 days) frees Cloudflare D1/R2 space.
 */

const MEDIA_DB_NAME = 'flux_media_v1';
const MEDIA_STORE = 'media';

const sessionObjectUrls = new Map();
const inflightFetches = new Map();

function openMediaDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(MEDIA_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(MEDIA_STORE)) {
        const store = db.createObjectStore(MEDIA_STORE, { keyPath: 'id' });
        store.createIndex('conversationId', 'conversationId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getLocalMedia(attachmentId) {
  if (!attachmentId) return null;
  try {
    const db = await openMediaDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(MEDIA_STORE, 'readonly');
      const req = tx.objectStore(MEDIA_STORE).get(attachmentId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function saveLocalMedia(meta, blob) {
  if (!meta?.id || !(blob instanceof Blob)) return;
  try {
    const db = await openMediaDb();
    await new Promise((resolve) => {
      const tx = db.transaction(MEDIA_STORE, 'readwrite');
      tx.objectStore(MEDIA_STORE).put({
        id: meta.id,
        conversationId: meta.conversationId || '',
        originalName: meta.originalName || 'file',
        mimeType: meta.mimeType || blob.type || 'application/octet-stream',
        sizeBytes: blob.size || meta.sizeBytes || 0,
        blob,
        savedAt: Date.now()
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    if (!sessionObjectUrls.has(meta.id)) {
      sessionObjectUrls.set(meta.id, URL.createObjectURL(blob));
    }
  } catch {
    // Quota exceeded or private browsing — fail gracefully without breaking chat
  }
}

/**
 * Resolves a local `blob:` ObjectURL for an attachment:
 * 1. Returns instant cached ObjectURL from memory or IndexedDB.
 * 2. Otherwise fetches from `remoteUrl`, caches the Blob in IndexedDB, and returns the ObjectURL.
 * Returns `{ url, fromCache, expired }` (`expired: true` when server returned 410 Gone and not cached locally).
 */
export async function resolveLocalMediaUrl(attachment, remoteUrl) {
  if (!attachment?.id) return { url: remoteUrl, fromCache: false, expired: false };

  const memUrl = sessionObjectUrls.get(attachment.id);
  if (memUrl) return { url: memUrl, fromCache: true, expired: false };

  const cached = await getLocalMedia(attachment.id);
  if (cached?.blob instanceof Blob) {
    const url = URL.createObjectURL(cached.blob);
    sessionObjectUrls.set(attachment.id, url);
    return { url, fromCache: true, expired: false };
  }

  // Not cached locally: if metadata already knows server purged it, skip network round-trip
  if (attachment.purgedAt) {
    return { url: null, fromCache: false, expired: true };
  }

  if (inflightFetches.has(attachment.id)) {
    return inflightFetches.get(attachment.id);
  }

  const task = (async () => {
    try {
      const res = await fetch(remoteUrl);
      if (res.status === 410 || res.status === 404) {
        return { url: null, fromCache: false, expired: true };
      }
      if (!res.ok) {
        return { url: remoteUrl, fromCache: false, expired: false };
      }
      const blob = await res.blob();
      await saveLocalMedia(attachment, blob);
      const url = sessionObjectUrls.get(attachment.id) || URL.createObjectURL(blob);
      sessionObjectUrls.set(attachment.id, url);
      return { url, fromCache: false, expired: false };
    } catch {
      return { url: remoteUrl, fromCache: false, expired: false };
    } finally {
      inflightFetches.delete(attachment.id);
    }
  })();

  inflightFetches.set(attachment.id, task);
  return task;
}

export async function deleteConversationMedia(conversationId) {
  if (!conversationId) return;
  try {
    const db = await openMediaDb();
    const ids = await new Promise((resolve) => {
      const tx = db.transaction(MEDIA_STORE, 'readwrite');
      const store = tx.objectStore(MEDIA_STORE);
      const idx = store.index('conversationId');
      const req = idx.getAllKeys(conversationId);
      req.onsuccess = () => {
        const keys = req.result || [];
        keys.forEach((k) => store.delete(k));
        resolve(keys);
      };
      req.onerror = () => resolve([]);
    });
    ids.forEach((id) => {
      const u = sessionObjectUrls.get(id);
      if (u) {
        URL.revokeObjectURL(u);
        sessionObjectUrls.delete(id);
      }
    });
  } catch {
    // ignore
  }
}

export async function getLocalMediaStats() {
  try {
    const db = await openMediaDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(MEDIA_STORE, 'readonly');
      const req = tx.objectStore(MEDIA_STORE).getAll();
      req.onsuccess = () => {
        const rows = req.result || [];
        const totalBytes = rows.reduce((sum, r) => sum + Number(r.sizeBytes || 0), 0);
        resolve({ count: rows.length, totalBytes });
      };
      req.onerror = () => resolve({ count: 0, totalBytes: 0 });
    });
  } catch {
    return { count: 0, totalBytes: 0 };
  }
}

export async function clearAllLocalMedia() {
  sessionObjectUrls.forEach((u) => URL.revokeObjectURL(u));
  sessionObjectUrls.clear();
  try {
    const db = await openMediaDb();
    await new Promise((resolve) => {
      const tx = db.transaction(MEDIA_STORE, 'readwrite');
      tx.objectStore(MEDIA_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore
  }
}
