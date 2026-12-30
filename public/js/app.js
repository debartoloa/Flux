import { apiRequest, uploadAttachment } from './api.js';
import { APP_STATES, APP_VERSION, THEMES } from './config.js';
import {
  clearPinConfig,
  computeSafetyCode,
  decryptTextMessage,
  encryptTextMessage,
  exportKeyBackupJson,
  getOrCreateIdentityKeyPair,
  getPinConfig,
  importKeyBackupJson,
  setPinCode,
  verifyPinCode
} from './crypto.js';
import { createWakeLockManager, initPomodoroController } from './pomodoro.js';
import { initPwa, sendDiscreetNotification } from './pwa.js';
import { createRealtimeClient } from './realtime.js';
import {
  clearSession,
  getAppState,
  onStateChange,
  saveSession,
  saveSettings,
  store,
  transitionTo
} from './state.js';
import {
  bindScrollableHoverFix,
  renderActiveHeader,
  renderChatList,
  renderMeHeader,
  renderMessages,
  renderPendingFile,
  renderUploadProgress,
  renderWsStatus
} from './ui-chat.js';

// ==================== TOAST HELPER ====================
let toastTimer = null;
function showToast(msg, duration = 2600) {
  const el = document.getElementById('app-toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, duration);
}

// ==================== VIEW ROUTING (FSM) ====================
const coverView = document.getElementById('cover-view');
const pinView = document.getElementById('pin-view');
const authView = document.getElementById('auth-view');
const chatView = document.getElementById('chat-view');
const chatShell = document.getElementById('chat-shell');

function syncViews(state) {
  coverView.hidden = state !== APP_STATES.COVER_POMODORO;
  pinView.hidden = state !== APP_STATES.PIN_CHALLENGE;
  authView.hidden = state !== APP_STATES.AUTH_GATE;
  chatView.hidden = state !== APP_STATES.CHAT_ACTIVE;

  if (state === APP_STATES.COVER_POMODORO) {
    document.title = 'Flux — Focus Timer';
    closeAllModals();
  } else if (state === APP_STATES.CHAT_ACTIVE) {
    document.title = 'Flux';
    renderMeHeader();
    resetInactivityTimer();
  }
}

onStateChange((next) => syncViews(next));

// ==================== INACTIVITY & BACKGROUND LOCK ====================
let inactivityTimer = null;

function clearInactivityTimer() {
  if (inactivityTimer) {
    clearTimeout(inactivityTimer);
    inactivityTimer = null;
  }
}

function lockToCover(reason = 'manual') {
  clearInactivityTimer();
  pomodoro.resetTrigger();
  realtime.disconnect();
  stopTypingNow();
  store.activeConversationId = null;
  transitionTo(APP_STATES.COVER_POMODORO, reason);
}

function resetInactivityTimer() {
  clearInactivityTimer();
  if (getAppState() !== APP_STATES.CHAT_ACTIVE) return;
  const mins = Number(store.settings.inactivityMinutes || 0);
  if (mins <= 0) return;
  inactivityTimer = setTimeout(() => {
    if (getAppState() === APP_STATES.CHAT_ACTIVE) {
      lockToCover('inactivity');
    }
  }, mins * 60 * 1000);
}

['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach((evt) => {
  document.addEventListener(evt, () => {
    if (getAppState() === APP_STATES.CHAT_ACTIVE) resetInactivityTimer();
  }, { passive: true });
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' && store.settings.lockOnBackground) {
    if (getAppState() !== APP_STATES.COVER_POMODORO) {
      lockToCover('background');
    }
  }
});

window.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'l') {
    if (getAppState() === APP_STATES.CHAT_ACTIVE) {
      e.preventDefault();
      lockToCover('shortcut');
    }
  }
});

// ==================== WAKE LOCK & SOUND ====================
const coverWakeBtn = document.getElementById('cover-wakelock-btn');
const coverSoundBtn = document.getElementById('cover-sound-btn');
const settingWakeToggle = document.getElementById('setting-wakelock');

const wakeLock = createWakeLockManager((active) => {
  coverWakeBtn.classList.toggle('is-active', active);
  coverWakeBtn.setAttribute('aria-pressed', String(active));
});

async function applyWakeLockSetting(enabled) {
  saveSettings({ wakeLockEnabled: enabled });
  settingWakeToggle.checked = enabled;
  const ok = await wakeLock.setEnabled(enabled);
  if (enabled && !wakeLock.isSupported()) {
    showToast('Wake Lock non supportato da questo browser.');
  } else if (enabled && ok) {
    showToast('Schermo sempre acceso attivo');
  }
}

coverWakeBtn.addEventListener('click', () => applyWakeLockSetting(!store.settings.wakeLockEnabled));
coverSoundBtn.classList.toggle('is-active', store.settings.soundEnabled);
coverSoundBtn.addEventListener('click', () => {
  const next = !store.settings.soundEnabled;
  saveSettings({ soundEnabled: next });
  coverSoundBtn.classList.toggle('is-active', next);
  coverSoundBtn.setAttribute('aria-pressed', String(next));
});

// ==================== PIN CHALLENGE ====================
let pinBuffer = '';

function renderPinDots() {
  const cfg = getPinConfig();
  const len = cfg ? cfg.length : 4;
  const dotsWrap = document.getElementById('pin-dots');
  dotsWrap.innerHTML = Array.from({ length: len }, (_, i) =>
    `<span class="pin-dot ${i < pinBuffer.length ? 'is-filled' : ''}"></span>`
  ).join('');
}

function openPinChallenge() {
  pinBuffer = '';
  document.getElementById('pin-error').hidden = true;
  renderPinDots();
  transitionTo(APP_STATES.PIN_CHALLENGE, 'pin-required');
}

async function enterUnlockedFlow() {
  if (store.token && store.user) {
    transitionTo(APP_STATES.CHAT_ACTIVE, 'session-active');
    await bootstrapChatSession();
  } else {
    transitionTo(APP_STATES.AUTH_GATE, 'no-session');
  }
}

document.querySelectorAll('.pin-key[data-digit]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const cfg = getPinConfig();
    if (!cfg) return;
    if (pinBuffer.length >= cfg.length) return;
    pinBuffer += btn.dataset.digit;
    renderPinDots();

    if (pinBuffer.length === cfg.length) {
      const ok = await verifyPinCode(pinBuffer);
      if (ok) {
        pinBuffer = '';
        await enterUnlockedFlow();
      } else {
        const errEl = document.getElementById('pin-error');
        errEl.textContent = 'PIN non corretto. Riprova.';
        errEl.hidden = false;
        pinBuffer = '';
        renderPinDots();
      }
    }
  });
});

document.getElementById('pin-backspace-btn').addEventListener('click', () => {
  pinBuffer = pinBuffer.slice(0, -1);
  renderPinDots();
});

document.getElementById('pin-cancel-btn').addEventListener('click', () => {
  pinBuffer = '';
  transitionTo(APP_STATES.COVER_POMODORO, 'pin-cancel');
});

// ==================== POMODORO STEALTH INIT ====================
const pomodoro = initPomodoroController({
  getSoundEnabled: () => store.settings.soundEnabled,
  onUnlockTriggered: () => {
    if (getPinConfig()) {
      openPinChallenge();
    } else {
      enterUnlockedFlow();
    }
  }
});

// ==================== AUTH GATE ====================
let authMode = 'login';
const authTabs = Array.from(document.querySelectorAll('[data-auth-tab]'));
const displayNameGroup = document.getElementById('auth-displayname-group');
const authSubmitLabel = document.getElementById('auth-submit-label');
const authSubmitBtn = document.getElementById('auth-submit-btn');
const authErrorEl = document.getElementById('auth-error');

authTabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    authMode = tab.dataset.authTab;
    authTabs.forEach((t) => t.classList.toggle('is-active', t === tab));
    displayNameGroup.hidden = authMode !== 'register';
    authSubmitLabel.textContent = authMode === 'register' ? 'Crea account' : 'Accedi';
    authErrorEl.hidden = true;
  });
});

document.getElementById('auth-back-cover-btn').addEventListener('click', () => {
  transitionTo(APP_STATES.COVER_POMODORO, 'auth-back');
});

document.getElementById('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  authErrorEl.hidden = true;
  const username = document.getElementById('auth-username').value.trim();
  const displayName = document.getElementById('auth-displayname').value.trim();
  const password = document.getElementById('auth-password').value;

  if (!username || !password) {
    authErrorEl.textContent = 'Inserisci username e password.';
    authErrorEl.hidden = false;
    return;
  }

  authSubmitBtn.disabled = true;
  authSubmitLabel.textContent = 'Connessione...';

  try {
    let keyPayload = {};
    try {
      const identity = await getOrCreateIdentityKeyPair();
      keyPayload = {
        publicKeyJwk: identity.publicKeyJwk,
        keyFingerprint: identity.fingerprint
      };
    } catch (cryptoErr) {
      console.warn('Web Crypto warning during auth:', cryptoErr);
    }

    const endpoint = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
    const data = await apiRequest(endpoint, {
      method: 'POST',
      body: authMode === 'register'
        ? { username, displayName: displayName || username, password, ...keyPayload }
        : { username, password, ...keyPayload }
    });

    saveSession(data.token, data.user);
    document.getElementById('auth-password').value = '';
    transitionTo(APP_STATES.CHAT_ACTIVE, 'auth-success');
    await bootstrapChatSession();
  } catch (err) {
    authErrorEl.textContent = err.message || 'Autenticazione fallita.';
    authErrorEl.hidden = false;
  } finally {
    authSubmitBtn.disabled = false;
    authSubmitLabel.textContent = authMode === 'register' ? 'Crea account' : 'Accedi';
  }
});

// ==================== REALTIME CLIENT ====================
const realtime = createRealtimeClient({
  onStatusChange: (status) => {
    store.wsStatus = status;
    renderWsStatus(status);
  },
  onEvent: handleRealtimeEvent
});

async function decryptMessageIfNeeded(conv, msg) {
  if (!msg?.ciphertext || store.decryptedCache.has(msg.id)) return;
  const peerKey = conv?.peer?.publicKeyJwk;
  const result = await decryptTextMessage(conv.id, peerKey, msg.ciphertext, msg.iv);
  store.decryptedCache.set(msg.id, result);
}

function getConversationById(convId) {
  return store.conversations.find((c) => c.id === convId) || null;
}

function rerenderSidebar() {
  renderChatList({
    filterText: document.getElementById('chat-search-input').value,
    onSelectConversation: openConversation
  });
}

function rerenderActiveChat(scrollToBottom = false) {
  const conv = getConversationById(store.activeConversationId);
  if (!conv) return;
  renderActiveHeader(conv);
  renderMessages(conv, { onOpenLightbox: openLightbox, scrollToBottom });
}

async function handleRealtimeEvent(evt) {
  switch (evt.type) {
    case 'presence:snapshot': {
      store.onlineUsers = new Set(evt.onlineUserIds || []);
      rerenderSidebar();
      if (store.activeConversationId) rerenderActiveChat(false);
      break;
    }
    case 'presence:update': {
      if (evt.online) store.onlineUsers.add(evt.userId);
      else store.onlineUsers.delete(evt.userId);

      for (const conv of store.conversations) {
        if (conv.peer?.id === evt.userId) {
          conv.peer.online = evt.online;
          if (!evt.online && evt.lastSeenAt) conv.peer.lastSeenAt = evt.lastSeenAt;
        }
      }
      rerenderSidebar();
      if (store.activeConversationId) rerenderActiveChat(false);
      break;
    }
    case 'typing:update': {
      store.typingByConv.set(evt.conversationId, Boolean(evt.isTyping));
      rerenderSidebar();
      if (evt.conversationId === store.activeConversationId) {
        rerenderActiveChat(false);
      }
      break;
    }
    case 'message:ack': {
      const msg = evt.message;
      if (!msg) break;
      await upsertMessage(msg);
      break;
    }
    case 'message:new': {
      const msg = evt.message;
      if (!msg) break;
      await upsertMessage(msg);
      const isMine = store.user && msg.senderId === store.user.id;
      if (!isMine) {
        if (store.activeConversationId === msg.conversationId && getAppState() === APP_STATES.CHAT_ACTIVE) {
          realtime.send({ type: 'message:read', conversationId: msg.conversationId });
        } else {
          const conv = getConversationById(msg.conversationId);
          if (conv) conv.unreadCount = (conv.unreadCount || 0) + 1;
          rerenderSidebar();
          if (store.settings.discreetNotifications) sendDiscreetNotification();
        }
      }
      break;
    }
    case 'message:status': {
      const list = store.messagesByConv.get(evt.conversationId) || [];
      const found = list.find((m) => m.id === evt.messageId);
      if (found) {
        found.status = evt.status;
        if (evt.deliveredAt) found.deliveredAt = evt.deliveredAt;
        if (evt.readAt) found.readAt = evt.readAt;
      }
      if (evt.conversationId === store.activeConversationId) {
        rerenderActiveChat(false);
      }
      break;
    }
    case 'error': {
      showChatError(evt.message || 'Errore durante la sincronizzazione.');
      break;
    }
    default:
      break;
  }
}

async function upsertMessage(msg) {
  let conv = getConversationById(msg.conversationId);
  if (!conv) {
    await loadConversations();
    conv = getConversationById(msg.conversationId);
  }
  if (!conv) return;

  await decryptMessageIfNeeded(conv, msg);

  const list = store.messagesByConv.get(msg.conversationId) || [];
  const existingIdx = list.findIndex((m) => m.id === msg.id);
  if (existingIdx >= 0) {
    list[existingIdx] = { ...list[existingIdx], ...msg };
  } else {
    list.push(msg);
  }
  store.messagesByConv.set(msg.conversationId, list);

  conv.lastMessage = msg;
  conv.updatedAt = msg.createdAt;
  store.conversations.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  rerenderSidebar();
  if (msg.conversationId === store.activeConversationId) {
    rerenderActiveChat(true);
  }
}

// ==================== CHAT DATA & ACTIONS ====================
function showChatError(msg) {
  const banner = document.getElementById('chat-error-banner');
  document.getElementById('chat-error-text').textContent = msg;
  banner.hidden = false;
}

function hideChatError() {
  document.getElementById('chat-error-banner').hidden = true;
}

document.getElementById('chat-error-retry-btn').addEventListener('click', () => {
  hideChatError();
  bootstrapChatSession();
});

async function ensureIdentityKeySynced() {
  try {
    const identity = await getOrCreateIdentityKeyPair();
    if (!store.user?.publicKeyJwk || store.user?.keyFingerprint !== identity.fingerprint) {
      const res = await apiRequest('/api/me/public-key', {
        method: 'PUT',
        body: { publicKeyJwk: identity.publicKeyJwk, keyFingerprint: identity.fingerprint }
      });
      if (res?.user) saveSession(store.token, res.user);
    }
  } catch (err) {
    console.warn('Key sync skipped:', err.message);
  }
}

async function loadConversations() {
  const data = await apiRequest('/api/conversations');
  store.conversations = data.conversations || [];
  for (const conv of store.conversations) {
    if (conv.peer?.online) store.onlineUsers.add(conv.peer.id);
    if (conv.lastMessage) {
      await decryptMessageIfNeeded(conv, conv.lastMessage);
    }
  }
  rerenderSidebar();
}

async function bootstrapChatSession() {
  hideChatError();
  try {
    const me = await apiRequest('/api/me');
    saveSession(store.token, me.user);
    renderMeHeader();
    await ensureIdentityKeySynced();
    await loadConversations();
    if (store.token && !realtime.isOpen()) {
      realtime.connect(store.token);
    }
  } catch (err) {
    if (err.status === 401) {
      clearSession();
      transitionTo(APP_STATES.AUTH_GATE, 'token-expired');
      return;
    }
    showChatError(err.message || 'Errore di caricamento conversazioni.');
  }
}

async function openConversation(conversationId) {
  const conv = getConversationById(conversationId);
  if (!conv) return;

  stopTypingNow();
  store.activeConversationId = conversationId;
  chatShell.classList.add('has-active-chat');
  document.getElementById('chat-empty-state').hidden = true;
  document.getElementById('active-chat-container').hidden = false;
  document.getElementById('messages-loading').hidden = false;
  hideChatError();

  conv.unreadCount = 0;
  rerenderSidebar();
  renderActiveHeader(conv);

  try {
    const data = await apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=80`);
    const msgs = data.messages || [];
    for (const msg of msgs) {
      await decryptMessageIfNeeded(conv, msg);
    }
    store.messagesByConv.set(conversationId, msgs);
    renderMessages(conv, { onOpenLightbox: openLightbox, scrollToBottom: true });
    realtime.send({ type: 'message:read', conversationId });
  } catch (err) {
    showChatError(err.message || 'Impossibile caricare la cronologia messaggi.');
  } finally {
    document.getElementById('messages-loading').hidden = true;
  }
}

// ==================== TYPING INDICATOR ====================
let typingSent = false;
let typingIdleTimer = null;

function stopTypingNow() {
  if (typingIdleTimer) {
    clearTimeout(typingIdleTimer);
    typingIdleTimer = null;
  }
  if (typingSent && store.activeConversationId) {
    realtime.send({ type: 'typing:stop', conversationId: store.activeConversationId });
  }
  typingSent = false;
}

const msgInput = document.getElementById('message-input');
msgInput.addEventListener('input', () => {
  msgInput.style.height = 'auto';
  msgInput.style.height = `${Math.min(msgInput.scrollHeight, 132)}px`;

  if (!store.activeConversationId) return;
  if (!typingSent && msgInput.value.trim().length > 0) {
    typingSent = true;
    realtime.send({ type: 'typing:start', conversationId: store.activeConversationId });
  }
  if (typingIdleTimer) clearTimeout(typingIdleTimer);
  typingIdleTimer = setTimeout(stopTypingNow, 1800);
});

// ==================== SENDING MESSAGES & ATTACHMENTS ====================
let isSending = false;

async function sendMessage() {
  if (isSending || !store.activeConversationId) return;
  const conv = getConversationById(store.activeConversationId);
  if (!conv) return;

  const text = msgInput.value.trim();
  const file = store.pendingFile;
  if (!text && !file) return;

  if (!realtime.isOpen()) {
    showChatError('Connessione realtime non attiva. Attendi la riconnessione e riprova.');
    return;
  }

  isSending = true;
  const sendBtn = document.getElementById('send-btn');
  sendBtn.disabled = true;
  stopTypingNow();
  hideChatError();

  try {
    let attachmentId = null;
    if (file) {
      renderUploadProgress(0, true);
      const uploaded = await uploadAttachment(conv.id, file, (pct) => {
        renderUploadProgress(pct, true);
      });
      attachmentId = uploaded.id;
      renderUploadProgress(100, false);
      store.pendingFile = null;
      renderPendingFile(null);
    }

    let encrypted = {};
    if (text) {
      if (!conv.peer?.publicKeyJwk) {
        throw new Error('Il contatto non ha ancora pubblicato una chiave pubblica per la cifratura del testo.');
      }
      encrypted = await encryptTextMessage(conv.id, conv.peer.publicKeyJwk, text);
    }

    const clientMsgId = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
    realtime.send({
      type: 'message:send',
      conversationId: conv.id,
      clientMsgId,
      ...encrypted,
      attachmentId
    });

    msgInput.value = '';
    msgInput.style.height = 'auto';
  } catch (err) {
    renderUploadProgress(0, false);
    showChatError(err.message || 'Errore durante l\'invio del messaggio.');
  } finally {
    isSending = false;
    sendBtn.disabled = false;
  }
}

document.getElementById('send-btn').addEventListener('click', sendMessage);
msgInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

// File picker & drag-and-drop
const fileInput = document.getElementById('file-input');
document.getElementById('attach-btn').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) {
    store.pendingFile = file;
    renderPendingFile(file);
  }
  fileInput.value = '';
});

document.getElementById('pending-file-remove').addEventListener('click', () => {
  store.pendingFile = null;
  renderPendingFile(null);
});

const chatPane = document.getElementById('chat-pane');
const dropOverlay = document.getElementById('drop-overlay');
let dragCounter = 0;

chatPane.addEventListener('dragenter', (e) => {
  if (!store.activeConversationId) return;
  e.preventDefault();
  dragCounter += 1;
  dropOverlay.hidden = false;
});
chatPane.addEventListener('dragover', (e) => {
  if (!store.activeConversationId) return;
  e.preventDefault();
});
chatPane.addEventListener('dragleave', () => {
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) dropOverlay.hidden = true;
});
chatPane.addEventListener('drop', (e) => {
  e.preventDefault();
  dragCounter = 0;
  dropOverlay.hidden = true;
  if (!store.activeConversationId) return;
  const file = e.dataTransfer?.files?.[0];
  if (file) {
    store.pendingFile = file;
    renderPendingFile(file);
  }
});

// Navigation & Quick Lock
document.getElementById('chat-search-input').addEventListener('input', rerenderSidebar);
document.getElementById('mobile-back-btn').addEventListener('click', () => {
  stopTypingNow();
  store.activeConversationId = null;
  chatShell.classList.remove('has-active-chat');
  rerenderSidebar();
});
document.getElementById('quick-lock-btn').addEventListener('click', () => lockToCover('quick-lock'));
document.getElementById('chat-quick-lock-btn').addEventListener('click', () => lockToCover('quick-lock'));

// ==================== MODALS ====================
function openModal(id) {
  const el = document.getElementById(id);
  if (el) el.hidden = false;
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.hidden = true;
}

function closeAllModals() {
  document.querySelectorAll('.modal-backdrop').forEach((m) => {
    m.hidden = true;
  });
}

document.querySelectorAll('[data-close-modal]').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
});
document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) backdrop.hidden = true;
  });
});

// New Chat Modal
async function searchUsers(query = '') {
  const wrap = document.getElementById('user-search-results');
  wrap.innerHTML = '<div class="loading-inline"><span class="spinner"></span><span>Ricerca...</span></div>';
  try {
    const data = await apiRequest(`/api/users?q=${encodeURIComponent(query)}`);
    const users = data.users || [];
    if (users.length === 0) {
      wrap.innerHTML = '<div class="loading-inline">Nessun utente trovato.</div>';
      return;
    }
    wrap.innerHTML = users.map((u) => `
      <button type="button" class="user-row" data-user-id="${u.id}">
        <div>
          <strong>${u.displayName}</strong>
          <div class="muted-text">@${u.username}</div>
        </div>
        <span class="badge-plain" style="${u.online ? 'color:#6ee7b7;border-color:rgba(16,185,129,.4);background:rgba(16,185,129,.12);' : ''}">
          ${u.online ? 'online' : 'offline'}
        </span>
      </button>
    `).join('');

    wrap.querySelectorAll('.user-row').forEach((row) => {
      row.addEventListener('click', async () => {
        try {
          const res = await apiRequest('/api/conversations', {
            method: 'POST',
            body: { peerUserId: row.dataset.userId }
          });
          closeModal('modal-new-chat');
          await loadConversations();
          await openConversation(res.conversation.id);
        } catch (err) {
          showToast(err.message || 'Impossibile avviare la chat.');
        }
      });
    });
  } catch (err) {
    wrap.innerHTML = `<div class="form-error">${err.message}</div>`;
  }
}

document.getElementById('new-chat-btn').addEventListener('click', () => {
  openModal('modal-new-chat');
  searchUsers('');
});
document.getElementById('empty-new-chat-btn').addEventListener('click', () => {
  openModal('modal-new-chat');
  searchUsers('');
});
document.getElementById('user-search-input').addEventListener('input', (e) => {
  searchUsers(e.target.value.trim());
});

// E2EE Info Modal
document.getElementById('e2ee-info-btn').addEventListener('click', async () => {
  const conv = getConversationById(store.activeConversationId);
  if (!conv) return;
  const localFp = store.user?.keyFingerprint || '—';
  const peerFp = conv.peer?.keyFingerprint || '—';
  document.getElementById('e2ee-fp-local').textContent = `Tu: ${localFp}`;
  document.getElementById('e2ee-fp-peer').textContent = `${conv.peer?.displayName || 'Contatto'}: ${peerFp}`;
  document.getElementById('e2ee-safety-code').textContent = await computeSafetyCode(localFp, peerFp);
  openModal('modal-e2ee');
});

// Lightbox
function openLightbox({ type, url, downloadUrl, name }) {
  document.getElementById('lightbox-title').textContent = name || 'Anteprima';
  document.getElementById('lightbox-download-link').href = downloadUrl || url;
  const body = document.getElementById('lightbox-body');
  if (type === 'image') {
    body.innerHTML = `<img src="${url}" alt="${name || 'Immagine'}">`;
  } else {
    body.innerHTML = `<iframe src="${url}" title="${name || 'PDF'}"></iframe>`;
  }
  openModal('modal-lightbox');
}

// Settings Modal
function applyTheme(themeId, persist = true) {
  const theme = THEMES.find((t) => t.id === themeId) || THEMES[0];
  document.documentElement.dataset.theme = theme.id;
  document.documentElement.style.colorScheme = theme.colorScheme;
  const metaTheme = document.getElementById('meta-theme-color');
  if (metaTheme) metaTheme.setAttribute('content', theme.themeColor);
  if (persist) {
    saveSettings({ theme: theme.id });
  }
  renderThemeGrids();
}

function renderThemeGrids() {
  const activeId = store.settings.theme || 'cobalt';
  const markup = THEMES.map((t) => {
    const selected = t.id === activeId;
    return `
      <button type="button" class="theme-card ${selected ? 'is-selected' : ''}" data-theme-id="${t.id}" role="radio" aria-checked="${selected}">
        <span class="theme-swatch" style="background:${t.swatchBg}">
          <span class="theme-swatch-dot" style="background:${t.swatchAccent};box-shadow:0 0 10px ${t.swatchGlow}"></span>
        </span>
        <span class="theme-meta">
          <span class="theme-name">${t.name}</span>
          <span class="theme-sub">${t.subtitle}</span>
        </span>
        <span class="theme-check" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="20 6 9 17 4 12"></polyline>
          </svg>
        </span>
      </button>`;
  }).join('');

  ['settings-theme-grid', 'cover-theme-grid'].forEach((id) => {
    const grid = document.getElementById(id);
    if (!grid) return;
    grid.innerHTML = markup;
    grid.querySelectorAll('.theme-card').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyTheme(btn.dataset.themeId, true);
        const chosen = THEMES.find((t) => t.id === btn.dataset.themeId);
        if (chosen) showToast(`Tema "${chosen.name}" attivo`, 1800);
      });
    });
  });
}

function bindGlassSpotlight() {
  if (window.matchMedia('(hover: none)').matches) return;
  document.querySelectorAll('.glass-interactive').forEach((card) => {
    if (card.dataset.glassBound) return;
    card.dataset.glassBound = '1';
    card.addEventListener('pointermove', (e) => {
      const rect = card.getBoundingClientRect();
      card.style.setProperty('--mx', `${Math.round(e.clientX - rect.left)}px`);
      card.style.setProperty('--my', `${Math.round(e.clientY - rect.top)}px`);
    });
  });
}

const coverThemeBtn = document.getElementById('cover-theme-btn');
if (coverThemeBtn) {
  coverThemeBtn.addEventListener('click', () => {
    pomodoro.resetTrigger();
    renderThemeGrids();
    openModal('modal-appearance');
  });
}

function syncSettingsUi() {
  renderThemeGrids();
  document.getElementById('settings-displayname').value = store.user?.displayName || '';
  document.getElementById('settings-status').value = store.user?.statusText || '';
  document.getElementById('setting-lock-bg').checked = Boolean(store.settings.lockOnBackground);
  document.getElementById('setting-inactivity-min').value = String(store.settings.inactivityMinutes ?? 5);
  document.getElementById('setting-wakelock').checked = Boolean(store.settings.wakeLockEnabled);
  document.getElementById('setting-discreet-notif').checked = Boolean(store.settings.discreetNotifications);
  document.getElementById('settings-my-fp').textContent = store.user?.keyFingerprint || '—';

  const hasPin = Boolean(getPinConfig());
  document.getElementById('pin-status-label').textContent = hasPin ? 'Attivo' : 'Disattivo';
  document.getElementById('setting-pin-clear-btn').hidden = !hasPin;
}

document.getElementById('open-settings-btn').addEventListener('click', () => {
  syncSettingsUi();
  document.getElementById('settings-profile-msg').hidden = true;
  openModal('modal-settings');
});

document.getElementById('settings-save-profile-btn').addEventListener('click', async () => {
  const displayName = document.getElementById('settings-displayname').value.trim();
  const statusText = document.getElementById('settings-status').value.trim();
  const feedback = document.getElementById('settings-profile-msg');
  try {
    const res = await apiRequest('/api/me', {
      method: 'PATCH',
      body: { displayName, statusText }
    });
    saveSession(store.token, res.user);
    renderMeHeader();
    feedback.textContent = 'Profilo salvato.';
    feedback.hidden = false;
  } catch (err) {
    showToast(err.message || 'Errore salvataggio profilo.');
  }
});

document.getElementById('setting-lock-bg').addEventListener('change', (e) => {
  saveSettings({ lockOnBackground: e.target.checked });
});
document.getElementById('setting-inactivity-min').addEventListener('change', (e) => {
  saveSettings({ inactivityMinutes: Number(e.target.value) });
  resetInactivityTimer();
});
settingWakeToggle.addEventListener('change', (e) => {
  applyWakeLockSetting(e.target.checked);
});
document.getElementById('setting-discreet-notif').addEventListener('change', async (e) => {
  const want = e.target.checked;
  if (want && 'Notification' in window && Notification.permission === 'default') {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      e.target.checked = false;
      saveSettings({ discreetNotifications: false });
      showToast('Permesso notifiche negato dal browser.');
      return;
    }
  }
  saveSettings({ discreetNotifications: want });
});

document.getElementById('setting-pin-save-btn').addEventListener('click', async () => {
  const pin = document.getElementById('setting-pin-input').value.trim();
  try {
    await setPinCode(pin);
    document.getElementById('setting-pin-input').value = '';
    syncSettingsUi();
    showToast('PIN configurato.');
  } catch (err) {
    showToast(err.message || 'PIN non valido.');
  }
});

document.getElementById('setting-pin-clear-btn').addEventListener('click', () => {
  clearPinConfig();
  syncSettingsUi();
  showToast('PIN rimosso.');
});

document.getElementById('export-keys-btn').addEventListener('click', async () => {
  const passphrase = prompt('Scegli una passphrase per cifrare il file di backup delle chiavi:');
  if (!passphrase || passphrase.length < 4) return;
  try {
    const json = await exportKeyBackupJson(passphrase);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `flux-key-backup-${store.user?.username || 'user'}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Backup chiavi esportato.');
  } catch (err) {
    showToast(err.message || 'Errore esportazione chiavi.');
  }
});

document.getElementById('import-keys-input').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const passphrase = prompt('Inserisci la passphrase del backup:');
  if (!passphrase) return;
  try {
    const text = await file.text();
    const record = await importKeyBackupJson(text, passphrase);
    const res = await apiRequest('/api/me/public-key', {
      method: 'PUT',
      body: { publicKeyJwk: record.publicKeyJwk, keyFingerprint: record.fingerprint }
    });
    if (res?.user) saveSession(store.token, res.user);
    syncSettingsUi();
    showToast('Chiavi importate con successo.');
  } catch (err) {
    showToast('Impossibile importare il backup: ' + (err.message || 'passphrase errata.'));
  }
});

document.getElementById('logout-btn').addEventListener('click', async () => {
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
  } catch {
    // proceed with local logout even offline
  }
  realtime.disconnect();
  clearSession();
  closeAllModals();
  transitionTo(APP_STATES.COVER_POMODORO, 'logout');
  showToast('Disconnessione effettuata.');
});

// ==================== BOOTSTRAP ====================
applyTheme(store.settings.theme || 'cobalt', false);
initPwa({ showToast });
bindScrollableHoverFix();
bindGlassSpotlight();
syncViews(APP_STATES.COVER_POMODORO);
console.debug(`Flux v${APP_VERSION} initialized in stealth cover mode.`);
