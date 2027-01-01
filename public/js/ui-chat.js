import { buildAttachmentUrl } from './api.js';
import { resolveLocalMediaUrl } from './media-cache.js';
import { store } from './state.js';

export function formatTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
}

export function formatDateTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('it-IT', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export function formatDateLabel(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return 'Oggi';
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Ieri';
  return d.toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatLastSeen(online, lastSeenAt) {
  if (online) return 'online';
  if (!lastSeenAt) return 'offline';
  const diffSec = Math.floor((Date.now() - lastSeenAt) / 1000);
  if (diffSec < 60) return 'ultimo accesso ora';
  if (diffSec < 3600) return `ultimo accesso ${Math.floor(diffSec / 60)} min fa`;
  return `ultimo accesso ${formatDateTime(lastSeenAt)}`;
}

function getInitials(name) {
  const parts = String(name || '?').trim().split(/\s+/);
  return parts.length >= 2
    ? (parts[0][0] + parts[1][0]).toUpperCase()
    : parts[0].slice(0, 2).toUpperCase();
}

function parseVoiceDurationHint(filename) {
  const m = String(filename || '').match(/vocale-(\d+)m(\d+)s/i);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function formatVoiceSec(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function buildVoiceBarHeights(seedStr, count = 28) {
  let h = 2166136261;
  const s = String(seedStr || 'flux');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const bars = [];
  for (let i = 0; i < count; i++) {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    const norm = ((h >>> 0) % 100) / 100;
    // Slight natural envelope so edges taper like real speech
    const env = 0.55 + 0.45 * Math.sin((i / (count - 1)) * Math.PI);
    bars.push(Math.round(24 + norm * env * 74));
  }
  return bars;
}

let activeVoicePlayback = null;

function stopActiveVoicePlayback() {
  if (!activeVoicePlayback) return;
  try {
    activeVoicePlayback.audio.pause();
  } catch { /* ignore */ }
  activeVoicePlayback.setPlayingUi(false);
  activeVoicePlayback = null;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function tickSvg(status) {
  if (status === 'read') {
    return `<span class="tick-icon is-read" title="Letto">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M18 6 7 17l-5-5"></path>
        <path d="m22 10-7.5 7.5L13 16"></path>
      </svg>
    </span>`;
  }
  if (status === 'delivered') {
    return `<span class="tick-icon" title="Consegnato">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M18 6 7 17l-5-5"></path>
        <path d="m22 10-7.5 7.5L13 16"></path>
      </svg>
    </span>`;
  }
  return `<span class="tick-icon" title="Inviato al server">
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M20 6 9 17l-5-5"></path>
    </svg>
  </span>`;
}

export function bindScrollableHoverFix() {
  document.querySelectorAll('.scrollable').forEach((node) => {
    if (node.dataset.scrollBound) return;
    node.dataset.scrollBound = '1';
    node.addEventListener('mouseenter', () => {
      node.classList.add('scroll-hover');
      node.scrollTop = node.scrollTop;
    });
    node.addEventListener('mouseleave', () => {
      node.classList.remove('scroll-hover');
      node.scrollTop = node.scrollTop;
    });
  });
}

export function applyAvatarToElement(el, user) {
  if (!el) return;
  const label = user?.displayName || user?.username || '?';
  el.style.background = user?.avatarColor || '#3b82f6';
  if (user?.avatarUrl) {
    el.innerHTML = `<img class="avatar-img" src="${escapeHtml(user.avatarUrl)}" alt="${escapeHtml(label)}">`;
  } else {
    el.textContent = getInitials(label);
  }
}

export function renderMeHeader() {
  const meAvatar = document.getElementById('me-avatar');
  const meName = document.getElementById('me-displayname');
  if (!store.user) return;
  applyAvatarToElement(meAvatar, store.user);
  meName.textContent = store.user.displayName || store.user.username;
}

export function renderWsStatus(status) {
  const pill = document.getElementById('ws-status-pill');
  const text = document.getElementById('ws-status-text');
  pill.classList.toggle('is-online', status === 'connected');
  if (status === 'connected') text.textContent = 'Connesso';
  else if (status === 'connecting') text.textContent = 'Connessione...';
  else text.textContent = 'Offline';
}

export function renderChatList({ filterText = '', onSelectConversation, onLongPressConversation = () => {} }) {
  const listEl = document.getElementById('chat-list');
  const q = filterText.trim().toLowerCase();

  const items = store.conversations.filter((conv) => {
    if (!q) return true;
    const name = `${conv.peer?.displayName || ''} ${conv.peer?.username || ''}`.toLowerCase();
    return name.includes(q);
  });

  if (items.length === 0) {
    listEl.innerHTML = `
      <div class="loading-inline" style="padding:28px 16px;text-align:center;">
        <span>${q ? 'Nessuna conversazione trovata.' : 'Nessuna chat attiva. Tocca "+" per iniziare.'}</span>
      </div>`;
    return;
  }

  listEl.innerHTML = items.map((conv) => {
    const peer = conv.peer || {};
    const online = store.onlineUsers.has(peer.id) || Boolean(peer.online);
    const isTyping = Boolean(store.typingByConv.get(conv.id));
    const isSelected = conv.id === store.activeConversationId;
    const lastMsg = conv.lastMessage;

    let previewText = 'Nuova conversazione';
    if (isTyping) {
      previewText = 'sta scrivendo...';
    } else if (lastMsg) {
      const dec = store.decryptedCache.get(lastMsg.id);
      if (lastMsg.attachment && !lastMsg.ciphertext) {
        const isAudio = String(lastMsg.attachment.mimeType || '').toLowerCase().startsWith('audio/');
        previewText = isAudio ? '🎤 Messaggio vocale' : `📎 ${lastMsg.attachment.originalName}`;
      } else if (dec?.text) {
        previewText = dec.text;
      } else if (dec?.error) {
        previewText = '🔒 Messaggio cifrato';
      } else if (lastMsg.ciphertext) {
        previewText = '🔒 Messaggio cifrato';
      }
    }

    const timeText = lastMsg ? formatTime(lastMsg.createdAt) : '';
    const unread = conv.unreadCount || 0;

    const avatarContent = peer.avatarUrl
      ? `<img class="avatar-img" src="${escapeHtml(peer.avatarUrl)}" alt="${escapeHtml(peer.displayName || peer.username)}">`
      : escapeHtml(getInitials(peer.displayName || peer.username));

    return `
      <button type="button" class="chat-list-item ${isSelected ? 'is-selected' : ''}" data-conv-id="${escapeHtml(conv.id)}">
        <div class="avatar-wrap">
          <div class="avatar" style="background:${escapeHtml(peer.avatarColor || '#3b82f6')}">${avatarContent}</div>
          <span class="presence-dot ${online ? 'is-online' : ''}"></span>
        </div>
        <div class="chat-item-body">
          <div class="chat-item-top">
            <span class="chat-item-name">${escapeHtml(peer.displayName || peer.username)}</span>
            <span class="chat-item-time">${escapeHtml(timeText)}</span>
          </div>
          <div class="chat-item-bottom">
            <span class="chat-item-preview ${isTyping ? 'is-typing' : ''}">${escapeHtml(previewText)}</span>
            ${unread > 0 ? `<span class="unread-badge">${unread > 99 ? '99+' : unread}</span>` : ''}
          </div>
        </div>
      </button>`;
  }).join('');

  listEl.querySelectorAll('.chat-list-item').forEach((btn) => {
    const convId = btn.dataset.convId;
    let pressTimer = null;
    let longPressed = false;
    let startX = 0;
    let startY = 0;

    function cancelPress() {
      if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
      btn.classList.remove('is-pressing');
    }

    btn.addEventListener('pointerdown', (e) => {
      if (e.button === 2) return;
      longPressed = false;
      startX = e.clientX;
      startY = e.clientY;
      btn.classList.add('is-pressing');
      pressTimer = setTimeout(() => {
        pressTimer = null;
        longPressed = true;
        btn.classList.remove('is-pressing');
        navigator.vibrate?.(18);
        onLongPressConversation(convId);
      }, 480);
    });

    btn.addEventListener('pointermove', (e) => {
      if (!pressTimer) return;
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > 10) {
        cancelPress();
      }
    });

    btn.addEventListener('pointerup', cancelPress);
    btn.addEventListener('pointercancel', cancelPress);
    btn.addEventListener('pointerleave', cancelPress);

    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      cancelPress();
      onLongPressConversation(convId);
    });

    btn.addEventListener('click', (e) => {
      if (longPressed) {
        e.preventDefault();
        longPressed = false;
        return;
      }
      onSelectConversation(convId);
    });
  });
}

export function renderActiveHeader(conv) {
  const peer = conv?.peer;
  if (!peer) return;
  const avatar = document.getElementById('peer-avatar');
  const name = document.getElementById('peer-name');
  const presence = document.getElementById('peer-presence');

  applyAvatarToElement(avatar, peer);
  name.textContent = peer.displayName || peer.username;

  const isTyping = Boolean(store.typingByConv.get(conv.id));
  const online = store.onlineUsers.has(peer.id) || Boolean(peer.online);
  presence.classList.toggle('is-typing', isTyping);
  presence.classList.toggle('is-online', !isTyping && online);

  if (isTyping) {
    presence.textContent = 'sta scrivendo...';
  } else {
    presence.textContent = formatLastSeen(online, peer.lastSeenAt);
  }
}

export function renderMessages(conv, { onOpenLightbox, scrollToBottom = false }) {
  const listEl = document.getElementById('messages-list');
  const scrollArea = document.getElementById('messages-scroll');
  const typingBubble = document.getElementById('typing-bubble');
  const msgs = store.messagesByConv.get(conv.id) || [];

  const wasNearBottom = scrollArea.scrollHeight - scrollArea.scrollTop - scrollArea.clientHeight < 120;

  let lastDate = '';
  const html = msgs.map((msg) => {
    const mine = store.user && msg.senderId === store.user.id;
    const dateLabel = formatDateLabel(msg.createdAt);
    let divider = '';
    if (dateLabel !== lastDate) {
      lastDate = dateLabel;
      divider = `<div class="date-divider">${escapeHtml(dateLabel)}</div>`;
    }

    let attachmentHtml = '';
    if (msg.attachment) {
      const att = msg.attachment;
      const mime = (att.mimeType || '').toLowerCase();
      const previewUrl = buildAttachmentUrl(att.id, 'preview');
      const downloadUrl = buildAttachmentUrl(att.id, 'download');

      if (mime.startsWith('image/')) {
        attachmentHtml = `
          <div class="att-image-wrap" data-att-id="${escapeHtml(att.id)}" data-preview-type="image" data-url="${escapeHtml(previewUrl)}" data-dl="${escapeHtml(downloadUrl)}" data-name="${escapeHtml(att.originalName)}">
            <img data-local-img="${escapeHtml(att.id)}" alt="${escapeHtml(att.originalName)}" loading="lazy">
          </div>
          <div class="att-card" style="padding:6px 8px;">
            <div class="att-info">
              <div class="att-name">${escapeHtml(att.originalName)}</div>
              <div class="att-size">${escapeHtml(formatFileSize(att.sizeBytes))} · salvato in locale</div>
            </div>
            <a class="btn-secondary btn-xs" data-local-dl="${escapeHtml(att.id)}" href="${escapeHtml(downloadUrl)}" download="${escapeHtml(att.originalName)}">Scarica</a>
          </div>`;
      } else if (mime.startsWith('audio/')) {
        const bars = buildVoiceBarHeights(att.id, 28);
        const hintSec = parseVoiceDurationHint(att.originalName);
        const initialTime = hintSec ? formatVoiceSec(hintSec) : '0:00';
        attachmentHtml = `
          <div class="voice-player" data-att-id="${escapeHtml(att.id)}" data-voice-url="${escapeHtml(previewUrl)}" data-voice-hint="${hintSec || 0}">
            <button type="button" class="voice-play-btn" aria-label="Riproduci messaggio vocale">
              <svg class="voice-icon-play" viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <polygon points="6 4 20 12 6 20 6 4"></polygon>
              </svg>
              <svg class="voice-icon-pause" viewBox="0 0 24 24" width="18" height="18" fill="currentColor" hidden>
                <rect x="6" y="4" width="4" height="16" rx="1"></rect>
                <rect x="14" y="4" width="4" height="16" rx="1"></rect>
              </svg>
            </button>
            <div class="voice-wave-col">
              <div class="voice-wave-bars" role="slider" aria-label="Avanzamento vocale" tabindex="0">
                ${bars.map((pct, idx) => `<span class="voice-bar" data-bar-idx="${idx}" style="height:${pct}%"></span>`).join('')}
              </div>
              <div class="voice-meta-row">
                <span class="voice-time-label">${escapeHtml(initialTime)}</span>
                <button type="button" class="voice-speed-btn" title="Velocità riproduzione">1×</button>
              </div>
            </div>
          </div>`;
      } else {
        const isPdf = mime === 'application/pdf';
        attachmentHtml = `
          <div class="att-card">
            <div class="att-icon">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                <polyline points="14 2 14 8 20 8"></polyline>
              </svg>
            </div>
            <div class="att-info">
              <div class="att-name">${escapeHtml(att.originalName)}</div>
              <div class="att-size">${escapeHtml(formatFileSize(att.sizeBytes))} · non cifrato</div>
            </div>
            <div class="att-actions">
              ${isPdf ? `<button type="button" class="btn-secondary btn-xs" data-preview-type="pdf" data-url="${escapeHtml(previewUrl)}" data-dl="${escapeHtml(downloadUrl)}" data-name="${escapeHtml(att.originalName)}">Apri</button>` : ''}
              <a class="btn-secondary btn-xs" href="${escapeHtml(downloadUrl)}" download="${escapeHtml(att.originalName)}">Scarica</a>
            </div>
          </div>`;
      }
    }

    let textHtml = '';
    if (msg.ciphertext) {
      const dec = store.decryptedCache.get(msg.id);
      if (dec?.error) {
        textHtml = `<div class="msg-text is-error">🔒 ${escapeHtml(dec.error)}</div>`;
      } else if (dec?.text !== undefined) {
        textHtml = `<div class="msg-text">${escapeHtml(dec.text)}</div>`;
      } else {
        textHtml = `<div class="msg-text is-error">Decifratura in corso...</div>`;
      }
    }

    const receiptSummary = mine
      ? `Inviato: ${formatDateTime(msg.createdAt)} · Consegnato: ${formatDateTime(msg.deliveredAt)} · Letto: ${formatDateTime(msg.readAt)}`
      : `Ricevuto: ${formatDateTime(msg.createdAt)}`;

    return `
      ${divider}
      <div class="msg-row ${mine ? 'is-mine' : 'is-peer'}" data-msg-id="${escapeHtml(msg.id)}">
        <div class="msg-bubble">
          ${attachmentHtml}
          ${textHtml}
          <div class="msg-meta" data-toggle-receipt="1">
            <span>${escapeHtml(formatTime(msg.createdAt))}</span>
            ${mine ? tickSvg(msg.status) : ''}
          </div>
        </div>
        <div class="msg-receipt-detail" hidden>${escapeHtml(receiptSummary)}</div>
      </div>`;
  }).join('');

  listEl.innerHTML = html;

  listEl.querySelectorAll('[data-toggle-receipt]').forEach((el) => {
    el.addEventListener('click', () => {
      const detail = el.closest('.msg-row')?.querySelector('.msg-receipt-detail');
      if (detail) detail.hidden = !detail.hidden;
    });
  });

  // Build attachment lookup for local IndexedDB hydration
  const attById = new Map();
  for (const m of msgs) {
    if (m.attachment?.id) attById.set(m.attachment.id, m.attachment);
  }

  // Hydrate images from local IndexedDB cache (or fetch & cache once)
  listEl.querySelectorAll('img[data-local-img]').forEach((imgEl) => {
    const attId = imgEl.dataset.localImg;
    const att = attById.get(attId);
    const wrap = imgEl.closest('.att-image-wrap');
    const remoteUrl = wrap?.dataset.url || buildAttachmentUrl(attId, 'preview');
    resolveLocalMediaUrl(att, remoteUrl).then(({ url, expired }) => {
      if (expired || !url) {
        if (wrap) {
          wrap.removeAttribute('data-preview-type');
          wrap.innerHTML = '<div class="muted-text" style="padding:14px;font-size:12px;text-align:center;">Media scaduto sul server</div>';
        }
        return;
      }
      imgEl.src = url;
      if (wrap) {
        wrap.dataset.url = url;
        wrap.dataset.dl = url;
      }
      const dlLink = listEl.querySelector(`a[data-local-dl="${CSS.escape(attId)}"]`);
      if (dlLink) dlLink.href = url;
    });
  });

  listEl.querySelectorAll('[data-preview-type]').forEach((el) => {
    el.addEventListener('click', () => {
      onOpenLightbox({
        type: el.dataset.previewType,
        url: el.dataset.url,
        downloadUrl: el.dataset.dl,
        name: el.dataset.name
      });
    });
  });

  // Bind custom Liquid Glass voice message players (local-first IndexedDB cache)
  const SPEEDS = [1, 1.5, 2];
  listEl.querySelectorAll('.voice-player').forEach((playerEl) => {
    const attId = playerEl.dataset.attId;
    const att = attById.get(attId);
    const remoteUrl = playerEl.dataset.voiceUrl;
    const hintSec = Number(playerEl.dataset.voiceHint || 0);
    const playBtn = playerEl.querySelector('.voice-play-btn');
    const playIcon = playerEl.querySelector('.voice-icon-play');
    const pauseIcon = playerEl.querySelector('.voice-icon-pause');
    const waveEl = playerEl.querySelector('.voice-wave-bars');
    const barEls = Array.from(playerEl.querySelectorAll('.voice-bar'));
    const timeEl = playerEl.querySelector('.voice-time-label');
    const speedBtn = playerEl.querySelector('.voice-speed-btn');

    let audio = null;
    let resolvedUrl = null;
    let isExpired = false;
    let speedIdx = 0;

    function setPlayingUi(isPlaying) {
      if (playIcon) playIcon.hidden = isPlaying;
      if (pauseIcon) pauseIcon.hidden = !isPlaying;
      playBtn.setAttribute('aria-label', isPlaying ? 'Metti in pausa' : 'Riproduci messaggio vocale');
    }

    function updateProgressUi() {
      if (!audio) return;
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : hintSec;
      const cur = audio.currentTime || 0;
      const ratio = dur > 0 ? Math.min(1, cur / dur) : 0;
      const playedCount = Math.round(ratio * barEls.length);
      barEls.forEach((b, i) => b.classList.toggle('is-played', i < playedCount));
      timeEl.textContent = dur > 0 ? `${formatVoiceSec(cur)} / ${formatVoiceSec(dur)}` : formatVoiceSec(cur);
    }

    async function ensureAudio() {
      if (audio) return audio;
      if (!resolvedUrl && !isExpired) {
        timeEl.textContent = 'Caricamento...';
        const res = await resolveLocalMediaUrl(att, remoteUrl);
        if (res.expired || !res.url) {
          isExpired = true;
          timeEl.textContent = 'Vocale scaduto';
          playBtn.disabled = true;
          return null;
        }
        resolvedUrl = res.url;
      }
      if (isExpired || !resolvedUrl) return null;
      audio = new Audio(resolvedUrl);
      audio.preload = 'metadata';
      audio.playbackRate = SPEEDS[speedIdx];
      audio.addEventListener('loadedmetadata', updateProgressUi);
      audio.addEventListener('timeupdate', updateProgressUi);
      audio.addEventListener('ended', () => {
        setPlayingUi(false);
        barEls.forEach((b) => b.classList.remove('is-played'));
        const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : hintSec;
        timeEl.textContent = dur > 0 ? formatVoiceSec(dur) : '0:00';
        if (activeVoicePlayback?.audio === audio) activeVoicePlayback = null;
      });
      audio.addEventListener('error', () => {
        setPlayingUi(false);
        timeEl.textContent = 'Errore audio';
      });
      return audio;
    }

    playBtn.addEventListener('click', async () => {
      const a = await ensureAudio();
      if (!a) return;
      if (!a.paused) {
        a.pause();
        setPlayingUi(false);
        if (activeVoicePlayback?.audio === a) activeVoicePlayback = null;
        return;
      }
      stopActiveVoicePlayback();
      activeVoicePlayback = { audio: a, setPlayingUi };
      setPlayingUi(true);
      try {
        await a.play();
      } catch {
        setPlayingUi(false);
        activeVoicePlayback = null;
      }
    });

    speedBtn.addEventListener('click', () => {
      speedIdx = (speedIdx + 1) % SPEEDS.length;
      const rate = SPEEDS[speedIdx];
      speedBtn.textContent = `${rate}×`;
      if (audio) audio.playbackRate = rate;
    });

    waveEl.addEventListener('click', async (e) => {
      const a = await ensureAudio();
      if (!a) return;
      const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : hintSec;
      if (!dur) return;
      const rect = waveEl.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      a.currentTime = ratio * dur;
      updateProgressUi();
    });
  });

  typingBubble.hidden = !store.typingByConv.get(conv.id);

  if (scrollToBottom || wasNearBottom) {
    scrollArea.scrollTop = scrollArea.scrollHeight;
  }
}

export function renderPendingFile(file) {
  const bar = document.getElementById('pending-file-bar');
  const name = document.getElementById('pending-file-name');
  const size = document.getElementById('pending-file-size');
  if (!file) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  name.textContent = file.name;
  size.textContent = `(${formatFileSize(file.size)})`;
}

export function renderUploadProgress(percent, active) {
  const wrap = document.getElementById('upload-progress-wrap');
  const bar = document.getElementById('upload-progress-bar');
  const label = document.getElementById('upload-progress-label');
  wrap.hidden = !active;
  bar.style.width = `${percent}%`;
  label.textContent = `Caricamento ${percent}%`;
}
