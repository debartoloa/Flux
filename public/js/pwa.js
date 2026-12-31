import { APP_VERSION } from './config.js';

let deferredPrompt = null;
let userRequestedReload = false;

export function isStandaloneMode() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

export function isIosDevice() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function getPushSupportInfo() {
  const ios = isIosDevice();
  const standalone = isStandaloneMode();
  if (!window.isSecureContext) {
    return { supported: false, reason: 'Richiede HTTPS (o http://localhost).' };
  }
  if (ios && !standalone) {
    return {
      supported: false,
      iosNeedsInstall: true,
      reason: 'Su iPhone/iPad le notifiche a schermo bloccato richiedono prima "Aggiungi alla schermata Home" da Safari.'
    };
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return { supported: false, reason: 'Web Push non supportato da questo browser.' };
  }
  return { supported: true, ios, standalone };
}

async function ensureServiceWorkerReady(timeoutMs = 7000) {
  if (!('serviceWorker' in navigator)) {
    throw new Error('Service Worker non supportato da questo browser.');
  }
  let reg = await navigator.serviceWorker.getRegistration('./');
  if (!reg) {
    reg = await navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' });
  }
  const readyPromise = navigator.serviceWorker.ready;
  const timeoutPromise = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Service Worker non pronto (timeout). Ricarica la pagina e riprova.')), timeoutMs)
  );
  return Promise.race([readyPromise, timeoutPromise]);
}

export async function getCurrentPushSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  try {
    const reg = await ensureServiceWorkerReady(4000);
    return await reg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

export function diagnosePermissionState() {
  if (!('Notification' in window)) {
    return {
      ok: false,
      code: 'UNSUPPORTED',
      message: 'Questo browser non supporta le notifiche Web.'
    };
  }
  if (Notification.permission === 'denied') {
    return {
      ok: false,
      code: 'DENIED',
      message: 'Permesso notifiche bloccato dal browser (oppure sei in Incognito). Clicca il lucchetto/impostazioni accanto all\'indirizzo → Notifiche → Consenti, poi ricarica e riprova.'
    };
  }
  return { ok: true, code: Notification.permission.toUpperCase(), message: '' };
}

export async function subscribeDevicePush(apiRequest) {
  const support = getPushSupportInfo();
  if (!support.supported) {
    throw new Error(support.reason);
  }

  const permCheck = diagnosePermissionState();
  if (!permCheck.ok) {
    throw new Error(permCheck.message);
  }

  if (Notification.permission === 'default') {
    const perm = await Notification.requestPermission();
    if (perm === 'denied') {
      throw new Error('Hai negato le notifiche (o sei in Incognito). Consenti le notifiche dalle impostazioni del sito (icona accanto all\'URL) e riprova.');
    }
    if (perm !== 'granted') {
      throw new Error('Richiesta di permesso chiusa o nascosta dal browser. Controlla l\'icona della campanella nella barra indirizzi per consentire le notifiche, poi riprova.');
    }
  }

  const keyRes = await apiRequest('/api/push/vapid-public-key');
  if (!keyRes?.configured || !keyRes?.publicKey) {
    throw new Error('Server Web Push non configurato (chiave VAPID mancante sul server).');
  }

  const reg = await ensureServiceWorkerReady(7000);
  const appServerKey = urlBase64ToUint8Array(keyRes.publicKey);
  let sub = await reg.pushManager.getSubscription();

  if (!sub) {
    try {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey
      });
    } catch (subErr) {
      // Auto-recover if a stale subscription with a different VAPID key exists
      if (subErr?.name === 'InvalidStateError') {
        const stale = await reg.pushManager.getSubscription();
        if (stale) await stale.unsubscribe().catch(() => {});
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKey
        });
      } else if (subErr?.name === 'AbortError' || /push service/i.test(subErr?.message || '')) {
        throw new Error('Servizio Push del browser non raggiungibile. Su Brave attiva "Usa i servizi Google per la messaggistica push" in Impostazioni → Privacy; altrimenti verifica firewall/VPN o modalità Incognito.');
      } else if (subErr?.name === 'NotAllowedError') {
        throw new Error('Il browser ha bloccato la registrazione Push. Verifica che le notifiche siano consentite per questo sito e riprova.');
      } else {
        throw new Error(`Errore registrazione Push (${subErr?.name || 'Error'}): ${subErr?.message || 'impossibile completare.'}`);
      }
    }
  }

  const json = sub.toJSON();
  if (!json?.endpoint || !json?.keys?.p256dh || !json?.keys?.auth) {
    throw new Error('Subscription Push incompleta restituita dal browser.');
  }

  const res = await apiRequest('/api/push/subscribe', {
    method: 'POST',
    body: {
      endpoint: json.endpoint,
      keys: json.keys,
      userAgent: navigator.userAgent.slice(0, 180)
    }
  });
  return { subscription: sub, deviceCount: res?.deviceCount ?? 1 };
}

export async function syncExistingPushSubscription(apiRequest) {
  const sub = await getCurrentPushSubscription();
  if (!sub) return null;
  const json = sub.toJSON();
  if (!json?.endpoint || !json?.keys?.p256dh || !json?.keys?.auth) return null;
  try {
    return await apiRequest('/api/push/subscribe', {
      method: 'POST',
      body: {
        endpoint: json.endpoint,
        keys: json.keys,
        userAgent: navigator.userAgent.slice(0, 180)
      }
    });
  } catch {
    return null;
  }
}

export async function unsubscribeDevicePush(apiRequest, revokeAll = false) {
  const sub = await getCurrentPushSubscription();
  const endpoint = sub ? sub.endpoint : null;
  if (endpoint || revokeAll) {
    try {
      await apiRequest('/api/push/unsubscribe', {
        method: 'POST',
        body: revokeAll ? { all: true } : { endpoint }
      });
    } catch {
      // Proceed with local browser unsubscribe even if offline
    }
  }
  if (sub) {
    try {
      await sub.unsubscribe();
    } catch {
      // ignore
    }
  }
}

function parseSemver(ver) {
  if (typeof ver !== 'string') return null;
  const m = ver.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/**
 * Compares two SemVer strings (e.g. "0.11.1" vs "0.11.0").
 * Returns 1 if a > b, -1 if a < b, 0 if equal, or null if either is unparseable.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function queryWorkerVersion(worker, timeoutMs = 3500) {
  return new Promise((resolve) => {
    if (!worker) {
      resolve(null);
      return;
    }
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), timeoutMs);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data?.version || null);
    };
    try {
      worker.postMessage({ type: 'GET_VERSION' }, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

export function initPwa({ showToast, onForceStealthCover = () => {} }) {
  const installBtns = [
    document.getElementById('cover-install-btn'),
    document.getElementById('settings-install-btn')
  ].filter(Boolean);

  const versionBadges = [
    document.getElementById('version-badge'),
    document.getElementById('chat-sidebar-version'),
    document.getElementById('chat-header-version')
  ].filter(Boolean);
  const versionLabel = document.getElementById('version-label');
  const updateToast = document.getElementById('update-toast');
  const updateNowBtn = document.getElementById('update-now-btn');
  const updateLaterBtn = document.getElementById('update-later-btn');

  // Clean up one-shot cache-buster query param (`?u=...`) added by update reload
  try {
    const cleanUrl = new URL(window.location.href);
    if (cleanUrl.searchParams.has('u')) {
      cleanUrl.searchParams.delete('u');
      const nextUrl = `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`;
      window.history.replaceState(null, '', nextUrl);
    }
  } catch {
    // ignore
  }

  if (versionLabel) versionLabel.textContent = `v${APP_VERSION}`;

  function updateInstallButtonsVisibility() {
    const installed = isStandaloneMode();
    installBtns.forEach((btn) => {
      btn.hidden = installed;
    });
  }

  async function handleInstallClick() {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      try {
        const choice = await deferredPrompt.userChoice;
        if (choice.outcome === 'accepted') {
          showToast('Installazione avviata');
        }
      } catch {
        // ignore
      }
      deferredPrompt = null;
      return;
    }
    if (isIosDevice()) {
      showToast('Apri in Safari, tocca Condividi → Aggiungi alla schermata Home.');
    } else {
      showToast('Usa il menu del browser (⋮ → Installa app / Aggiungi a Home).');
    }
  }

  installBtns.forEach((btn) => btn.addEventListener('click', handleInstallClick));
  updateInstallButtonsVisibility();

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    updateInstallButtonsVisibility();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    updateInstallButtonsVisibility();
    showToast('Flux installata!');
  });

  let waitingWorker = null;
  let activeReg = null;
  const updateTitleEl = updateToast ? updateToast.querySelector('.update-toast-text strong') : null;

  function showUpdateBanner(worker, targetVersion = null) {
    waitingWorker = worker;
    if (updateTitleEl) {
      updateTitleEl.textContent = targetVersion
        ? `Nuova versione v${targetVersion} disponibile!`
        : 'Nuova versione disponibile!';
    }
    if (updateToast) updateToast.hidden = false;
  }

  function hideUpdateBanner() {
    waitingWorker = null;
    if (updateToast) updateToast.hidden = true;
  }

  function hardReloadFresh() {
    try {
      const next = new URL(window.location.href);
      next.searchParams.set('u', String(Date.now()));
      window.location.replace(next.toString());
    } catch {
      window.location.reload();
    }
  }

  async function fetchServerVersion() {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`./api/health?t=${Date.now()}`, { cache: 'no-store' });
        if (!res.ok) return null;
        const data = await res.json().catch(() => null);
        return typeof data?.version === 'string' ? data.version : null;
      } catch {
        // Retry once to recover cleanly from Edge pooled HTTP/2 connection resets (ERR_HTTP2_PROTOCOL_ERROR)
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 350));
        }
      }
    }
    return null;
  }

  function watchInstallingWorker(reg) {
    const worker = reg?.installing;
    if (!worker || worker._fluxWatched) return;
    worker._fluxWatched = true;
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed' && navigator.serviceWorker.controller) {
        inspectRegistration(reg, false);
      }
    });
  }

  async function inspectRegistration(reg, isManual = false) {
    if (reg) {
      activeReg = reg;
      watchInstallingWorker(reg);
    }

    // 1. Authoritative live server check FIRST (/api/health, no-store).
    //    Runs before any SW early-return so Edge/Safari never miss a deploy even when
    //    the previous SW controller is older than APP_VERSION or still installing.
    const serverVer = await fetchServerVersion();
    const serverCmp = compareSemver(serverVer, APP_VERSION);
    if (serverCmp !== null && serverCmp > 0) {
      if (reg) reg.update().catch(() => {});
      showUpdateBanner(reg?.waiting || null, serverVer);
      return;
    }

    if (reg) {
      // 2. Check waiting Service Worker (downloaded & installed, waiting to take over)
      if (reg.waiting) {
        let swVersion = await queryWorkerVersion(reg.waiting);
        if (!swVersion) {
          await new Promise((r) => setTimeout(r, 400));
          swVersion = await queryWorkerVersion(reg.waiting);
        }
        const cmp = compareSemver(swVersion, APP_VERSION);
        if (cmp !== null && cmp <= 0) {
          // Page already has same or newer version via Network-First: promote SW silently
          hideUpdateBanner();
          reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          if (isManual) showToast(`Flux v${APP_VERSION} è già aggiornata.`);
          return;
        }
        showUpdateBanner(reg.waiting, cmp > 0 ? swVersion : null);
        return;
      }

      // 3. Check active controller (handles another tab having already activated a newer SW)
      if (navigator.serviceWorker.controller) {
        const activeVer = await queryWorkerVersion(navigator.serviceWorker.controller);
        const cmp = compareSemver(activeVer, APP_VERSION);
        if (cmp !== null && cmp > 0) {
          showUpdateBanner(null, activeVer);
          return;
        }
        if (cmp !== null && cmp < 0) {
          // Old SW controller behind Network-First page: silently trigger background SW catch-up
          reg.update().catch(() => {});
        }
      }
    }

    hideUpdateBanner();
    if (isManual) {
      showToast(`Flux v${APP_VERSION} è già aggiornata.`);
    }
  }

  if (updateNowBtn) {
    updateNowBtn.addEventListener('click', async () => {
      userRequestedReload = true;
      updateNowBtn.disabled = true;
      updateNowBtn.textContent = 'Aggiornamento...';
      try {
        // Clear stale app caches first so Edge never serves cached assets on reload
        if ('caches' in window) {
          const keys = await caches.keys().catch(() => []);
          await Promise.all(keys.map((k) => caches.delete(k).catch(() => {})));
        }
        const candidate = (activeReg?.waiting && activeReg.waiting.state === 'installed')
          ? activeReg.waiting
          : (waitingWorker && waitingWorker.state === 'installed' ? waitingWorker : null);

        if (candidate) {
          candidate.postMessage({ type: 'SKIP_WAITING' });
          setTimeout(() => {
            if (userRequestedReload) hardReloadFresh();
          }, 1800);
          return;
        }
        if (activeReg) {
          await activeReg.update().catch(() => {});
          if (activeReg.waiting && activeReg.waiting.state === 'installed') {
            activeReg.waiting.postMessage({ type: 'SKIP_WAITING' });
            setTimeout(() => {
              if (userRequestedReload) hardReloadFresh();
            }, 1800);
            return;
          }
        }
      } catch {
        // Proceed to fresh cache-busted reload
      }
      hardReloadFresh();
    });
  }

  if (updateLaterBtn) {
    updateLaterBtn.addEventListener('click', () => {
      updateToast.hidden = true;
    });
  }

  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (userRequestedReload) {
        hardReloadFresh();
      }
    });

    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'FORCE_STEALTH_COVER') {
        onForceStealthCover();
      }
    });

    navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' })
      .then((reg) => {
        activeReg = reg;
        watchInstallingWorker(reg);
        inspectRegistration(reg, false);

        reg.addEventListener('updatefound', () => {
          watchInstallingWorker(reg);
        });

        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            reg.update().catch(() => {}).finally(() => inspectRegistration(reg, false));
          }
        });

        setInterval(() => {
          if (document.visibilityState === 'visible') {
            reg.update().catch(() => {}).finally(() => inspectRegistration(reg, false));
          }
        }, 60000);

        versionBadges.forEach((badge) => {
          badge.addEventListener('click', () => {
            reg.update()
              .catch(() => {})
              .finally(() => inspectRegistration(reg, true));
          });
        });
      })
      .catch((err) => {
        console.warn('SW registration failed:', err);
        inspectRegistration(null, false);
      });
  } else {
    versionBadges.forEach((badge) => {
      badge.addEventListener('click', () => inspectRegistration(null, true));
    });
  }
}

export function sendDiscreetNotification() {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    // Neutral Pomodoro timer copy; never exposes sender, message text, or chat context
    new Notification('Flux', {
      body: 'Sessione di concentrazione pronta. Tocca per aprire il timer.',
      icon: './assets/icons/icon-192.png',
      tag: 'flux-session-reminder',
      renotify: true
    });
  } catch {
    // ignore
  }
}
