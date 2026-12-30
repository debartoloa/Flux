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

export async function getCurrentPushSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  try {
    const reg = await navigator.serviceWorker.ready;
    return await reg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

export async function subscribeDevicePush(apiRequest) {
  const support = getPushSupportInfo();
  if (!support.supported) {
    throw new Error(support.reason);
  }

  if (Notification.permission === 'denied') {
    throw new Error('Permesso notifiche bloccato nelle impostazioni del browser/dispositivo.');
  }
  if (Notification.permission === 'default') {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      throw new Error('Permesso notifiche non concesso.');
    }
  }

  const keyRes = await apiRequest('/api/push/vapid-public-key');
  if (!keyRes?.configured || !keyRes?.publicKey) {
    throw new Error('Server Web Push non configurato (VAPID mancante).');
  }

  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(keyRes.publicKey)
    });
  }

  const json = sub.toJSON();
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

  const versionBadge = document.getElementById('version-badge');
  const versionLabel = document.getElementById('version-label');
  const updateToast = document.getElementById('update-toast');
  const updateNowBtn = document.getElementById('update-now-btn');
  const updateLaterBtn = document.getElementById('update-later-btn');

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

  function showUpdateBanner(worker) {
    waitingWorker = worker;
    updateToast.hidden = false;
  }

  async function inspectRegistration(reg, isManual = false) {
    if (!reg) return;
    if (reg.waiting) {
      const swVersion = await queryWorkerVersion(reg.waiting);
      if (swVersion === APP_VERSION) {
        reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        if (isManual) showToast(`App già aggiornata (v${APP_VERSION})`);
      } else {
        showUpdateBanner(reg.waiting);
      }
      return;
    }

    if (navigator.serviceWorker.controller) {
      const activeVer = await queryWorkerVersion(navigator.serviceWorker.controller);
      if (activeVer && activeVer !== APP_VERSION) {
        showUpdateBanner(null);
        return;
      }
    }

    if (isManual) {
      showToast(`Flux v${APP_VERSION} è già aggiornata.`);
    }
  }

  if (updateNowBtn) {
    updateNowBtn.addEventListener('click', () => {
      userRequestedReload = true;
      updateNowBtn.disabled = true;
      updateNowBtn.textContent = 'Aggiornamento...';
      if (waitingWorker) {
        waitingWorker.postMessage({ type: 'SKIP_WAITING' });
      } else {
        window.location.reload();
      }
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
        window.location.reload();
      }
    });

    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'FORCE_STEALTH_COVER') {
        onForceStealthCover();
      }
    });

    navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' })
      .then((reg) => {
        inspectRegistration(reg, false);

        reg.addEventListener('updatefound', () => {
          const newWorker = reg.installing;
          if (!newWorker) return;
          newWorker.addEventListener('statechange', () => {
            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
              inspectRegistration(reg, false);
            }
          });
        });

        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            reg.update().then(() => inspectRegistration(reg, false)).catch(() => {});
          }
        });

        setInterval(() => {
          if (document.visibilityState === 'visible') {
            reg.update().then(() => inspectRegistration(reg, false)).catch(() => {});
          }
        }, 60000);

        if (versionBadge) {
          versionBadge.addEventListener('click', () => {
            reg.update()
              .then(() => inspectRegistration(reg, true))
              .catch(() => showToast('Impossibile verificare aggiornamenti offline.'));
          });
        }
      })
      .catch((err) => {
        console.warn('SW registration failed:', err);
      });
  } else if (versionBadge) {
    versionBadge.addEventListener('click', () => {
      showToast(`Flux v${APP_VERSION}`);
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
