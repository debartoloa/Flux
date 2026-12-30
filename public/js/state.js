import { APP_STATES, DEFAULT_SETTINGS, STORAGE_KEYS } from './config.js';

const ALLOWED_TRANSITIONS = new Map([
  [APP_STATES.COVER_POMODORO, [APP_STATES.PIN_CHALLENGE, APP_STATES.AUTH_GATE, APP_STATES.CHAT_ACTIVE]],
  [APP_STATES.PIN_CHALLENGE, [APP_STATES.COVER_POMODORO, APP_STATES.AUTH_GATE, APP_STATES.CHAT_ACTIVE]],
  [APP_STATES.AUTH_GATE, [APP_STATES.COVER_POMODORO, APP_STATES.CHAT_ACTIVE]],
  [APP_STATES.CHAT_ACTIVE, [APP_STATES.COVER_POMODORO, APP_STATES.AUTH_GATE]]
]);

let currentState = APP_STATES.COVER_POMODORO;
const stateListeners = new Set();

export function getAppState() {
  return currentState;
}

export function transitionTo(nextState, reason = '') {
  if (nextState === currentState) return true;
  const allowed = ALLOWED_TRANSITIONS.get(currentState) || [];
  if (!allowed.includes(nextState)) {
    console.warn(`[FSM] Blocked transition: ${currentState} -> ${nextState} (${reason})`);
    return false;
  }
  const prev = currentState;
  currentState = nextState;
  console.debug(`[FSM] ${prev} -> ${nextState}${reason ? ` (${reason})` : ''}`);
  for (const fn of stateListeners) {
    fn(nextState, prev, reason);
  }
  return true;
}

export function onStateChange(fn) {
  stateListeners.add(fn);
  return () => stateListeners.delete(fn);
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.SETTINGS);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export const store = {
  token: localStorage.getItem(STORAGE_KEYS.TOKEN) || null,
  user: (() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.USER);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  })(),
  settings: loadSettings(),
  conversations: [],
  activeConversationId: null,
  messagesByConv: new Map(),      // convId -> Array<message>
  decryptedCache: new Map(),      // messageId -> { text, error }
  onlineUsers: new Set(),         // Set<userId>
  typingByConv: new Map(),        // convId -> boolean
  wsStatus: 'disconnected',       // 'connecting' | 'connected' | 'disconnected'
  pendingFile: null               // File | null
};

export function saveSettings(partial) {
  store.settings = { ...store.settings, ...partial };
  try {
    localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(store.settings));
  } catch {
    // ignore quota errors
  }
}

export function saveSession(token, user) {
  store.token = token;
  store.user = user;
  if (token) {
    localStorage.setItem(STORAGE_KEYS.TOKEN, token);
  } else {
    localStorage.removeItem(STORAGE_KEYS.TOKEN);
  }
  if (user) {
    localStorage.setItem(STORAGE_KEYS.USER, JSON.stringify(user));
  } else {
    localStorage.removeItem(STORAGE_KEYS.USER);
  }
}

export function clearSession() {
  saveSession(null, null);
  store.conversations = [];
  store.activeConversationId = null;
  store.messagesByConv.clear();
  store.decryptedCache.clear();
  store.typingByConv.clear();
  store.onlineUsers.clear();
  store.pendingFile = null;
}
