import { apiRequest, uploadAttachment } from './api.js';
import { createAvatarEditor } from './avatar-editor.js';
import { APP_STATES, APP_VERSION, THEMES, WALLPAPERS } from './config.js';
import {
  clearActiveIdentity,
  clearPinConfig,
  computeSafetyCode,
  createEncryptedKeyVault,
  decryptTextMessage,
  encryptTextMessage,
  exportKeyBackupJson,
  generateIdentityKeyPair,
  getActiveIdentity,
  getPinConfig,
  importKeyBackupJson,
  loadLocalIdentity,
  persistIdentityForUser,
  setPinCode,
  unlockEncryptedKeyVault,
  verifyPinCode
} from './crypto.js';
import { createWakeLockManager, initPomodoroController, playBellChime, playFluxSendSound } from './pomodoro.js';
import {
  diagnosePermissionState,
  getCurrentPushSubscription,
  getPushSupportInfo,
  initPwa,
  sendDiscreetNotification,
  subscribeDevicePush,
  syncExistingPushSubscription,
  unsubscribeDevicePush
} from './pwa.js';
import { createRealtimeClient } from './realtime.js';
import { renderQRToCanvas } from './qr-encoder.js';
import { buildInviteQrPayload, createQrCameraScanner, decodeQrFromImageFile, extractInviteCode } from './qr-scanner.js';
import { createVoiceRecorder, formatDuration } from './voice-recorder.js';
import {
  clearAllLocalMedia,
  deleteConversationMedia,
  getLocalMediaStats,
  saveLocalMedia
} from './media-cache.js';
import {
  clearUserChatCache,
  deleteCachedConversation,
  loadCachedConversations,
  loadCachedMessages,
  saveCachedConversations,
  saveCachedMessages,
  upsertCachedMessage
} from './chat-cache.js';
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
  applyAvatarToElement,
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
  stopInviteQrScanner();
  cancelVoiceRecordingUi();
  revokeTempAdminSession();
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
  if (document.visibilityState !== 'visible') {
    sendClientViewportState();
    if (store.settings.lockOnBackground && getAppState() !== APP_STATES.COVER_POMODORO) {
      lockToCover('background');
    }
  } else {
    sendClientViewportState();
    markActiveConversationReadIfVisible();
  }
});

window.addEventListener('focus', () => {
  sendClientViewportState();
  markActiveConversationReadIfVisible();
});

window.addEventListener('blur', () => {
  sendClientViewportState();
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

let lastLogoHoverSoundAt = 0;
document.querySelectorAll('.brand-mark, .brand-name').forEach((el) => {
  el.addEventListener('pointerenter', (e) => {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    if (store.settings.soundEnabled === false || store.settings.chatSoundsEnabled === false) return;
    const now = Date.now();
    if (now - lastLogoHoverSoundAt < 250) return;
    lastLogoHoverSoundAt = now;
    playFluxSendSound();
  });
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
    if (authMode === 'register') {
      // Generate fresh ECDH P-256 identity and encrypt Key Vault with password client-side
      const identity = await generateIdentityKeyPair();
      const encryptedKeyVault = await createEncryptedKeyVault(identity, password, username, true);

      const data = await apiRequest('/api/auth/register', {
        method: 'POST',
        body: {
          username,
          displayName: displayName || username,
          password,
          publicKeyJwk: identity.publicKeyJwk,
          keyFingerprint: identity.fingerprint,
          encryptedKeyVault
        }
      });

      await persistIdentityForUser(data.user.id, identity);
      saveSession(data.token, data.user);
      document.getElementById('auth-password').value = '';
      transitionTo(APP_STATES.CHAT_ACTIVE, 'auth-success');
      await bootstrapChatSession();
    } else {
      // Login: NEVER overwrite existing server public key; recover from Key Vault seamlessly
      const data = await apiRequest('/api/auth/login', {
        method: 'POST',
        body: { username, password }
      });

      saveSession(data.token, data.user);
      await resolveDeviceIdentity(data.user, password);
      document.getElementById('auth-password').value = '';
      transitionTo(APP_STATES.CHAT_ACTIVE, 'auth-success');
      await bootstrapChatSession();
    }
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
    onSelectConversation: openConversation,
    onLongPressConversation: openChatActionMenu
  });
}

function rerenderActiveChat(scrollToBottom = false) {
  const conv = getConversationById(store.activeConversationId);
  if (!conv) return;
  renderActiveHeader(conv);
  renderMessages(conv, { onOpenLightbox: openLightbox, scrollToBottom });
}

function sendClientViewportState() {
  if (!realtime.isOpen()) return;
  const visible =
    getAppState() === APP_STATES.CHAT_ACTIVE &&
    document.visibilityState === 'visible' &&
    document.hasFocus();
  realtime.send({
    type: 'client:state',
    visible,
    activeConvId: visible ? store.activeConversationId : null
  });
}

function markActiveConversationReadIfVisible() {
  if (
    getAppState() === APP_STATES.CHAT_ACTIVE &&
    store.activeConversationId &&
    document.visibilityState === 'visible' &&
    document.hasFocus() &&
    realtime.isOpen()
  ) {
    const conv = getConversationById(store.activeConversationId);
    if (conv && conv.unreadCount > 0) {
      conv.unreadCount = 0;
      rerenderSidebar();
    }
    realtime.send({ type: 'message:read', conversationId: store.activeConversationId });
  }
}

async function handleRealtimeEvent(evt) {
  switch (evt.type) {
    case 'auth:ok': {
      sendClientViewportState();
      break;
    }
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
        const isViewingNow =
          store.activeConversationId === msg.conversationId &&
          getAppState() === APP_STATES.CHAT_ACTIVE &&
          document.visibilityState === 'visible' &&
          document.hasFocus();
        if (isViewingNow) {
          realtime.send({ type: 'message:read', conversationId: msg.conversationId });
        } else {
          const conv = getConversationById(msg.conversationId);
          if (conv) conv.unreadCount = (conv.unreadCount || 0) + 1;
          rerenderSidebar();
          if (store.settings.discreetNotifications && document.visibilityState === 'visible') {
            if (store.settings.soundEnabled) playBellChime();
            sendDiscreetNotification();
          }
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
        if (store.user?.id) upsertCachedMessage(store.user.id, found).catch(() => {});
      }
      if (evt.conversationId === store.activeConversationId) {
        rerenderActiveChat(false);
      }
      break;
    }
    case 'contact:added': {
      await loadConversations();
      showToast('Nuovo contatto collegato tramite invito!');
      break;
    }
    case 'conversation:cleared': {
      const convId = evt.conversationId;
      deleteConversationMedia(convId).catch(() => {});
      if (store.user?.id) deleteCachedConversation(store.user.id, convId, { deleteConvRow: false }).catch(() => {});
      store.messagesByConv.set(convId, []);
      const conv = getConversationById(convId);
      if (conv) {
        conv.lastMessage = null;
        conv.unreadCount = 0;
      }
      rerenderSidebar();
      if (store.activeConversationId === convId) {
        rerenderActiveChat(false);
        showToast('Chat svuotata.');
      }
      break;
    }
    case 'conversation:deleted': {
      const convId = evt.conversationId;
      deleteConversationMedia(convId).catch(() => {});
      if (store.user?.id) deleteCachedConversation(store.user.id, convId, { deleteConvRow: true }).catch(() => {});
      store.messagesByConv.delete(convId);
      store.conversations = store.conversations.filter((c) => c.id !== convId);
      if (store.activeConversationId === convId) {
        stopTypingNow();
        store.activeConversationId = null;
        document.getElementById('active-chat-container').hidden = true;
        document.getElementById('chat-empty-state').hidden = false;
        chatShell.classList.remove('has-active-chat');
        sendClientViewportState();
      }
      rerenderSidebar();
      showToast(evt.removeContact ? 'Chat e contatto rimossi.' : 'Chat eliminata.');
      break;
    }
    case 'profile:updated': {
      const updatedUser = evt.user;
      if (!updatedUser?.id) break;
      let touched = false;
      for (const conv of store.conversations) {
        if (conv.peer?.id === updatedUser.id) {
          conv.peer = { ...conv.peer, ...updatedUser, online: store.onlineUsers.has(updatedUser.id) || Boolean(conv.peer.online) };
          touched = true;
        }
      }
      if (touched) {
        rerenderSidebar();
        if (store.activeConversationId) rerenderActiveChat(false);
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

  if (store.user?.id) {
    upsertCachedMessage(store.user.id, msg).catch(() => {});
    saveCachedConversations(store.user.id, store.conversations).catch(() => {});
  }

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

/**
 * Ensures the active device holds the user's ECDH P-256 identity key without EVER
 * blindly overwriting an existing server public key.
 */
async function resolveDeviceIdentity(user, loginPassword = null) {
  if (!user) return { status: 'missing' };

  // 1. Check local IndexedDB (automatically migrates pre-v0.3 legacy single-slot key if matching)
  const local = await loadLocalIdentity(user.id, user.keyFingerprint || null);
  if (local) {
    // If account had no public key at all yet, publish it + vault if password is known
    if (!user.publicKeyJwk) {
      const payload = {
        publicKeyJwk: local.publicKeyJwk,
        keyFingerprint: local.fingerprint
      };
      if (loginPassword) {
        payload.encryptedKeyVault = await createEncryptedKeyVault(local, loginPassword, user.username, true);
      }
      const res = await apiRequest('/api/me/public-key', { method: 'PUT', body: payload });
      if (res?.user) saveSession(store.token, res.user);
    } else if (!user.hasKeyVault && loginPassword) {
      // Seamless migration on original device during login
      const encryptedKeyVault = await createEncryptedKeyVault(local, loginPassword, user.username, true);
      const res = await apiRequest('/api/me/key-vault', {
        method: 'PUT',
        body: { encryptedKeyVault }
      });
      if (res?.user) saveSession(store.token, res.user);
    }
    return { status: 'ready', identity: local };
  }

  // 2. No local key yet: if server has an encrypted Key Vault, try seamless unlock with login password
  if (user.encryptedKeyVault) {
    if (loginPassword) {
      try {
        const unlocked = await unlockEncryptedKeyVault(user.encryptedKeyVault, loginPassword, user.username, user.id);
        return { status: 'ready', identity: unlocked };
      } catch {
        // User uses a dedicated Vault passphrase separate from account password
        return { status: 'needs-vault-passphrase' };
      }
    }
    return { status: 'needs-vault-passphrase' };
  }

  // 3. Brand-new account with no server public key yet -> generate + upload vault
  if (!user.publicKeyJwk) {
    const fresh = await generateIdentityKeyPair();
    await persistIdentityForUser(user.id, fresh);
    const body = {
      publicKeyJwk: fresh.publicKeyJwk,
      keyFingerprint: fresh.fingerprint
    };
    if (loginPassword) {
      body.encryptedKeyVault = await createEncryptedKeyVault(fresh, loginPassword, user.username, true);
    }
    const res = await apiRequest('/api/me/public-key', { method: 'PUT', body });
    if (res?.user) saveSession(store.token, res.user);
    return { status: 'ready', identity: fresh };
  }

  // 4. Legacy account on a new device where original device has not synced a Key Vault yet
  return { status: 'legacy-missing-vault' };
}

function updateVaultBanner(keyState) {
  const banner = document.getElementById('vault-banner');
  const text = document.getElementById('vault-banner-text');
  const btn = document.getElementById('vault-banner-btn');
  if (!banner) return;

  if (keyState === 'needs-vault-passphrase') {
    text.textContent = 'Chat protette: inserisci la password di recupero per leggerle qui.';
    btn.textContent = 'Sblocca chat';
    btn.onclick = () => openVaultUnlockModal(false);
    banner.hidden = false;
  } else if (keyState === 'legacy-missing-vault') {
    text.textContent = 'Sincronizza dal tuo dispositivo precedente per leggere i vecchi messaggi.';
    btn.textContent = 'Come fare';
    btn.onclick = () => openVaultUnlockModal(true);
    banner.hidden = false;
  } else if (store.user && !store.user.hasKeyVault && getActiveIdentity()) {
    text.textContent = 'Attiva il backup chat per leggere i messaggi anche su altri dispositivi.';
    btn.textContent = 'Attiva ora';
    btn.onclick = () => openVaultSetupModal();
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

async function redecryptAllLoadedMessages() {
  store.decryptedCache.clear();
  for (const conv of store.conversations) {
    if (conv.lastMessage) {
      await decryptMessageIfNeeded(conv, conv.lastMessage);
    }
    const msgs = store.messagesByConv.get(conv.id) || [];
    for (const m of msgs) {
      await decryptMessageIfNeeded(conv, m);
    }
  }
  rerenderSidebar();
  if (store.activeConversationId) rerenderActiveChat(false);
}

async function hydrateConversationsFromLocalCache() {
  const userId = store.user?.id;
  if (!userId) return false;
  const cached = await loadCachedConversations(userId);
  if (!cached.length) return false;
  store.conversations = cached;
  for (const conv of store.conversations) {
    if (conv.lastMessage) {
      await decryptMessageIfNeeded(conv, conv.lastMessage);
    }
  }
  rerenderSidebar();
  return true;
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
  if (store.user?.id) {
    saveCachedConversations(store.user.id, store.conversations).catch(() => {});
  }
  rerenderSidebar();
}

async function bootstrapChatSession() {
  hideChatError();

  // Local-first instant hydration: load identity + cached chats immediately so offline works cleanly
  if (store.user) {
    renderMeHeader();
    await loadLocalIdentity(store.user.id, store.user.keyFingerprint || null).catch(() => null);
    await hydrateConversationsFromLocalCache();
  }

  try {
    const me = await apiRequest('/api/me');
    saveSession(store.token, me.user);
    renderMeHeader();
    const keyRes = await resolveDeviceIdentity(store.user, null);
    updateVaultBanner(keyRes.status);
    if (keyRes.status === 'needs-vault-passphrase') {
      openVaultUnlockModal(false);
    } else if (keyRes.status === 'legacy-missing-vault') {
      openVaultUnlockModal(true);
    }
    await loadConversations();
    await consumePendingQrInvite();
    syncAdminSidebarButton();
    if (store.user?.role === 'SUPERADMIN') {
      await openAdminDashboard();
    } else if (!store.activeConversationId) {
      if (adminDashboardView) adminDashboardView.hidden = true;
      document.getElementById('active-chat-container').hidden = true;
      document.getElementById('chat-empty-state').hidden = false;
      chatShell.classList.remove('has-active-chat');
    }
    if (store.settings.discreetNotifications) {
      syncExistingPushSubscription(apiRequest);
    }
    if (store.token && !realtime.isOpen()) {
      realtime.connect(store.token);
    }
  } catch (err) {
    if (err.status === 401) {
      clearActiveIdentity();
      clearSession();
      transitionTo(APP_STATES.AUTH_GATE, 'token-expired');
      return;
    }
    // Offline fallback: stay in chat with locally cached conversations & E2EE messages
    if (store.conversations.length > 0) {
      showToast('Sei offline: stai visualizzando le chat salvate sul dispositivo.');
    } else {
      showChatError(err.message || 'Errore di caricamento conversazioni.');
    }
  }
}

async function openConversation(conversationId) {
  const conv = getConversationById(conversationId);
  if (!conv) return;

  stopTypingNow();
  cancelVoiceRecordingUi();
  store.activeConversationId = conversationId;
  chatShell.classList.add('has-active-chat');
  document.getElementById('chat-empty-state').hidden = true;
  if (adminDashboardView) adminDashboardView.hidden = true;
  document.getElementById('active-chat-container').hidden = false;
  hideChatError();

  conv.unreadCount = 0;
  rerenderSidebar();
  renderActiveHeader(conv);

  // 1. Instant local-first render from IndexedDB cache (0ms, works 100% offline!)
  let hasCached = false;
  if (store.user?.id) {
    const cachedMsgs = await loadCachedMessages(store.user.id, conversationId);
    if (cachedMsgs.length > 0) {
      hasCached = true;
      for (const msg of cachedMsgs) {
        await decryptMessageIfNeeded(conv, msg);
      }
      store.messagesByConv.set(conversationId, cachedMsgs);
      renderMessages(conv, { onOpenLightbox: openLightbox, scrollToBottom: true });
    }
  }

  document.getElementById('messages-loading').hidden = hasCached;

  // 2. Sync latest messages from server in background
  try {
    const data = await apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=80`);
    const msgs = data.messages || [];
    for (const msg of msgs) {
      await decryptMessageIfNeeded(conv, msg);
    }
    store.messagesByConv.set(conversationId, msgs);
    if (store.user?.id) {
      saveCachedMessages(store.user.id, conversationId, msgs).catch(() => {});
    }
    renderMessages(conv, { onOpenLightbox: openLightbox, scrollToBottom: true });
    sendClientViewportState();
    realtime.send({ type: 'message:read', conversationId });
  } catch (err) {
    if (!hasCached) {
      showChatError(err.message || 'Impossibile caricare la cronologia messaggi.');
    }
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
const composerRow = document.getElementById('composer-row');
const voiceBtn = document.getElementById('voice-btn');
const sendBtnEl = document.getElementById('send-btn');
const voiceRecBar = document.getElementById('voice-recording-bar');
const voiceTimerEl = document.getElementById('voice-timer');
const voiceLiveWave = document.getElementById('voice-live-wave');

function syncComposerActionButton() {
  const hasContent = msgInput.value.trim().length > 0 || Boolean(store.pendingFile);
  if (voiceBtn) voiceBtn.hidden = hasContent;
  if (sendBtnEl) sendBtnEl.hidden = !hasContent;
}

msgInput.addEventListener('input', () => {
  msgInput.style.height = 'auto';
  msgInput.style.height = `${Math.min(msgInput.scrollHeight, 132)}px`;
  syncComposerActionButton();

  if (!store.activeConversationId) return;
  if (!typingSent && msgInput.value.trim().length > 0) {
    typingSent = true;
    realtime.send({ type: 'typing:start', conversationId: store.activeConversationId });
  }
  if (typingIdleTimer) clearTimeout(typingIdleTimer);
  typingIdleTimer = setTimeout(stopTypingNow, 1800);
});

const voiceRecorder = createVoiceRecorder({
  canvasEl: voiceLiveWave,
  onTick: (sec) => {
    if (voiceTimerEl) voiceTimerEl.textContent = formatDuration(sec);
  },
  onMaxReached: () => {
    sendRecordedVoiceMessage();
  },
  onError: (msg) => {
    if (voiceRecBar) voiceRecBar.hidden = true;
    if (composerRow) composerRow.hidden = false;
    showChatError(msg);
  }
});

function cancelVoiceRecordingUi() {
  if (voiceRecorder.isRecording()) {
    voiceRecorder.cancel();
  }
  if (voiceRecBar) voiceRecBar.hidden = true;
  if (composerRow) composerRow.hidden = false;
  if (voiceTimerEl) voiceTimerEl.textContent = '0:00';
  syncComposerActionButton();
}

async function sendRecordedVoiceMessage() {
  if (isSending || !voiceRecorder.isRecording() || !store.activeConversationId) {
    cancelVoiceRecordingUi();
    return;
  }
  const conv = getConversationById(store.activeConversationId);
  const voiceSendBtn = document.getElementById('voice-send-btn');
  if (voiceSendBtn) voiceSendBtn.disabled = true;

  const result = await voiceRecorder.stopAndBuildFile();
  if (voiceRecBar) voiceRecBar.hidden = true;
  if (composerRow) composerRow.hidden = false;
  if (voiceTimerEl) voiceTimerEl.textContent = '0:00';
  if (voiceSendBtn) voiceSendBtn.disabled = false;

  if (!result?.file || !conv) {
    showToast('Messaggio vocale troppo breve.');
    return;
  }
  if (!realtime.isOpen()) {
    showChatError('Connessione realtime non attiva. Impossibile inviare il vocale.');
    return;
  }

  isSending = true;
  hideChatError();
  try {
    renderUploadProgress(0, true);
    const uploaded = await uploadAttachment(conv.id, result.file, (pct) => {
      renderUploadProgress(pct, true);
    });
    saveLocalMedia(uploaded, result.file).catch(() => {});
    renderUploadProgress(100, false);

    const clientMsgId = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
    realtime.send({
      type: 'message:send',
      conversationId: conv.id,
      clientMsgId,
      attachmentId: uploaded.id
    });

    if (store.settings.chatSoundsEnabled !== false) {
      playFluxSendSound();
    }
  } catch (err) {
    renderUploadProgress(0, false);
    showChatError(err.message || 'Errore durante l\'invio del messaggio vocale.');
  } finally {
    isSending = false;
    syncComposerActionButton();
  }
}

voiceBtn?.addEventListener('click', async () => {
  if (isSending || !store.activeConversationId) return;
  hideChatError();
  const ok = await voiceRecorder.start();
  if (ok) {
    if (composerRow) composerRow.hidden = true;
    if (voiceRecBar) voiceRecBar.hidden = false;
  }
});

document.getElementById('voice-cancel-btn')?.addEventListener('click', () => {
  cancelVoiceRecordingUi();
  showToast('Registrazione annullata.');
});

document.getElementById('voice-send-btn')?.addEventListener('click', () => {
  sendRecordedVoiceMessage();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && voiceRecorder.isRecording()) {
    cancelVoiceRecordingUi();
  }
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
      saveLocalMedia(uploaded, file).catch(() => {});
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

    if (store.settings.chatSoundsEnabled !== false) {
      playFluxSendSound();
    }

    msgInput.value = '';
    msgInput.style.height = 'auto';
    syncComposerActionButton();
  } catch (err) {
    renderUploadProgress(0, false);
    showChatError(err.message || 'Errore durante l\'invio del messaggio.');
  } finally {
    isSending = false;
    sendBtn.disabled = false;
    syncComposerActionButton();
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
    syncComposerActionButton();
  }
  fileInput.value = '';
});

document.getElementById('pending-file-remove').addEventListener('click', () => {
  store.pendingFile = null;
  renderPendingFile(null);
  syncComposerActionButton();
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
    syncComposerActionButton();
  }
});

// Navigation & Quick Lock
document.getElementById('chat-search-input').addEventListener('input', rerenderSidebar);
document.getElementById('mobile-back-btn').addEventListener('click', () => {
  stopTypingNow();
  store.activeConversationId = null;
  sendClientViewportState();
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
  if (id === 'modal-new-chat') stopInviteQrScanner();
  const el = document.getElementById(id);
  if (el) el.hidden = true;
}

function closeAllModals() {
  stopInviteQrScanner();
  document.querySelectorAll('.modal-backdrop').forEach((m) => {
    m.hidden = true;
  });
}

document.querySelectorAll('[data-close-modal]').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
});
document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) {
      if (backdrop.id === 'modal-new-chat') stopInviteQrScanner();
      backdrop.hidden = true;
    }
  });
});

// ==================== INVITE-ONLY NEW CHAT MODAL & QR CODE ====================
const PENDING_INVITE_STORAGE_KEY = 'flux_pending_qr_invite';

// Capture `#c=FLUX-...` from native phone camera QR scan silently (stealth cover preserved)
(() => {
  try {
    if (window.location.hash && window.location.hash.includes('c=')) {
      const code = extractInviteCode(decodeURIComponent(window.location.hash));
      if (code) {
        sessionStorage.setItem(PENDING_INVITE_STORAGE_KEY, code);
      }
      history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    }
  } catch {
    // Ignore history/sessionStorage restrictions
  }
})();

const inviteTabs = Array.from(document.querySelectorAll('[data-invite-tab]'));
const invitePanelRedeem = document.getElementById('invite-panel-redeem');
const invitePanelCreate = document.getElementById('invite-panel-create');
const inviteQrScannerBox = document.getElementById('invite-qr-scanner-box');
const inviteQrVideo = document.getElementById('invite-qr-video');
const inviteQrStatus = document.getElementById('invite-qr-status');
const inviteQrScanBtn = document.getElementById('invite-qr-scan-btn');
const inviteQrUploadBtn = document.getElementById('invite-qr-upload-btn');
const inviteQrFileInput = document.getElementById('invite-qr-file-input');
const inviteQrCanvas = document.getElementById('invite-qr-canvas');
const inviteQrShareBtn = document.getElementById('invite-qr-share-btn');

let lastGeneratedInviteCode = '';
let isRedeemingInvite = false;

const inviteQrScanner = createQrCameraScanner({
  videoEl: inviteQrVideo,
  onStatus: (text) => {
    inviteQrStatus.textContent = text;
  },
  onError: (msg) => {
    inviteQrScannerBox.hidden = true;
    const errEl = document.getElementById('invite-redeem-error');
    errEl.textContent = msg;
    errEl.hidden = false;
  },
  onCode: async (code) => {
    inviteQrScannerBox.hidden = true;
    document.getElementById('invite-code-input').value = code;
    if (store.settings.chatSoundsEnabled !== false) {
      playFluxSendSound();
    }
    await redeemInviteCode(code);
  }
});

function stopInviteQrScanner() {
  inviteQrScanner.stop();
  if (inviteQrScannerBox) inviteQrScannerBox.hidden = true;
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopInviteQrScanner();
});

function switchInviteTab(tabName) {
  stopInviteQrScanner();
  inviteTabs.forEach((t) => t.classList.toggle('is-active', t.dataset.inviteTab === tabName));
  invitePanelRedeem.hidden = tabName !== 'redeem';
  invitePanelCreate.hidden = tabName !== 'create';
  if (tabName === 'create') loadMyInvites();
}

inviteTabs.forEach((tab) => {
  tab.addEventListener('click', () => switchInviteTab(tab.dataset.inviteTab));
});

function openNewChatModal() {
  stopInviteQrScanner();
  document.getElementById('invite-code-input').value = '';
  document.getElementById('invite-redeem-error').hidden = true;
  document.getElementById('invite-create-error').hidden = true;
  document.getElementById('invite-generated-box').hidden = true;
  lastGeneratedInviteCode = '';
  switchInviteTab('redeem');
  openModal('modal-new-chat');
}

document.getElementById('new-chat-btn').addEventListener('click', openNewChatModal);
document.getElementById('empty-new-chat-btn').addEventListener('click', openNewChatModal);

async function redeemInviteCode(rawInput, { silentModal = false } = {}) {
  if (isRedeemingInvite) return false;
  const errEl = document.getElementById('invite-redeem-error');
  const btn = document.getElementById('invite-redeem-btn');
  const extracted = extractInviteCode(rawInput) || String(rawInput || '').trim().toUpperCase();
  if (!silentModal) errEl.hidden = true;

  if (!extracted) {
    if (!silentModal) {
      errEl.textContent = 'Inserisci un codice invito valido.';
      errEl.hidden = false;
    }
    return false;
  }

  isRedeemingInvite = true;
  if (!silentModal) {
    btn.disabled = true;
    btn.textContent = 'Verifica in corso...';
  }
  try {
    const res = await apiRequest('/api/invites/redeem', {
      method: 'POST',
      body: { code: extracted }
    });
    if (res?.requiresSuperAuth) {
      if (!silentModal) closeModal('modal-new-chat');
      openSuperAuthModal(extracted);
      return true;
    }
    if (!silentModal) closeModal('modal-new-chat');
    await loadConversations();
    if (res?.conversation?.id) {
      await openConversation(res.conversation.id);
    }
    showToast(silentModal ? 'Invito QR collegato! Chat avviata.' : 'Contatto aggiunto! Chat avviata.');
    return true;
  } catch (err) {
    const msg = err.message || 'Codice invito non valido o scaduto.';
    if (silentModal) {
      showToast(`Invito QR: ${msg}`);
    } else {
      errEl.textContent = msg;
      errEl.hidden = false;
    }
    return false;
  } finally {
    isRedeemingInvite = false;
    if (!silentModal) {
      btn.disabled = false;
      btn.textContent = 'Collega e avvia chat';
    }
  }
}

async function consumePendingQrInvite() {
  let pending = null;
  try {
    pending = sessionStorage.getItem(PENDING_INVITE_STORAGE_KEY);
    if (pending) sessionStorage.removeItem(PENDING_INVITE_STORAGE_KEY);
  } catch {
    return;
  }
  if (!pending) return;
  await redeemInviteCode(pending, { silentModal: true });
}

document.getElementById('invite-redeem-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  stopInviteQrScanner();
  const raw = document.getElementById('invite-code-input').value.trim();
  await redeemInviteCode(raw);
});

inviteQrScanBtn.addEventListener('click', async () => {
  const errEl = document.getElementById('invite-redeem-error');
  errEl.hidden = true;
  if (inviteQrScanner.isRunning()) {
    stopInviteQrScanner();
    return;
  }
  inviteQrScannerBox.hidden = false;
  await inviteQrScanner.start();
});

document.getElementById('invite-qr-stop-btn').addEventListener('click', () => {
  stopInviteQrScanner();
});

inviteQrUploadBtn.addEventListener('click', () => {
  stopInviteQrScanner();
  inviteQrFileInput.value = '';
  inviteQrFileInput.click();
});

inviteQrFileInput.addEventListener('change', async () => {
  const file = inviteQrFileInput.files && inviteQrFileInput.files[0];
  if (!file) return;
  const errEl = document.getElementById('invite-redeem-error');
  errEl.hidden = true;
  inviteQrUploadBtn.disabled = true;
  try {
    const raw = await decodeQrFromImageFile(file);
    const code = extractInviteCode(raw);
    if (!code) {
      errEl.textContent = raw
        ? 'Il QR Code trovato non è un codice invito Flux.'
        : 'Nessun QR Code valido trovato nell\'immagine selezionata.';
      errEl.hidden = false;
      return;
    }
    document.getElementById('invite-code-input').value = code;
    if (store.settings.chatSoundsEnabled !== false) {
      playFluxSendSound();
    }
    await redeemInviteCode(code);
  } catch (err) {
    errEl.textContent = err.message || 'Errore lettura immagine QR.';
    errEl.hidden = false;
  } finally {
    inviteQrUploadBtn.disabled = false;
  }
});

async function loadMyInvites() {
  const listEl = document.getElementById('invite-list');
  listEl.innerHTML = '<div class="loading-inline"><span class="spinner"></span><span>Caricamento inviti...</span></div>';
  try {
    const data = await apiRequest('/api/invites');
    const invites = data.invites || [];
    if (invites.length === 0) {
      listEl.innerHTML = '<div class="loading-inline">Nessun codice invito generato.</div>';
      return;
    }
    const statusLabels = { active: 'Attivo', used: 'Usato', expired: 'Scaduto', revoked: 'Revocato' };
    listEl.innerHTML = invites.map((inv) => {
      const exp = new Date(inv.expiresAt).toLocaleString('it-IT', {
        day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
      });
      const reusableMeta = inv.reusable
        ? `Multi-uso (${inv.useCount || 0} utilizzi) · Scade: ${exp}`
        : `Scade: ${exp}`;
      return `
        <div class="invite-row">
          <div>
            <strong>${inv.label || (inv.reusable ? 'Invito multi-uso' : 'Invito monouso')}</strong>
            <div class="muted-text" style="font-size:12px;">${reusableMeta}</div>
          </div>
          <div class="btn-row">
            <span class="invite-status-pill ${inv.status === 'active' ? 'is-active' : ''}">${statusLabels[inv.status] || inv.status}</span>
            ${inv.status === 'active' ? `<button type="button" class="btn-secondary btn-xs" data-revoke-invite="${inv.id}">Revoca</button>` : ''}
          </div>
        </div>`;
    }).join('');

    listEl.querySelectorAll('[data-revoke-invite]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await apiRequest(`/api/invites/${encodeURIComponent(btn.dataset.revokeInvite)}`, { method: 'DELETE' });
          showToast('Invito revocato.');
          await loadMyInvites();
        } catch (err) {
          showToast(err.message || 'Impossibile revocare l\'invito.');
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    listEl.innerHTML = `<div class="form-error">${err.message}</div>`;
  }
}

document.getElementById('invite-generate-btn').addEventListener('click', async () => {
  const btn = document.getElementById('invite-generate-btn');
  const errEl = document.getElementById('invite-create-error');
  const box = document.getElementById('invite-generated-box');
  const codeEl = document.getElementById('invite-generated-code');
  errEl.hidden = true;
  btn.disabled = true;
  btn.textContent = 'Generazione...';
  try {
    const label = document.getElementById('invite-label-input').value.trim();
    const ttlHours = Number(document.getElementById('invite-ttl-select').value || 24);
    const data = await apiRequest('/api/invites', {
      method: 'POST',
      body: { label, ttlHours }
    });
    const code = data.invite.code;
    lastGeneratedInviteCode = code;
    codeEl.textContent = code;
    const qrPayload = buildInviteQrPayload(code);
    renderQRToCanvas(inviteQrCanvas, qrPayload, { pixelSize: 280 });
    inviteQrShareBtn.hidden = typeof navigator.share !== 'function';
    box.hidden = false;
    document.getElementById('invite-label-input').value = '';
    await loadMyInvites();
  } catch (err) {
    errEl.textContent = err.message || 'Errore generazione codice invito.';
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Genera codice e QR Code';
  }
});

document.getElementById('invite-copy-btn').addEventListener('click', async () => {
  const code = document.getElementById('invite-generated-code').textContent.trim();
  if (!code || code === '—') return;
  try {
    await navigator.clipboard.writeText(code);
    showToast('Codice invito copiato!');
  } catch {
    showToast('Copia manualmente il codice mostrato.');
  }
});

document.getElementById('invite-qr-download-btn').addEventListener('click', () => {
  if (!lastGeneratedInviteCode || !inviteQrCanvas) return;
  const link = document.createElement('a');
  link.href = inviteQrCanvas.toDataURL('image/png');
  link.download = `flux-invito-${lastGeneratedInviteCode.slice(-4).toLowerCase()}.png`;
  link.click();
  showToast('QR Code salvato!');
});

inviteQrShareBtn.addEventListener('click', async () => {
  if (!lastGeneratedInviteCode || typeof navigator.share !== 'function') return;
  try {
    const blob = await new Promise((resolve) => inviteQrCanvas.toBlob(resolve, 'image/png'));
    const file = blob ? new File([blob], `flux-invito-${lastGeneratedInviteCode.slice(-4).toLowerCase()}.png`, { type: 'image/png' }) : null;
    if (file && typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
      await navigator.share({
        title: 'Invito Flux',
        text: `Codice invito: ${lastGeneratedInviteCode}`,
        files: [file]
      });
    } else {
      await navigator.share({
        title: 'Invito Flux',
        text: lastGeneratedInviteCode
      });
    }
  } catch (err) {
    if (err?.name !== 'AbortError') {
      showToast('Condivisione annullata o non supportata.');
    }
  }
});

// ==================== CHAT RECOVERY / VAULT MODALS (USER-FRIENDLY) ====================
document.querySelectorAll('[data-toggle-pw]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = document.getElementById(btn.dataset.togglePw);
    if (!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.classList.toggle('is-active', show);
    btn.setAttribute('aria-label', show ? 'Nascondi password' : 'Mostra password');
  });
});

function syncVaultSetupLabels() {
  const usesPw = Boolean(document.getElementById('vault-setup-uses-pw')?.checked);
  const label = document.getElementById('vault-setup-label');
  const input = document.getElementById('vault-setup-passphrase');
  if (label) {
    label.textContent = usesPw
      ? 'Inserisci la password del tuo account (per conferma)'
      : 'Scegli una password di recupero dedicata (min. 6 caratteri)';
  }
  if (input) {
    input.placeholder = usesPw ? 'Password del tuo account Flux' : 'Es. una frase segreta facile per te';
  }
}

document.getElementById('vault-setup-uses-pw')?.addEventListener('change', syncVaultSetupLabels);

function openVaultUnlockModal(isLegacyMissing = false) {
  const form = document.getElementById('vault-unlock-form');
  const legacyBox = document.getElementById('vault-legacy-recovery');
  const title = document.getElementById('vault-unlock-title');
  const desc = document.getElementById('vault-unlock-desc');
  const label = document.getElementById('vault-unlock-label');
  const pwInput = document.getElementById('vault-unlock-passphrase');
  document.getElementById('vault-unlock-error').hidden = true;
  pwInput.value = '';
  pwInput.type = 'password';

  if (isLegacyMissing) {
    title.textContent = 'Sincronizzazione necessaria';
    desc.textContent = 'Le tue chat sono protette sul tuo dispositivo originale, ma la sincronizzazione multi-dispositivo non è ancora stata attivata.';
    form.hidden = true;
    legacyBox.hidden = false;
  } else {
    const usesAccountPw = Boolean(store.user?.encryptedKeyVault?.usesAccountPassword);
    title.textContent = 'Sblocca le tue chat';
    desc.textContent = usesAccountPw
      ? 'Inserisci la password del tuo account Flux per sbloccare i vecchi messaggi su questo dispositivo.'
      : 'Inserisci la password di recupero chat che avevi impostato per leggere i vecchi messaggi su questo dispositivo.';
    if (label) {
      label.textContent = usesAccountPw ? 'Password del tuo account' : 'Password di recupero chat';
    }
    form.hidden = false;
    legacyBox.hidden = true;
  }
  openModal('modal-vault-unlock');
}

function openVaultSetupModal() {
  const pwInput = document.getElementById('vault-setup-passphrase');
  pwInput.value = '';
  pwInput.type = 'password';
  const usesPwEl = document.getElementById('vault-setup-uses-pw');
  usesPwEl.checked = store.user?.encryptedKeyVault ? Boolean(store.user.encryptedKeyVault.usesAccountPassword) : true;
  syncVaultSetupLabels();
  document.getElementById('vault-setup-error').hidden = true;
  openModal('modal-vault-setup');
}

document.getElementById('vault-setup-open-btn').addEventListener('click', () => {
  if (!getActiveIdentity()) {
    openVaultUnlockModal(!store.user?.hasKeyVault);
    return;
  }
  openVaultSetupModal();
});

document.getElementById('vault-unlock-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pass = document.getElementById('vault-unlock-passphrase').value;
  const errEl = document.getElementById('vault-unlock-error');
  const btn = document.getElementById('vault-unlock-submit');
  errEl.hidden = true;
  if (!pass) {
    errEl.textContent = 'Inserisci la password di recupero.';
    errEl.hidden = false;
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Sblocco in corso...';
  try {
    await unlockEncryptedKeyVault(store.user.encryptedKeyVault, pass, store.user.username, store.user.id);
    closeModal('modal-vault-unlock');
    updateVaultBanner('ready');
    await redecryptAllLoadedMessages();
    showToast('Chat sbloccate su questo dispositivo!');
  } catch (err) {
    errEl.textContent = 'Password non corretta. Se non la ricordi, puoi impostarne una nuova dal tuo PC in Impostazioni → Backup & Sincronizzazione Chat.';
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sblocca chat su questo dispositivo';
  }
});

document.getElementById('vault-force-rotate-btn').addEventListener('click', async () => {
  const confirmed = confirm('Attenzione: generando una nuova chiave, tutti i messaggi di testo cifrati in precedenza resteranno illeggibili su tutti i dispositivi. Continuare?');
  if (!confirmed) return;
  const pass = prompt('Inserisci una passphrase (min. 6 caratteri) per salvare il nuovo Key Vault multi-device:');
  if (!pass || pass.length < 6) return;
  try {
    const fresh = await generateIdentityKeyPair();
    const vault = await createEncryptedKeyVault(fresh, pass, store.user.username, false);
    const res = await apiRequest('/api/me/key-vault', {
      method: 'PUT',
      body: {
        encryptedKeyVault: vault,
        publicKeyJwk: fresh.publicKeyJwk,
        keyFingerprint: fresh.fingerprint,
        forceRotate: true
      }
    });
    await persistIdentityForUser(store.user.id, fresh);
    if (res?.user) saveSession(store.token, res.user);
    closeModal('modal-vault-unlock');
    updateVaultBanner('ready');
    showToast('Nuove chiavi generate e sincronizzate sul Key Vault.');
  } catch (err) {
    showToast(err.message || 'Errore rigenerazione chiavi.');
  }
});

document.getElementById('vault-setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pass = document.getElementById('vault-setup-passphrase').value;
  const usesAccountPw = document.getElementById('vault-setup-uses-pw').checked;
  const errEl = document.getElementById('vault-setup-error');
  const btn = document.getElementById('vault-setup-submit');
  errEl.hidden = true;

  if (!pass || pass.length < 6) {
    errEl.textContent = 'Inserisci una passphrase di almeno 6 caratteri.';
    errEl.hidden = false;
    return;
  }
  const identity = getActiveIdentity();
  if (!identity) {
    errEl.textContent = 'Nessuna chiave locale attiva su questo dispositivo.';
    errEl.hidden = false;
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Cifratura e upload...';
  try {
    const vault = await createEncryptedKeyVault(identity, pass, store.user.username, usesAccountPw);
    const res = await apiRequest('/api/me/key-vault', {
      method: 'PUT',
      body: {
        encryptedKeyVault: vault,
        publicKeyJwk: identity.publicKeyJwk,
        keyFingerprint: identity.fingerprint
      }
    });
    if (res?.user) saveSession(store.token, res.user);
    closeModal('modal-vault-setup');
    updateVaultBanner('ready');
    syncSettingsUi();
    showToast('Key Vault cifrato e sincronizzato su tutti i dispositivi!');
  } catch (err) {
    errEl.textContent = err.message || 'Errore salvataggio Key Vault.';
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Cifra e sincronizza Vault';
  }
});

// ==================== LONG-PRESS CHAT ACTION MENU ====================
let actionMenuConvId = null;

function openChatActionMenu(convId) {
  const conv = getConversationById(convId);
  if (!conv) return;
  actionMenuConvId = convId;
  const peer = conv.peer || {};
  applyAvatarToElement(document.getElementById('action-sheet-avatar'), peer);
  document.getElementById('action-sheet-title').textContent = peer.displayName || peer.username || 'Contatto';
  document.getElementById('action-sheet-sub').textContent = peer.username ? `@${peer.username}` : 'Opzioni conversazione';
  document.getElementById('action-mark-read').hidden = !(conv.unreadCount > 0);
  openModal('modal-chat-actions');
}

document.getElementById('action-open-chat')?.addEventListener('click', () => {
  const id = actionMenuConvId;
  closeModal('modal-chat-actions');
  if (id) openConversation(id);
});

document.getElementById('action-mark-read')?.addEventListener('click', () => {
  const id = actionMenuConvId;
  closeModal('modal-chat-actions');
  const conv = getConversationById(id);
  if (!conv) return;
  conv.unreadCount = 0;
  rerenderSidebar();
  realtime.send({ type: 'message:read', conversationId: id });
  showToast('Segnata come letta.');
});

document.getElementById('action-e2ee-info')?.addEventListener('click', async () => {
  const id = actionMenuConvId;
  closeModal('modal-chat-actions');
  const conv = getConversationById(id);
  if (!conv) return;
  const localFp = store.user?.keyFingerprint || '—';
  const peerFp = conv.peer?.keyFingerprint || '—';
  document.getElementById('e2ee-fp-local').textContent = `Tu: ${localFp}`;
  document.getElementById('e2ee-fp-peer').textContent = `${conv.peer?.displayName || 'Contatto'}: ${peerFp}`;
  document.getElementById('e2ee-safety-code').textContent = await computeSafetyCode(localFp, peerFp);
  openModal('modal-e2ee');
});

document.getElementById('action-clear-chat')?.addEventListener('click', async () => {
  const id = actionMenuConvId;
  const conv = getConversationById(id);
  closeModal('modal-chat-actions');
  if (!conv) return;
  const name = conv.peer?.displayName || conv.peer?.username || 'questo contatto';
  if (!confirm(`Vuoi svuotare tutti i messaggi e gli allegati con ${name}?\nLa conversazione resterà aperta per entrambi.`)) return;
  try {
    await apiRequest(`/api/conversations/${encodeURIComponent(id)}/clear`, { method: 'POST' });
    store.messagesByConv.set(id, []);
    conv.lastMessage = null;
    conv.unreadCount = 0;
    rerenderSidebar();
    if (store.activeConversationId === id) rerenderActiveChat(false);
    showToast('Chat svuotata.');
  } catch (err) {
    showToast(err.message || 'Errore durante lo svuotamento della chat.');
  }
});

async function performDeleteConversation(removeContact) {
  const id = actionMenuConvId;
  const conv = getConversationById(id);
  closeModal('modal-chat-actions');
  if (!conv) return;
  const name = conv.peer?.displayName || conv.peer?.username || 'questo contatto';
  const msg = removeContact
    ? `Vuoi eliminare definitivamente l'intera chat e rimuovere ${name} dai contatti?\nPer scrivervi di nuovo servirà un nuovo codice invito.`
    : `Vuoi eliminare definitivamente l'intera chat e tutta la cronologia con ${name}?`;
  if (!confirm(msg)) return;
  try {
    await apiRequest(`/api/conversations/${encodeURIComponent(id)}?removeContact=${removeContact ? 'true' : 'false'}`, {
      method: 'DELETE'
    });
    store.messagesByConv.delete(id);
    store.conversations = store.conversations.filter((c) => c.id !== id);
    if (store.activeConversationId === id) {
      stopTypingNow();
      store.activeConversationId = null;
      document.getElementById('active-chat-container').hidden = true;
      document.getElementById('chat-empty-state').hidden = false;
      chatShell.classList.remove('has-active-chat');
      sendClientViewportState();
    }
    rerenderSidebar();
    showToast(removeContact ? 'Chat e contatto eliminati.' : 'Chat eliminata.');
  } catch (err) {
    showToast(err.message || 'Errore durante l\'eliminazione della chat.');
  }
}

document.getElementById('action-delete-chat')?.addEventListener('click', () => performDeleteConversation(false));
document.getElementById('action-remove-contact')?.addEventListener('click', () => performDeleteConversation(true));

// Also allow long-press / right-click on peer name inside the active chat header
const peerHeaderMeta = document.querySelector('.peer-meta');
if (peerHeaderMeta) {
  let headerTimer = null;
  peerHeaderMeta.style.cursor = 'pointer';
  peerHeaderMeta.addEventListener('pointerdown', () => {
    if (!store.activeConversationId) return;
    headerTimer = setTimeout(() => {
      navigator.vibrate?.(18);
      openChatActionMenu(store.activeConversationId);
    }, 480);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((evt) => {
    peerHeaderMeta.addEventListener(evt, () => {
      if (headerTimer) {
        clearTimeout(headerTimer);
        headerTimer = null;
      }
    });
  });
  peerHeaderMeta.addEventListener('contextmenu', (e) => {
    if (!store.activeConversationId) return;
    e.preventDefault();
    openChatActionMenu(store.activeConversationId);
  });
}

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

function normalizeTintLevel(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return 40;
  return Math.min(100, Math.max(10, Math.round(num / 10) * 10));
}

function applyWallpaperSettings({ wallpaper, tintEnabled, tintLevel } = {}, persist = true) {
  const validWp = WALLPAPERS.find((w) => w.id === (wallpaper ?? store.settings.wallpaper)) || WALLPAPERS[0];
  const enabled = tintEnabled !== undefined ? Boolean(tintEnabled) : Boolean(store.settings.wallpaperTintEnabled);
  const level = normalizeTintLevel(tintLevel !== undefined ? tintLevel : store.settings.wallpaperTintLevel);

  document.documentElement.dataset.wallpaper = validWp.id;
  document.documentElement.dataset.wallpaperTint = enabled ? 'on' : 'off';
  document.documentElement.style.setProperty('--wallpaper-tint-opacity', String(level / 100));

  if (persist) {
    saveSettings({
      wallpaper: validWp.id,
      wallpaperTintEnabled: enabled,
      wallpaperTintLevel: level
    });
  }
  renderWallpaperControls();
}

function renderWallpaperControls() {
  const activeWp = store.settings.wallpaper || 'none';
  const tintEnabled = Boolean(store.settings.wallpaperTintEnabled);
  const tintLevel = normalizeTintLevel(store.settings.wallpaperTintLevel);

  const markup = WALLPAPERS.map((wp) => {
    const selected = wp.id === activeWp;
    return `
      <button type="button" class="wallpaper-card ${selected ? 'is-selected' : ''} ${tintEnabled ? 'has-tint' : ''}" data-wp-id="${wp.id}" role="radio" aria-checked="${selected}">
        <span class="wallpaper-thumb" data-wp="${wp.id}">
          <span class="wallpaper-thumb-tint"></span>
        </span>
        <span class="theme-meta">
          <span class="theme-name">${wp.name}</span>
          <span class="theme-sub">${wp.subtitle}</span>
        </span>
        <span class="theme-check" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="20 6 9 17 4 12"></polyline>
          </svg>
        </span>
      </button>`;
  }).join('');

  ['settings', 'cover'].forEach((prefix) => {
    const grid = document.getElementById(`${prefix}-wallpaper-grid`);
    if (grid) {
      grid.innerHTML = markup;
      grid.querySelectorAll('.wallpaper-card').forEach((btn) => {
        btn.addEventListener('click', () => {
          applyWallpaperSettings({ wallpaper: btn.dataset.wpId }, true);
        });
      });
    }

    const toggle = document.getElementById(`${prefix}-wallpaper-tint`);
    const box = document.getElementById(`${prefix}-tint-level-box`);
    const badge = document.getElementById(`${prefix}-tint-level-badge`);
    const slider = document.getElementById(`${prefix}-tint-slider`);
    const decBtn = document.getElementById(`${prefix}-tint-dec`);
    const incBtn = document.getElementById(`${prefix}-tint-inc`);

    if (toggle) toggle.checked = tintEnabled;
    if (box) box.hidden = !tintEnabled;
    if (badge) badge.textContent = `${tintLevel}%`;
    if (slider) slider.value = String(tintLevel);
    if (decBtn) decBtn.disabled = tintLevel <= 10;
    if (incBtn) incBtn.disabled = tintLevel >= 100;
  });
}

['settings', 'cover'].forEach((prefix) => {
  document.getElementById(`${prefix}-wallpaper-tint`)?.addEventListener('change', (e) => {
    applyWallpaperSettings({ tintEnabled: e.target.checked }, true);
  });
  document.getElementById(`${prefix}-tint-slider`)?.addEventListener('input', (e) => {
    applyWallpaperSettings({ tintLevel: Number(e.target.value) }, true);
  });
  document.getElementById(`${prefix}-tint-dec`)?.addEventListener('click', () => {
    const cur = normalizeTintLevel(store.settings.wallpaperTintLevel);
    applyWallpaperSettings({ tintLevel: Math.max(10, cur - 10) }, true);
  });
  document.getElementById(`${prefix}-tint-inc`)?.addEventListener('click', () => {
    const cur = normalizeTintLevel(store.settings.wallpaperTintLevel);
    applyWallpaperSettings({ tintLevel: Math.min(100, cur + 10) }, true);
  });
});

const coverThemeBtn = document.getElementById('cover-theme-btn');
if (coverThemeBtn) {
  coverThemeBtn.addEventListener('click', () => {
    pomodoro.resetTrigger();
    renderThemeGrids();
    renderWallpaperControls();
    openModal('modal-appearance');
  });
}

function syncSettingsUi() {
  renderThemeGrids();
  renderWallpaperControls();
  applyAvatarToElement(document.getElementById('settings-avatar-preview'), store.user);
  const removeAvatarBtn = document.getElementById('avatar-remove-btn');
  if (removeAvatarBtn) removeAvatarBtn.hidden = !store.user?.avatarUrl;
  document.getElementById('settings-displayname').value = store.user?.displayName || '';
  document.getElementById('settings-status').value = store.user?.statusText || '';
  document.getElementById('setting-lock-bg').checked = Boolean(store.settings.lockOnBackground);
  document.getElementById('setting-inactivity-min').value = String(store.settings.inactivityMinutes ?? 5);
  document.getElementById('setting-wakelock').checked = Boolean(store.settings.wakeLockEnabled);
  const chatSoundsToggle = document.getElementById('setting-chat-sounds');
  if (chatSoundsToggle) chatSoundsToggle.checked = store.settings.chatSoundsEnabled !== false;
  document.getElementById('setting-discreet-notif').checked = Boolean(store.settings.discreetNotifications);
  document.getElementById('settings-my-fp').textContent = store.user?.keyFingerprint || '—';
  const vaultStatusEl = document.getElementById('settings-vault-status');
  const vaultSetupOpenBtn = document.getElementById('vault-setup-open-btn');
  if (vaultStatusEl) {
    if (!getActiveIdentity()) {
      vaultStatusEl.textContent = 'Bloccata su questo dispositivo — tocca il pulsante sotto per sbloccare';
      if (vaultSetupOpenBtn) vaultSetupOpenBtn.textContent = 'Sblocca chat su questo dispositivo';
    } else if (store.user?.hasKeyVault) {
      vaultStatusEl.textContent = store.user?.encryptedKeyVault?.usesAccountPassword
        ? 'Attiva (sblocco automatico con la password dell\'account)'
        : 'Attiva (protetta da password di recupero separata)';
      if (vaultSetupOpenBtn) vaultSetupOpenBtn.textContent = 'Imposta / Cambia password di recupero chat';
    } else {
      vaultStatusEl.textContent = 'Non attiva — configurala per leggere le chat anche su altri dispositivi';
      if (vaultSetupOpenBtn) vaultSetupOpenBtn.textContent = 'Attiva sincronizzazione chat';
    }
  }

  const hasPin = Boolean(getPinConfig());
  document.getElementById('pin-status-label').textContent = hasPin ? 'Attivo' : 'Disattivo';
  document.getElementById('setting-pin-clear-btn').hidden = !hasPin;
  refreshPushSettingsUi();
  refreshLocalMediaStatsUi();
}

async function refreshLocalMediaStatsUi() {
  const el = document.getElementById('local-media-cache-stats');
  if (!el) return;
  const { count, totalBytes } = await getLocalMediaStats();
  const mb = (totalBytes / (1024 * 1024)).toFixed(1);
  el.textContent = count > 0
    ? `${count} file salvati sul dispositivo (${mb} MB) · Retention server: 30 giorni`
    : 'Nessun media in cache locale · Retention server: 30 giorni';
}

document.getElementById('clear-local-media-btn')?.addEventListener('click', async () => {
  await clearAllLocalMedia();
  await refreshLocalMediaStatsUi();
  showToast('Cache media locale svuotata.');
});

document.getElementById('admin-purge-media-btn')?.addEventListener('click', async () => {
  const btn = document.getElementById('admin-purge-media-btn');
  btn.disabled = true;
  btn.textContent = 'Pulizia...';
  try {
    const res = await adminApiRequest('/api/admin/storage/purge-expired', {
      method: 'POST',
      body: { days: 30 }
    });
    const mb = ((res.freedBytes || 0) / (1024 * 1024)).toFixed(2);
    showToast(res.purgedCount > 0
      ? `Rimossi ${res.purgedCount} media scaduti (${mb} MB liberati su D1/R2).`
      : 'Nessun media più vecchio di 30 giorni da rimuovere.');
    await loadAdminUsers();
  } catch (err) {
    showToast(err.message || 'Errore pulizia media.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Pulisci media >30gg';
  }
});

let lastPushError = '';

function setPushDiagnosticError(msg) {
  lastPushError = msg || '';
  const box = document.getElementById('push-error-box');
  const retryBtn = document.getElementById('push-retry-btn');
  if (!box) return;
  if (lastPushError) {
    box.textContent = lastPushError;
    box.hidden = false;
    if (retryBtn) retryBtn.hidden = false;
  } else {
    box.hidden = true;
    if (retryBtn) retryBtn.hidden = true;
  }
}

async function refreshPushSettingsUi({ preserveError = false } = {}) {
  const statusEl = document.getElementById('push-status-label');
  const toggleEl = document.getElementById('setting-discreet-notif');
  const testBtn = document.getElementById('push-test-btn');
  const revokeAllBtn = document.getElementById('push-revoke-all-btn');
  if (!statusEl) return;

  if (!preserveError) setPushDiagnosticError('');

  const support = getPushSupportInfo();
  if (!support.supported) {
    statusEl.textContent = 'Web Push non disponibile in questo contesto.';
    setPushDiagnosticError(support.reason);
    toggleEl.checked = false;
    testBtn.hidden = true;
    revokeAllBtn.hidden = true;
    return;
  }

  const permDiag = diagnosePermissionState();
  if (!permDiag.ok && !preserveError) {
    setPushDiagnosticError(permDiag.message);
  }

  try {
    const [sub, serverStatus] = await Promise.all([
      getCurrentPushSubscription(),
      apiRequest('/api/push/status').catch(() => ({ configured: true, deviceCount: 0 }))
    ]);
    const isSubscribed = Boolean(sub);
    toggleEl.checked = isSubscribed;
    saveSettings({ discreetNotifications: isSubscribed });

    const permLabel = ('Notification' in window)
      ? ({ granted: 'Concesso', denied: 'Bloccato', default: 'Da richiedere' }[Notification.permission] || Notification.permission)
      : 'Non supportato';

    const count = Number(serverStatus?.deviceCount || 0);
    if (!serverStatus?.configured) {
      statusEl.textContent = `Permesso: ${permLabel} · Server VAPID non configurato.`;
      setPushDiagnosticError('Le chiavi VAPID non risultano configurate sul server.');
    } else if (isSubscribed) {
      setPushDiagnosticError('');
      statusEl.textContent = `Attive su questo dispositivo · ${count} ${count === 1 ? 'dispositivo collegato' : 'dispositivi collegati'} (suono di sistema a schermo bloccato).`;
    } else {
      statusEl.textContent = count > 0
        ? `Disattive su questo dispositivo (Permesso: ${permLabel}) · ${count} altri dispositivi collegati.`
        : `Disattive (Permesso browser: ${permLabel}). Attiva per promemoria neutri anche a app chiusa.`;
    }
    testBtn.hidden = !isSubscribed;
    revokeAllBtn.hidden = count === 0;
  } catch (err) {
    statusEl.textContent = 'Errore controllo stato Web Push.';
    if (!preserveError) setPushDiagnosticError(err?.message || 'Impossibile verificare lo stato Web Push.');
  }
}

// ==================== AVATAR PHOTO EDITOR ====================
const avatarEditor = createAvatarEditor({
  onSave: async (avatarDataUrl) => {
    const res = await apiRequest('/api/me', {
      method: 'PATCH',
      body: { avatarUrl: avatarDataUrl }
    });
    saveSession(store.token, res.user);
    renderMeHeader();
    syncSettingsUi();
    showToast('Foto profilo aggiornata!');
  }
});

const avatarFileInput = document.getElementById('avatar-file-input');
function triggerAvatarPicker() {
  if (avatarFileInput) avatarFileInput.click();
}

document.getElementById('avatar-choose-btn')?.addEventListener('click', triggerAvatarPicker);
document.getElementById('settings-avatar-preview')?.addEventListener('click', triggerAvatarPicker);

avatarFileInput?.addEventListener('change', () => {
  const file = avatarFileInput.files?.[0];
  avatarFileInput.value = '';
  if (!file) return;
  try {
    avatarEditor.openWithFile(file);
  } catch (err) {
    showToast(err.message || 'Seleziona un file immagine valido.');
  }
});

document.getElementById('avatar-remove-btn')?.addEventListener('click', async () => {
  const btn = document.getElementById('avatar-remove-btn');
  btn.disabled = true;
  try {
    const res = await apiRequest('/api/me', {
      method: 'PATCH',
      body: { avatarUrl: null }
    });
    saveSession(store.token, res.user);
    renderMeHeader();
    syncSettingsUi();
    showToast('Foto profilo rimossa.');
  } catch (err) {
    showToast(err.message || 'Errore rimozione foto profilo.');
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('me-avatar')?.addEventListener('click', () => {
  syncSettingsUi();
  document.getElementById('settings-profile-msg').hidden = true;
  openModal('modal-settings');
});

document.getElementById('peer-avatar')?.addEventListener('click', () => {
  const conv = getConversationById(store.activeConversationId);
  if (!conv?.peer?.avatarUrl) return;
  openLightbox({
    type: 'image',
    url: conv.peer.avatarUrl,
    downloadUrl: conv.peer.avatarUrl,
    name: `${conv.peer.displayName || conv.peer.username}.jpg`
  });
});

document.getElementById('open-settings-btn').addEventListener('click', () => {
  syncSettingsUi();
  document.getElementById('settings-profile-msg').hidden = true;
  openModal('modal-settings');
});

document.getElementById('copy-my-fp-btn')?.addEventListener('click', async () => {
  const fp = document.getElementById('settings-my-fp')?.textContent?.trim();
  if (!fp || fp === '—') {
    showToast('Nessun fingerprint disponibile da copiare.');
    return;
  }
  try {
    await navigator.clipboard.writeText(fp);
    showToast('Fingerprint copiato negli appunti!');
  } catch {
    showToast('Impossibile copiare automaticamente. Seleziona e copia il codice.');
  }
});

// ==================== SUPERADMIN CENTRAL WORKSPACE & TEMPORARY ELEVATION ====================
const adminDashboardView = document.getElementById('admin-dashboard-view');
const adminTempBanner = document.getElementById('admin-temp-banner');
const adminExitTempBtn = document.getElementById('admin-exit-temp-btn');
const sidebarAdminBtn = document.getElementById('sidebar-admin-btn');
let tempAdminToken = null;
let tempAdminUserId = null;
let pendingSuperAuthCode = '';

function isSuperAdminActive() {
  return Boolean(tempAdminToken) || store.user?.role === 'SUPERADMIN';
}

function getEffectiveAdminUserId() {
  return tempAdminUserId || store.user?.id || null;
}

function syncAdminSidebarButton() {
  if (sidebarAdminBtn) {
    sidebarAdminBtn.hidden = !isSuperAdminActive();
  }
}

function adminApiRequest(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (tempAdminToken) {
    headers.Authorization = `Bearer ${tempAdminToken}`;
  }
  return apiRequest(path, { ...options, headers });
}

async function openAdminDashboard() {
  if (!adminDashboardView || !isSuperAdminActive()) return;
  stopTypingNow();
  store.activeConversationId = null;
  rerenderSidebar();
  chatShell.classList.add('has-active-chat');
  document.getElementById('chat-empty-state').hidden = true;
  document.getElementById('active-chat-container').hidden = true;
  adminDashboardView.hidden = false;

  const isTemp = Boolean(tempAdminToken) && store.user?.role !== 'SUPERADMIN';
  if (adminTempBanner) adminTempBanner.hidden = !isTemp;
  if (adminExitTempBtn) adminExitTempBtn.hidden = !isTemp;
  syncAdminSidebarButton();
  await loadAdminUsers();
}

function closeAdminDashboard() {
  if (adminDashboardView) adminDashboardView.hidden = true;
  if (store.activeConversationId) {
    document.getElementById('active-chat-container').hidden = false;
  } else {
    document.getElementById('chat-empty-state').hidden = false;
    chatShell.classList.remove('has-active-chat');
  }
}

function revokeTempAdminSession() {
  if (!tempAdminToken) return;
  const tok = tempAdminToken;
  tempAdminToken = null;
  tempAdminUserId = null;
  if (adminTempBanner) adminTempBanner.hidden = true;
  if (adminExitTempBtn) adminExitTempBtn.hidden = true;
  syncAdminSidebarButton();
  if (store.user?.role !== 'SUPERADMIN') {
    closeAdminDashboard();
  }
  apiRequest('/api/auth/logout', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok}` }
  }).catch(() => {});
}

sidebarAdminBtn?.addEventListener('click', () => {
  openAdminDashboard();
});

document.getElementById('admin-mobile-back-btn')?.addEventListener('click', () => {
  chatShell.classList.remove('has-active-chat');
});

function openSuperAuthModal(code) {
  pendingSuperAuthCode = code;
  const pwInput = document.getElementById('super-auth-password');
  const errEl = document.getElementById('super-auth-error');
  if (pwInput) pwInput.value = '';
  if (errEl) errEl.hidden = true;
  openModal('modal-super-auth');
  setTimeout(() => pwInput?.focus(), 60);
}

document.getElementById('super-auth-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const pwInput = document.getElementById('super-auth-password');
  const errEl = document.getElementById('super-auth-error');
  const btn = document.getElementById('super-auth-submit-btn');
  errEl.hidden = true;

  const password = pwInput.value;
  if (!password) {
    errEl.textContent = 'Inserisci la Super Password Tecnica.';
    errEl.hidden = false;
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Verifica in corso...';
  try {
    const res = await apiRequest('/api/admin/elevate', {
      method: 'POST',
      body: { code: pendingSuperAuthCode, password }
    });
    tempAdminToken = res.adminToken;
    tempAdminUserId = res.adminUser?.id || null;
    pwInput.value = '';
    closeModal('modal-super-auth');
    await openAdminDashboard();
    showToast('Pannello Super Tecnico aperto al centro.');
  } catch (err) {
    errEl.textContent = err.message || 'Super Password non valida.';
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sblocca Pannello Tecnico';
  }
});

adminExitTempBtn?.addEventListener('click', () => {
  revokeTempAdminSession();
  showToast('Sessione Super Tecnico chiusa.');
});

async function loadAdminUsers() {
  const listEl = document.getElementById('admin-users-list');
  const convListEl = document.getElementById('admin-convs-list');
  const errEl = document.getElementById('admin-users-error');
  if (!listEl || !errEl) return;
  errEl.hidden = true;
  listEl.innerHTML = '<div class="loading-inline"><span class="spinner"></span><span>Caricamento database live...</span></div>';
  if (convListEl) convListEl.innerHTML = '';
  try {
    const data = await adminApiRequest('/api/admin/users');
    document.getElementById('admin-stat-users').textContent = String(data.stats?.totalUsers ?? 0);
    document.getElementById('admin-stat-convs').textContent = String(data.stats?.totalConversations ?? 0);
    document.getElementById('admin-stat-msgs').textContent = String(data.stats?.totalMessages ?? 0);
    const attMb = ((data.stats?.totalAttachmentBytes || 0) / (1024 * 1024)).toFixed(1);
    const attEl = document.getElementById('admin-stat-atts');
    if (attEl) attEl.textContent = `${data.stats?.totalAttachments ?? 0} (${attMb}MB)`;
    const pushEl = document.getElementById('admin-stat-push');
    if (pushEl) pushEl.textContent = String(data.stats?.totalPushDevices ?? 0);

    const effectiveAdminId = getEffectiveAdminUserId();
    const users = data.users || [];
    if (users.length === 0) {
      listEl.innerHTML = '<div class="loading-inline">Nessun utente registrato.</div>';
    } else {
      listEl.innerHTML = users.map((u) => {
        const isMe = u.id === effectiveAdminId;
        const roleTag = u.role === 'SUPERADMIN' ? '<span class="superadmin-badge">SUPERADMIN</span>' : '';
        const safeName = (u.displayName || u.username).replace(/[<>&"]/g, '');
        const safeUser = (u.username || '').replace(/[<>&"]/g, '');
        return `
          <div class="admin-user-row">
            <div class="admin-user-top">
              <div>
                <strong>${safeName}</strong> <span class="muted-text">@${safeUser}</span> ${roleTag}
                <div class="muted-text" style="font-size:11.5px;">Sessioni: ${u.activeSessions} · Push: ${u.pushDevices} · Vault: ${u.hasKeyVault ? 'Sì' : 'No'}</div>
              </div>
            </div>
            <div class="admin-user-actions">
              <button type="button" class="btn-secondary btn-xs" data-admin-reset="${u.id}" data-admin-username="${safeUser}">Reset password</button>
              ${!isMe ? `<button type="button" class="btn-secondary btn-xs" data-admin-revoke="${u.id}" data-admin-username="${safeUser}">Revoca sessioni</button>` : ''}
              ${!isMe ? `<button type="button" class="btn-warning btn-xs" data-admin-delete="${u.id}" data-admin-username="${safeUser}">Elimina</button>` : ''}
            </div>
          </div>`;
      }).join('');
    }

    if (convListEl) {
      const convs = data.conversations || [];
      if (convs.length === 0) {
        convListEl.innerHTML = '<div class="loading-inline">Nessuna conversazione nel database.</div>';
      } else {
        convListEl.innerHTML = convs.map((c) => {
          const safeA = (c.userA || '').replace(/[<>&"]/g, '');
          const safeB = (c.userB || '').replace(/[<>&"]/g, '');
          return `
            <div class="admin-user-row">
              <div class="admin-user-top">
                <div>
                  <strong>${safeA} ↔ ${safeB}</strong>
                  <div class="muted-text" style="font-size:11.5px;">Messaggi: ${c.messageCount}</div>
                </div>
              </div>
              <div class="admin-user-actions">
                <button type="button" class="btn-secondary btn-xs" data-admin-clear-conv="${c.id}" data-admin-conv-label="${safeA} ↔ ${safeB}">Svuota</button>
                <button type="button" class="btn-warning btn-xs" data-admin-del-conv="${c.id}" data-admin-conv-label="${safeA} ↔ ${safeB}">Elimina chat</button>
              </div>
            </div>`;
        }).join('');
      }
    }

    listEl.querySelectorAll('[data-admin-reset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const uname = btn.dataset.adminUsername;
        const newPassword = window.prompt(`Inserisci la nuova password (min 8 caratteri) per @${uname}:`);
        if (newPassword === null) return;
        if (newPassword.length < 8) {
          showToast('La password deve avere almeno 8 caratteri.');
          return;
        }
        btn.disabled = true;
        try {
          await adminApiRequest(`/api/admin/users/${encodeURIComponent(btn.dataset.adminReset)}/reset-password`, {
            method: 'POST',
            body: { newPassword }
          });
          showToast(`Password aggiornata e sessioni revocate per @${uname}.`);
          await loadAdminUsers();
        } catch (err) {
          errEl.textContent = err.message || 'Errore reset password.';
          errEl.hidden = false;
        } finally {
          btn.disabled = false;
        }
      });
    });

    listEl.querySelectorAll('[data-admin-revoke]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const uname = btn.dataset.adminUsername;
        btn.disabled = true;
        try {
          const res = await adminApiRequest(`/api/admin/users/${encodeURIComponent(btn.dataset.adminRevoke)}/revoke-sessions`, {
            method: 'POST'
          });
          showToast(`Revocate ${res.revoked || 0} sessioni per @${uname}.`);
          await loadAdminUsers();
        } catch (err) {
          errEl.textContent = err.message || 'Errore revoca sessioni.';
          errEl.hidden = false;
        } finally {
          btn.disabled = false;
        }
      });
    });

    listEl.querySelectorAll('[data-admin-delete]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const uname = btn.dataset.adminUsername;
        if (!window.confirm(`Eliminare definitivamente l'account @${uname} e tutte le sue conversazioni?`)) return;
        btn.disabled = true;
        try {
          await adminApiRequest(`/api/admin/users/${encodeURIComponent(btn.dataset.adminDelete)}`, {
            method: 'DELETE'
          });
          showToast(`Account @${uname} eliminato.`);
          await loadAdminUsers();
          await loadConversations().catch(() => {});
        } catch (err) {
          errEl.textContent = err.message || 'Errore eliminazione account.';
          errEl.hidden = false;
        } finally {
          btn.disabled = false;
        }
      });
    });

    convListEl?.querySelectorAll('[data-admin-clear-conv]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const label = btn.dataset.adminConvLabel;
        if (!window.confirm(`Svuotare tutti i messaggi e allegati di "${label}"?`)) return;
        btn.disabled = true;
        try {
          await adminApiRequest(`/api/admin/conversations/${encodeURIComponent(btn.dataset.adminClearConv)}/clear`, {
            method: 'POST'
          });
          showToast(`Chat "${label}" svuotata.`);
          await loadAdminUsers();
          await loadConversations().catch(() => {});
        } catch (err) {
          errEl.textContent = err.message || 'Errore svuotamento chat.';
          errEl.hidden = false;
        } finally {
          btn.disabled = false;
        }
      });
    });

    convListEl?.querySelectorAll('[data-admin-del-conv]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const label = btn.dataset.adminConvLabel;
        if (!window.confirm(`Eliminare completamente la conversazione "${label}" dal database?`)) return;
        btn.disabled = true;
        try {
          await adminApiRequest(`/api/admin/conversations/${encodeURIComponent(btn.dataset.adminDelConv)}`, {
            method: 'DELETE'
          });
          showToast(`Chat "${label}" eliminata.`);
          await loadAdminUsers();
          await loadConversations().catch(() => {});
        } catch (err) {
          errEl.textContent = err.message || 'Errore eliminazione chat.';
          errEl.hidden = false;
        } finally {
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    if (err.status === 401 && tempAdminToken) {
      revokeTempAdminSession();
      showToast('Sessione Super Tecnico scaduta.');
      return;
    }
    errEl.textContent = err.message || 'Impossibile caricare i dati del database.';
    errEl.hidden = false;
    listEl.innerHTML = '';
  }
}

document.getElementById('admin-refresh-users-btn')?.addEventListener('click', () => loadAdminUsers());

document.getElementById('admin-custom-invite-btn')?.addEventListener('click', async () => {
  const input = document.getElementById('admin-custom-invite-code');
  const btn = document.getElementById('admin-custom-invite-btn');
  const msgEl = document.getElementById('admin-custom-invite-msg');
  const errEl = document.getElementById('admin-custom-invite-error');
  msgEl.hidden = true;
  errEl.hidden = true;
  const code = input.value.trim();
  if (!code) {
    errEl.textContent = 'Inserisci un codice personalizzato (es. FLUX-0000-0000-0000).';
    errEl.hidden = false;
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Salvataggio...';
  try {
    const res = await adminApiRequest('/api/admin/invites/custom', {
      method: 'POST',
      body: { code, reusable: true, label: 'Invito Super Tecnico (multi-uso)' }
    });
    msgEl.textContent = `Codice tecnico multi-uso attivo: ${res.invite.code}`;
    msgEl.hidden = false;
    showToast(`Codice tecnico ${res.invite.code} attivato!`);
  } catch (err) {
    errEl.textContent = err.message || 'Errore creazione codice personalizzato.';
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Crea / Aggiorna';
  }
});

document.getElementById('admin-rotate-pw-btn')?.addEventListener('click', async () => {
  const curEl = document.getElementById('admin-current-pw');
  const newEl = document.getElementById('admin-new-pw');
  const btn = document.getElementById('admin-rotate-pw-btn');
  const msgEl = document.getElementById('admin-rotate-msg');
  const errEl = document.getElementById('admin-rotate-error');
  msgEl.hidden = true;
  errEl.hidden = true;
  if (newEl.value.length < 8) {
    errEl.textContent = 'La nuova Super Password deve avere almeno 8 caratteri.';
    errEl.hidden = false;
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Aggiornamento...';
  try {
    await adminApiRequest('/api/admin/rotate-password', {
      method: 'POST',
      body: { currentPassword: curEl.value, newPassword: newEl.value }
    });
    curEl.value = '';
    newEl.value = '';
    msgEl.textContent = 'Super Password Tecnica aggiornata (tutte le altre sessioni sono state revocate).';
    msgEl.hidden = false;
    showToast('Super Password aggiornata!');
  } catch (err) {
    errEl.textContent = err.message || 'Errore rotazione Super Password.';
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Aggiorna Super Password';
  }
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
document.getElementById('setting-chat-sounds')?.addEventListener('change', (e) => {
  saveSettings({ chatSoundsEnabled: e.target.checked });
  if (e.target.checked) playFluxSendSound();
});
document.getElementById('test-chat-sound-btn')?.addEventListener('click', () => {
  playFluxSendSound();
});
async function handlePushToggle(want) {
  const toggle = document.getElementById('setting-discreet-notif');
  const statusEl = document.getElementById('push-status-label');
  toggle.disabled = true;
  setPushDiagnosticError('');
  if (statusEl) {
    statusEl.textContent = want ? 'Attivazione notifiche Web Push in corso...' : 'Disattivazione notifiche in corso...';
  }
  let hadError = false;
  try {
    if (want) {
      await subscribeDevicePush(apiRequest);
      saveSettings({ discreetNotifications: true });
      showToast('Notifiche stealth in background attivate!');
    } else {
      await unsubscribeDevicePush(apiRequest, false);
      saveSettings({ discreetNotifications: false });
      showToast('Notifiche disattivate su questo dispositivo.');
    }
  } catch (err) {
    hadError = true;
    toggle.checked = !want;
    saveSettings({ discreetNotifications: toggle.checked });
    setPushDiagnosticError(err.message || 'Errore configurazione Web Push.');
  } finally {
    toggle.disabled = false;
    await refreshPushSettingsUi({ preserveError: hadError });
  }
}

document.getElementById('setting-discreet-notif').addEventListener('change', (e) => {
  handlePushToggle(e.target.checked);
});

document.getElementById('push-retry-btn').addEventListener('click', () => {
  document.getElementById('setting-discreet-notif').checked = true;
  handlePushToggle(true);
});

document.getElementById('push-test-btn').addEventListener('click', async () => {
  const btn = document.getElementById('push-test-btn');
  btn.disabled = true;
  btn.textContent = 'Invio...';
  setPushDiagnosticError('');
  try {
    const res = await apiRequest('/api/push/test', { method: 'POST' });
    if (res.sent > 0) {
      showToast(`Notifica stealth inviata (${res.sent} ${res.sent === 1 ? 'dispositivo' : 'dispositivi'})!`);
    } else if (res.failed > 0) {
      const detail = (res.details || []).find((d) => !d.ok);
      setPushDiagnosticError(`Invio push rifiutato dal servizio del browser (HTTP ${detail?.status || 'errore'}${detail?.error ? `: ${detail.error}` : ''}). Prova a disattivare e riattivare il toggle.`);
    } else {
      setPushDiagnosticError('Nessun dispositivo attivo registrato: disattiva e riattiva il toggle notifiche.');
    }
  } catch (err) {
    setPushDiagnosticError(err.message || 'Invio test fallito.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Invia notifica di test';
  }
});

document.getElementById('push-revoke-all-btn').addEventListener('click', async () => {
  if (!confirm('Revocare le notifiche push su tutti i dispositivi collegati a questo account?')) return;
  try {
    await unsubscribeDevicePush(apiRequest, true);
    saveSettings({ discreetNotifications: false });
    await refreshPushSettingsUi();
    showToast('Notifiche revocate su tutti i dispositivi.');
  } catch (err) {
    showToast(err.message || 'Errore revoca dispositivi.');
  }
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
    const record = await importKeyBackupJson(text, passphrase, store.user?.id);
    const vault = await createEncryptedKeyVault(record, passphrase, store.user?.username || 'user', false);
    const res = await apiRequest('/api/me/key-vault', {
      method: 'PUT',
      body: {
        encryptedKeyVault: vault,
        publicKeyJwk: record.publicKeyJwk,
        keyFingerprint: record.fingerprint,
        forceRotate: record.fingerprint !== store.user?.keyFingerprint
      }
    });
    if (res?.user) saveSession(store.token, res.user);
    updateVaultBanner('ready');
    await redecryptAllLoadedMessages();
    syncSettingsUi();
    showToast('Chiavi importate e sincronizzate nel Key Vault!');
  } catch (err) {
    showToast('Impossibile importare il backup: ' + (err.message || 'passphrase errata.'));
  }
});

document.getElementById('logout-btn').addEventListener('click', async () => {
  cancelVoiceRecordingUi();
  revokeTempAdminSession();
  if (adminDashboardView) adminDashboardView.hidden = true;
  if (sidebarAdminBtn) sidebarAdminBtn.hidden = true;
  document.getElementById('active-chat-container').hidden = true;
  document.getElementById('chat-empty-state').hidden = false;
  chatShell.classList.remove('has-active-chat');
  const searchEl = document.getElementById('chat-search-input');
  if (searchEl) searchEl.value = '';
  try {
    await unsubscribeDevicePush(apiRequest, false);
  } catch {
    // ignore push revoke error on offline logout
  }
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
  } catch {
    // proceed with local logout even offline
  }
  const loggedOutUserId = store.user?.id;
  realtime.disconnect();
  clearActiveIdentity();
  clearSession();
  if (loggedOutUserId) clearUserChatCache(loggedOutUserId).catch(() => {});
  store.conversations = [];
  store.activeConversationId = null;
  store.messagesByConv.clear();
  store.decryptedCache.clear();
  store.onlineUsers.clear();
  store.typingByConv.clear();
  rerenderSidebar();
  saveSettings({ discreetNotifications: false });
  closeAllModals();
  transitionTo(APP_STATES.COVER_POMODORO, 'logout');
  showToast('Disconnessione effettuata.');
});

// ==================== BOOTSTRAP ====================
applyTheme(store.settings.theme || 'cobalt', false);
applyWallpaperSettings({}, false);
['chat-sidebar-version', 'chat-header-version'].forEach((id) => {
  const el = document.getElementById(id);
  if (el) el.textContent = `v${APP_VERSION}`;
});
initPwa({
  showToast,
  onForceStealthCover: () => {
    if (getAppState() !== APP_STATES.COVER_POMODORO) {
      lockToCover('notification-click');
    }
  }
});
bindScrollableHoverFix();
bindGlassSpotlight();
syncViews(APP_STATES.COVER_POMODORO);
console.debug(`Flux v${APP_VERSION} initialized in stealth cover mode.`);
