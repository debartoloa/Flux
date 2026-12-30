import { store } from './state.js';

const REQUEST_TIMEOUT_MS = 15000;

export async function apiRequest(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs || REQUEST_TIMEOUT_MS);

  const headers = { ...(options.headers || {}) };
  if (store.token && !headers.Authorization) {
    headers.Authorization = `Bearer ${store.token}`;
  }

  let body = options.body;
  if (body && typeof body === 'object' && !(body instanceof Blob) && !(body instanceof ArrayBuffer)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }

  try {
    const res = await fetch(path, {
      method: options.method || 'GET',
      headers,
      body,
      signal: controller.signal
    });

    const contentType = res.headers.get('content-type') || '';
    const isJson = contentType.includes('application/json');
    const data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '');

    if (!res.ok) {
      const msg = (data && data.error) ? data.error : `Errore server HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }

    return data;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('Timeout della richiesta: il server non risponde.');
    }
    if (err.status) throw err;
    throw new Error('Errore di rete: impossibile contattare il server.');
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Direct binary upload of unencrypted attachments with progress callback.
 */
export function uploadAttachment(conversationId, file, onProgress = () => {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/attachments', true);

    if (store.token) {
      xhr.setRequestHeader('Authorization', `Bearer ${store.token}`);
    }
    xhr.setRequestHeader('X-Conversation-Id', conversationId);
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || 'attachment.bin'));
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    });

    xhr.addEventListener('load', () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        // ignore
      }
      if (xhr.status >= 200 && xhr.status < 300 && data?.attachment) {
        onProgress(100);
        resolve(data.attachment);
      } else {
        reject(new Error(data?.error || `Upload fallito (HTTP ${xhr.status}).`));
      }
    });

    xhr.addEventListener('error', () => {
      reject(new Error('Errore di rete durante il caricamento del file.'));
    });

    xhr.addEventListener('abort', () => {
      reject(new Error('Caricamento annullato.'));
    });

    xhr.send(file);
  });
}

export function buildAttachmentUrl(attachmentId, mode = 'download') {
  const tokenParam = store.token ? `&token=${encodeURIComponent(store.token)}` : '';
  return `/api/attachments/${encodeURIComponent(attachmentId)}?mode=${encodeURIComponent(mode)}${tokenParam}`;
}
