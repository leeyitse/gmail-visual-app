/**
 * Service Worker — Gmail 視覺化管理 PWA (M3 v5: 3-Place Filters, Original Links & Safe Modify)
 */

const CACHE_PREFIX = 'gmail-visual-pwa-';
const CACHE_NAME = 'gmail-visual-pwa-m3-v10';
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css?v=20261228i',
  './css/visual-dashboard.css?v=20261228i',
  './js/config.js?v=20261228i',
  './js/theme.js?v=20261228i',
  './js/db.js?v=20261228i',
  './js/auth.js?v=20261228i',
  './js/gmail-parser.js?v=20261228i',
  './js/gmail-links.js?v=20261228i',
  './js/saved-filters.js?v=20261228i',
  './js/rate-limiter.js?v=20261228i',
  './js/analyzer.js?v=20261228i',
  './js/m3-actions.js?v=20261228i',
  './js/sync.js?v=20261228i',
  './js/mock-data.js?v=20261228i',
  './js/app.js?v=20261228i',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-192.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  if (
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('accounts.google.com') ||
    url.hostname.includes('gstatic.com')
  ) {
    return;
  }

  const scopePath = new URL(self.registration.scope).pathname;
  if (url.origin !== self.location.origin || !url.pathname.startsWith(scopePath)) {
    return;
  }

  event.respondWith(
    fetch(request, { cache: 'no-cache' })
      .then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
        }
        return response;
      })
      .catch(() =>
        caches.match(request).then((cached) => {
          if (cached) return cached;
          if (request.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return undefined;
        })
      )
  );
});
