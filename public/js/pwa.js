import { APP_VERSION } from './config.js';

let deferredPrompt = null;
let userRequestedReload = false;

function isStandaloneMode() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

function isIosDevice() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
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

export function initPwa({ showToast }) {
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

  // Service Worker Registration & Multi-Trigger Update Check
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
        // Never suppress silently on timeout (null)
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
    // Never reveal sender, message text, or chat nature
    new Notification('Flux', {
      body: 'Promemoria sessione disponibile.',
      icon: './assets/icons/icon-192.png',
      tag: 'flux-ping',
      renotify: true
    });
  } catch {
    // ignore
  }
}
