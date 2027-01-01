import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB

const INLINE_PREVIEW_MIME_PREFIXES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/plain',
  'audio/'
];

export function sanitizeFilename(rawName) {
  let decoded = 'file';
  if (rawName && typeof rawName === 'string') {
    try {
      decoded = decodeURIComponent(rawName);
    } catch {
      decoded = rawName;
    }
  }
  // Remove directory components, control characters, and reserved chars
  const base = path.basename(decoded.replace(/\\/g, '/'));
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '_')
    .trim()
    .slice(0, 180);
  return cleaned || 'attachment.bin';
}

export function isConversationMember(db, conversationId, userId) {
  const row = db.prepare(
    'SELECT id, user_a_id, user_b_id FROM conversations WHERE id = ?'
  ).get(conversationId);
  if (!row) return null;
  if (row.user_a_id !== userId && row.user_b_id !== userId) return null;
  return row;
}

export function canPreviewInline(mimeType) {
  if (!mimeType) return false;
  const lower = mimeType.toLowerCase().split(';')[0].trim();
  return INLINE_PREVIEW_MIME_PREFIXES.includes(lower);
}

/**
 * Stream an unencrypted binary attachment directly to disk.
 * Preserves original filename and MIME type in SQLite.
 */
export function handleUploadStream(req, db, user, uploadDir, maxBytes = DEFAULT_MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(uploadDir, { recursive: true });

    const conversationId = String(req.headers['x-conversation-id'] || '').trim();
    if (!conversationId) {
      reject({ status: 400, message: 'Missing X-Conversation-Id header.' });
      return;
    }

    const conv = isConversationMember(db, conversationId, user.id);
    if (!conv) {
      reject({ status: 403, message: 'Forbidden: not a member of this conversation.' });
      return;
    }

    const contentLength = Number(req.headers['content-length'] || 0);
    if (contentLength > maxBytes) {
      reject({ status: 413, message: `File exceeds maximum size of ${Math.round(maxBytes / (1024 * 1024))} MB.` });
      return;
    }

    const originalName = sanitizeFilename(req.headers['x-file-name']);
    const mimeType = String(req.headers['content-type'] || 'application/octet-stream')
      .split(';')[0]
      .trim() || 'application/octet-stream';

    const attachmentId = crypto.randomUUID();
    const ext = path.extname(originalName).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 16);
    const storedName = `${attachmentId}${ext}`;
    const fullPath = path.join(uploadDir, storedName);

    const writeStream = fs.createWriteStream(fullPath);
    let totalBytes = 0;
    let aborted = false;

    const cleanupAndReject = (status, message) => {
      if (aborted) return;
      aborted = true;
      writeStream.destroy();
      fs.unlink(fullPath, () => {});
      reject({ status, message });
    };

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.pause();
        cleanupAndReject(413, `File exceeds maximum size of ${Math.round(maxBytes / (1024 * 1024))} MB.`);
      }
    });

    req.on('aborted', () => {
      cleanupAndReject(400, 'Upload stream aborted by client.');
    });

    req.on('error', () => {
      cleanupAndReject(500, 'Upload stream error.');
    });

    writeStream.on('error', () => {
      cleanupAndReject(500, 'Failed to write attachment to storage.');
    });

    writeStream.on('finish', () => {
      if (aborted) return;
      if (totalBytes === 0) {
        cleanupAndReject(400, 'Cannot upload an empty file.');
        return;
      }
      const createdAt = Date.now();
      db.prepare(`
        INSERT INTO attachments (id, conversation_id, uploader_id, original_name, stored_name, mime_type, size_bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(attachmentId, conversationId, user.id, originalName, storedName, mimeType, totalBytes, createdAt);

      resolve({
        id: attachmentId,
        conversationId,
        originalName,
        mimeType,
        sizeBytes: totalBytes,
        createdAt,
        url: `/api/attachments/${attachmentId}`
      });
    });

    req.pipe(writeStream);
  });
}

export function handleAttachmentDownload(req, res, db, user, uploadDir, attachmentId, mode) {
  const row = db.prepare(`
    SELECT a.*, c.user_a_id, c.user_b_id
    FROM attachments a
    JOIN conversations c ON c.id = a.conversation_id
    WHERE a.id = ?
  `).get(attachmentId);

  if (!row) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Attachment not found.' }));
    return;
  }

  if (row.user_a_id !== user.id && row.user_b_id !== user.id) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Forbidden.' }));
    return;
  }

  if (row.purged_at) {
    res.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Media scaduto sul server (disponibile solo sui dispositivi che lo hanno già salvato).' }));
    return;
  }

  const safeStored = path.basename(row.stored_name);
  const fullPath = path.join(uploadDir, safeStored);
  if (!fs.existsSync(fullPath)) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Attachment file missing on server storage.' }));
    return;
  }

  const stat = fs.statSync(fullPath);
  const allowInline = mode === 'preview' && canPreviewInline(row.mime_type);
  const dispositionType = allowInline ? 'inline' : 'attachment';
  const asciiFallback = row.original_name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  const utf8Encoded = encodeURIComponent(row.original_name);
  const baseHeaders = {
    'Content-Type': row.mime_type || 'application/octet-stream',
    'Content-Disposition': `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=3600'
  };

  const rangeHeader = req.headers.range;
  let stream;
  if (rangeHeader && stat.size > 0) {
    const m = String(rangeHeader).trim().match(/^bytes=(\d*)-(\d*)$/i);
    if (m) {
      let start = m[1] ? Number(m[1]) : NaN;
      let end = m[2] ? Number(m[2]) : NaN;
      if (Number.isNaN(start)) {
        start = Math.max(0, stat.size - end);
        end = stat.size - 1;
      } else if (Number.isNaN(end) || end >= stat.size) {
        end = stat.size - 1;
      }
      if (start < 0 || start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`
      });
      stream = fs.createReadStream(fullPath, { start, end });
    }
  }

  if (!stream) {
    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': stat.size
    });
    stream = fs.createReadStream(fullPath);
  }
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500);
    }
    res.end();
  });
  stream.pipe(res);
}
