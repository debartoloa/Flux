const SW_VERSION = '0.13.3';
const CACHE_NAME = `flux-v${SW_VERSION}`;

// Only static core assets are listed here so cache.addAll() never fails atomically.
const PRECACHE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/style.css',
  './js/config.js',
  './js/state.js',
  './js/pomodoro.js',
  './js/crypto.js',
  './js/api.js',
  './js/realtime.js',
  './js/pwa.js',
  './js/avatar-editor.js',
  './js/qr-encoder.js',
  './js/qr-scanner.js',
  './js/ui-chat.js',
  './js/app.js',
  './assets/icons/icon.svg',
  './assets/icons/icon-180.png',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_ASSETS))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'GET_VERSION') {
    const port = event.ports && event.ports[0];
    if (port) {
      port.postMessage({ version: SW_VERSION });
    } else if (event.source) {
      event.source.postMessage({ type: 'VERSION', version: SW_VERSION });
    }
  }
});

// ==================== STEALTH WEB PUSH (CLOSED APP / LOCKSCREEN) ====================
// Always displays a neutral Pomodoro timer notification (required by iOS Safari & Chrome)
// with tag-based grouping and ZERO chat metadata.
self.addEventListener('push', (event) => {
  event.waitUntil(
    self.registration.showNotification('Flux', {
      body: 'Sessione di concentrazione pronta. Tocca per aprire il timer.',
      icon: './assets/icons/icon-192.png',
      badge: './assets/icons/icon-192.png',
      tag: 'flux-session-reminder',
      renotify: true,
      silent: false,
      data: { url: './' }
    })
  );
});

// Opening a stealth notification ALWAYS returns to the Pomodoro cover screen, never directly to a chat.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          client.postMessage({ type: 'FORCE_STEALTH_COVER' });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow('./');
      }
      return undefined;
    })
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;

  const isAppShell = req.mode === 'navigate'
    || url.pathname.endsWith('.html')
    || url.pathname.endsWith('.js')
    || url.pathname.endsWith('.css')
    || url.pathname === '/';

  event.respondWith(
    fetch(isAppShell ? new Request(req, { cache: 'no-cache' }) : req)
      .then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (req.mode === 'navigate') {
          const fallback = await caches.match('./index.html', { ignoreSearch: true });
          if (fallback) return fallback;
        }
        return new Response('Offline', { status: 503, statusText: 'Service Unavailable' });
      })
  );
});
