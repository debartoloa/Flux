import { POMODORO_MODES, STEALTH_TRIGGER, STORAGE_KEYS } from './config.js';

const RING_CIRCUMFERENCE = 2 * Math.PI * 122;

/**
 * Anti-false-positive detector for RESET x 7.
 * Resets its counter on slow gaps, rapid bounce clicks, total window timeout,
 * mode changes, timer start/pause, visibility changes, or window blur.
 */
export function createStealthTrigger(onUnlock) {
  let count = 0;
  let firstTapAt = 0;
  let lastTapAt = 0;
  let resetTimer = null;

  function reset() {
    count = 0;
    firstTapAt = 0;
    lastTapAt = 0;
    if (resetTimer) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
  }

  function registerTap() {
    const now = performance.now();

    if (count > 0) {
      const gap = now - lastTapAt;
      const total = now - firstTapAt;
      // Ignore accidental ultra-fast double bounce
      if (gap < STEALTH_TRIGGER.MIN_TAP_INTERVAL_MS) {
        return;
      }
      if (gap > STEALTH_TRIGGER.MAX_TAP_INTERVAL_MS || total > STEALTH_TRIGGER.MAX_TOTAL_WINDOW_MS) {
        reset();
      }
    }

    if (count === 0) {
      firstTapAt = now;
    }
    count += 1;
    lastTapAt = now;

    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(reset, STEALTH_TRIGGER.MAX_TAP_INTERVAL_MS + 100);

    if (count >= STEALTH_TRIGGER.TAP_TARGET) {
      reset();
      onUnlock();
    }
  }

  return { registerTap, reset };
}

/**
 * Screen Wake Lock helper with automatic re-acquisition on visibilitychange.
 */
export function createWakeLockManager(onStatusChange = () => {}) {
  let sentinel = null;
  let desired = false;

  async function acquire() {
    if (!desired || !('wakeLock' in navigator) || document.visibilityState !== 'visible') {
      return false;
    }
    try {
      if (sentinel && !sentinel.released) return true;
      sentinel = await navigator.wakeLock.request('screen');
      sentinel.addEventListener('release', () => {
        onStatusChange(false);
      });
      onStatusChange(true);
      return true;
    } catch {
      onStatusChange(false);
      return false;
    }
  }

  async function release() {
    if (sentinel) {
      try {
        await sentinel.release();
      } catch {
        // ignore
      }
      sentinel = null;
    }
    onStatusChange(false);
  }

  async function setEnabled(enabled) {
    desired = Boolean(enabled);
    if (desired) {
      return acquire();
    }
    await release();
    return false;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && desired) {
      acquire();
    }
  });

  return {
    setEnabled,
    acquire,
    release,
    isSupported: () => 'wakeLock' in navigator
  };
}

let sharedAudioCtx = null;

function getAudioContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AudioCtx();
  }
  if (sharedAudioCtx.state === 'suspended') {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

export function playBellChime() {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(528, now);
    osc.frequency.exponentialRampToValueAtTime(396, now + 0.9);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.18, now + 0.04);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.1);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 1.15);
  } catch {
    // Audio playback may be blocked without prior user interaction
  }
}

/**
 * Brief (~160 ms) liquid "fluxante" send sound synthesized via Web Audio API.
 * Smooth upward fluid sweep + delicate glass harmonic shimmer.
 */
export function playFluxSendSound() {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    // Master gentle low-pass for silky liquid character
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1400, now);
    filter.frequency.exponentialRampToValueAtTime(2800, now + 0.09);
    filter.frequency.exponentialRampToValueAtTime(1600, now + 0.18);
    filter.connect(ctx.destination);

    // Core fluid sweep ("floop-whoosh")
    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(320, now);
    osc1.frequency.exponentialRampToValueAtTime(840, now + 0.11);
    osc1.frequency.exponentialRampToValueAtTime(760, now + 0.16);
    gain1.gain.setValueAtTime(0.0001, now);
    gain1.gain.exponentialRampToValueAtTime(0.13, now + 0.022);
    gain1.gain.exponentialRampToValueAtTime(0.0001, now + 0.17);
    osc1.connect(gain1);
    gain1.connect(filter);
    osc1.start(now);
    osc1.stop(now + 0.18);

    // Subtle crystalline shimmer overtone
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.type = 'triangle';
    osc2.frequency.setValueAtTime(640, now + 0.02);
    osc2.frequency.exponentialRampToValueAtTime(1320, now + 0.12);
    gain2.gain.setValueAtTime(0.0001, now + 0.02);
    gain2.gain.exponentialRampToValueAtTime(0.045, now + 0.045);
    gain2.gain.exponentialRampToValueAtTime(0.0001, now + 0.155);
    osc2.connect(gain2);
    gain2.connect(filter);
    osc2.start(now + 0.02);
    osc2.stop(now + 0.17);
  } catch {
    // Ignore autoplay restrictions gracefully
  }
}

function loadDailyStats() {
  const today = new Date().toISOString().slice(0, 10);
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.DAILY_STATS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.date === today) return parsed;
    }
  } catch {
    // ignore
  }
  return { date: today, completed: 0 };
}

function saveDailyStats(stats) {
  try {
    localStorage.setItem(STORAGE_KEYS.DAILY_STATS, JSON.stringify(stats));
  } catch {
    // ignore
  }
}

export function initPomodoroController({ onUnlockTriggered, getSoundEnabled }) {
  const coverView = document.getElementById('cover-view');
  const displayEl = document.getElementById('timer-display');
  const phaseEl = document.getElementById('timer-phase-label');
  const cycleLabelEl = document.getElementById('timer-cycle-label');
  const tipEl = document.getElementById('cover-status-line');
  const ringEl = document.getElementById('timer-ring-progress');
  const toggleBtn = document.getElementById('timer-toggle-btn');
  const toggleLabel = document.getElementById('timer-toggle-label');
  const toggleIcon = document.getElementById('timer-toggle-icon');
  const resetBtn = document.getElementById('timer-reset-btn');
  const skipBtn = document.getElementById('timer-skip-btn');
  const dailyEl = document.getElementById('daily-focus-count');
  const cycleDotsWrap = document.getElementById('cycle-dots');
  const modeTabs = Array.from(document.querySelectorAll('.mode-tab[data-mode]'));

  ringEl.style.strokeDasharray = `${RING_CIRCUMFERENCE}`;
  ringEl.style.strokeDashoffset = '0';

  const trigger = createStealthTrigger(() => {
    onUnlockTriggered();
  });

  let mode = 'focus';
  let cycle = 1;
  let totalSeconds = POMODORO_MODES[mode].seconds;
  let remainingMs = totalSeconds * 1000;
  let running = false;
  let endTimestamp = 0;
  let tickTimer = null;
  let stats = loadDailyStats();

  function formatMMSS(ms) {
    const secs = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function render() {
    coverView.dataset.mode = mode;
    coverView.classList.toggle('is-running', running);
    const cfg = POMODORO_MODES[mode];
    phaseEl.textContent = cfg.label;
    displayEl.textContent = formatMMSS(remainingMs);
    cycleLabelEl.textContent = `Ciclo ${cycle} di 4`;
    tipEl.textContent = cfg.tip;
    dailyEl.textContent = String(stats.completed);

    const progress = totalSeconds > 0 ? 1 - remainingMs / (totalSeconds * 1000) : 0;
    ringEl.style.strokeDashoffset = `${Math.max(0, Math.min(1, progress)) * RING_CIRCUMFERENCE}`;

    toggleLabel.textContent = running ? 'Pausa' : 'Avvia';
    toggleIcon.innerHTML = running
      ? '<rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect>'
      : '<polygon points="6 4 20 12 6 20 6 4"></polygon>';

    modeTabs.forEach((tab) => {
      const active = tab.dataset.mode === mode;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
    });

    const dots = cycleDotsWrap.querySelectorAll('.cycle-dot');
    dots.forEach((dot, idx) => {
      dot.classList.toggle('is-done', idx < cycle - 1);
      dot.classList.toggle('is-current', idx === cycle - 1);
    });
  }

  function stopLoop() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    running = false;
  }

  function completeSession() {
    stopLoop();
    if (getSoundEnabled()) playBellChime();

    if (mode === 'focus') {
      stats.completed += 1;
      saveDailyStats(stats);
      if (cycle >= 4) {
        cycle = 1;
        setMode('longBreak');
      } else {
        setMode('shortBreak');
      }
    } else {
      if (mode === 'shortBreak') cycle = Math.min(4, cycle + 1);
      setMode('focus');
    }
  }

  function startLoop() {
    if (running) return;
    running = true;
    endTimestamp = Date.now() + remainingMs;
    tickTimer = setInterval(() => {
      remainingMs = Math.max(0, endTimestamp - Date.now());
      render();
      if (remainingMs <= 0) {
        completeSession();
      }
    }, 200);
    render();
  }

  function setMode(nextMode) {
    if (!POMODORO_MODES[nextMode]) return;
    stopLoop();
    mode = nextMode;
    totalSeconds = POMODORO_MODES[mode].seconds;
    remainingMs = totalSeconds * 1000;
    render();
  }

  function resetCurrentTimer() {
    stopLoop();
    remainingMs = totalSeconds * 1000;
    render();
  }

  modeTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      trigger.reset();
      setMode(tab.dataset.mode);
    });
  });

  toggleBtn.addEventListener('click', () => {
    trigger.reset();
    if (running) {
      remainingMs = Math.max(0, endTimestamp - Date.now());
      stopLoop();
      render();
    } else {
      startLoop();
    }
  });

  resetBtn.addEventListener('click', () => {
    resetCurrentTimer();
    trigger.registerTap();
  });

  skipBtn.addEventListener('click', () => {
    trigger.reset();
    completeSession();
  });

  // Anti-false-positive reset on focus loss / tab switch
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      trigger.reset();
    }
  });
  window.addEventListener('blur', () => {
    trigger.reset();
  });

  render();

  return {
    resetTrigger: () => trigger.reset()
  };
}
