/**
 * Service Worker — Gmail 視覺化管理 PWA (M2 v3: Visual Dashboard & Calibrated Sync)
 * Network-first for same-origin app shell (fresh updates online, offline fallback).
 * Network-only for Google APIs / OAuth so credentials and email data never enter SW cache.
 */

const CACHE_NAME = 'gmail-visual-pwa-m2-v4';
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css?v=20261228d',
  './css/visual-dashboard.css?v=20261228d',
  './js/config.js?v=20261228d',
  './js/theme.js?v=20261228d',
  './js/db.js?v=20261228d',
  './js/auth.js?v=20261228d',
  './js/gmail-parser.js?v=20261228d',
  './js/rate-limiter.js?v=20261228d',
  './js/analyzer.js?v=20261228d',
  './js/sync.js?v=20261228d',
  './js/mock-data.js?v=20261228d',
  './js/app.js?v=20261228d',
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
          .filter((key) => key !== CACHE_NAME)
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

  // Never cache Google API / OAuth traffic in Service Worker
  if (
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('accounts.google.com') ||
    url.hostname.includes('gstatic.com')
  ) {
    return;
  }

  if (url.origin !== self.location.origin) {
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
      .catch(() => caches.match(request))
  );
});
