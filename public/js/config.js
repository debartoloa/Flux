export const APP_VERSION = '0.1.0';

export const APP_STATES = Object.freeze({
  COVER_POMODORO: 'COVER_POMODORO',
  PIN_CHALLENGE: 'PIN_CHALLENGE',
  AUTH_GATE: 'AUTH_GATE',
  CHAT_ACTIVE: 'CHAT_ACTIVE'
});

export const POMODORO_MODES = Object.freeze({
  focus: { label: 'SESSIONE DI FOCUS', seconds: 25 * 60, tip: 'Mantieni la concentrazione per 25 minuti, poi concediti una breve pausa.' },
  shortBreak: { label: 'PAUSA BREVE', seconds: 5 * 60, tip: 'Alzati, bevi un bicchiere d\'acqua e rilassa gli occhi per 5 minuti.' },
  longBreak: { label: 'PAUSA LUNGA', seconds: 15 * 60, tip: 'Ottimo lavoro! Recupera energie prima del prossimo ciclo.' }
});

// Anti-false-positive thresholds for the stealth RESET x 7 trigger
export const STEALTH_TRIGGER = Object.freeze({
  TAP_TARGET: 7,
  MIN_TAP_INTERVAL_MS: 60,
  MAX_TAP_INTERVAL_MS: 1200,
  MAX_TOTAL_WINDOW_MS: 5000
});

export const STORAGE_KEYS = Object.freeze({
  TOKEN: 'flux_session_token',
  USER: 'flux_user_profile',
  SETTINGS: 'flux_settings_v1',
  PIN_CONFIG: 'flux_pin_v1',
  DAILY_STATS: 'flux_pomodoro_stats_v1'
});

export const DEFAULT_SETTINGS = Object.freeze({
  lockOnBackground: true,
  inactivityMinutes: 5,
  wakeLockEnabled: false,
  discreetNotifications: false,
  soundEnabled: true
});
