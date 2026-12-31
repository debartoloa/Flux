export const APP_VERSION = '0.11.1';

export const APP_STATES = Object.freeze({
  COVER_POMODORO: 'COVER_POMODORO',
  PIN_CHALLENGE: 'PIN_CHALLENGE',
  AUTH_GATE: 'AUTH_GATE',
  CHAT_ACTIVE: 'CHAT_ACTIVE'
});

export const THEMES = Object.freeze([
  {
    id: 'cobalt',
    name: 'Blu Zaffiro',
    subtitle: 'Vetro blu notte',
    themeColor: '#060b16',
    colorScheme: 'dark',
    swatchBg: 'linear-gradient(135deg, #071126, #11244d)',
    swatchAccent: '#3b82f6',
    swatchGlow: '#38bdf8'
  },
  {
    id: 'ocean',
    name: 'Oceano Ciano',
    subtitle: 'Abisso cristallino',
    themeColor: '#04111a',
    colorScheme: 'dark',
    swatchBg: 'linear-gradient(135deg, #04131f, #0c354c)',
    swatchAccent: '#0ea5e9',
    swatchGlow: '#22d3ee'
  },
  {
    id: 'amethyst',
    name: 'Viola Ametista',
    subtitle: 'Indaco prismatico',
    themeColor: '#0b0818',
    colorScheme: 'dark',
    swatchBg: 'linear-gradient(135deg, #0d081c, #281652)',
    swatchAccent: '#8b5cf6',
    swatchGlow: '#c084fc'
  },
  {
    id: 'emerald',
    name: 'Smeraldo',
    subtitle: 'Giada profonda',
    themeColor: '#061210',
    colorScheme: 'dark',
    swatchBg: 'linear-gradient(135deg, #061411, #0d362d)',
    swatchAccent: '#10b981',
    swatchGlow: '#34d399'
  },
  {
    id: 'amber',
    name: 'Ambra Tramonto',
    subtitle: 'Oro caldo specchiato',
    themeColor: '#130c06',
    colorScheme: 'dark',
    swatchBg: 'linear-gradient(135deg, #160e07, #3d240c)',
    swatchAccent: '#f59e0b',
    swatchGlow: '#fbbf24'
  },
  {
    id: 'frost',
    name: 'Cristallo Chiaro',
    subtitle: 'Ghiaccio satinato',
    themeColor: '#e8f0fe',
    colorScheme: 'light',
    swatchBg: 'linear-gradient(135deg, #e8f1ff, #ffffff)',
    swatchAccent: '#2563eb',
    swatchGlow: '#60a5fa'
  }
]);

export const WALLPAPERS = Object.freeze([
  { id: 'none', name: 'Aurora Pura', subtitle: 'Sfondo classico' },
  { id: 'silk', name: 'Seta Fluida', subtitle: 'Onde satinate' },
  { id: 'glass', name: 'Vetro Liquido', subtitle: 'Riflessi ottici' },
  { id: 'doodle', name: 'Notte Doodle', subtitle: 'Trama minimalista' },
  { id: 'monolith', name: 'Monolite', subtitle: 'Pietra e vetro' },
  { id: 'botanical', name: 'Ombre Zen', subtitle: 'Foglie su vetro' },
  { id: 'cosmos', name: 'Cosmo Sottile', subtitle: 'Stelle e foschia' },
  { id: 'atelier', name: 'Luce Radente', subtitle: 'Architettura LED' }
]);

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
  theme: 'cobalt',
  wallpaper: 'none',
  wallpaperTintEnabled: false,
  wallpaperTintLevel: 40,
  lockOnBackground: true,
  inactivityMinutes: 5,
  wakeLockEnabled: false,
  discreetNotifications: false,
  chatSoundsEnabled: true,
  soundEnabled: true
});
