// Tandoor Tales service worker — app-shell + menu caching for offline viewing.
// API calls (/api/*) are NEVER cached: orders, prices and loyalty always go
// to the live server so the owner app and customer menu stay in sync.
'use strict';
const CACHE = 'tandoor-tales-v1';
const SHELL = [
  './',
  './index.html',
  './manifest.json',
  './config.js',
  './menu.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  // Never cache API traffic — live orders/prices must hit the server.
  if (url.pathname.includes('/api/')) return;
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then(cached => {
      const network = fetch(event.request).then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(cache => cache.put(event.request, copy));
        }
        return res;
      }).catch(() => cached);
      // Navigation: serve the cached shell while the network loads.
      if (event.request.mode === 'navigate') return network.catch(() => cached);
      return cached || network;
    })
  );
});
