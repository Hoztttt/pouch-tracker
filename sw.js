// Keeps a copy of the app so it opens with no signal. Online, the newest version always wins.
const CACHE = 'pouch-tracker-v1';
const FILES = [
  './',
  './styles.css',
  './manifest.webmanifest',
  './js/app.js',
  './js/lock.js',
  './js/stats.js',
  './js/store.js',
  './js/sync.js',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Other sites on the same github.io address share this storage, so only touch our own caches.
    for (const key of await caches.keys()) {
      if (key.startsWith('pouch-tracker-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const fresh = await fetch(request);
      if (fresh.ok) event.waitUntil(cache.put(request, fresh.clone()));
      return fresh;
    } catch {
      return (await cache.match(request, { ignoreSearch: true }))
        ?? (request.mode === 'navigate' ? await cache.match('./') : null)
        ?? Response.error();
    }
  })());
});
