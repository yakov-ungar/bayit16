/* בית 16 service worker.
 * Privacy rule: only public design assets are cached. Pages, receipts, files and anything behind a
 * login always go to the network and are never stored on the device (shared kiosk computers). */
const VERSION = 'b16-static-v14';
const PRECACHE = [
  '/static/app.css?v=13', '/static/app.js?v=6', '/static/offline.html',
  '/static/fonts/heebo-hebrew-wght-normal.woff2', '/static/fonts/heebo-latin-wght-normal.woff2',
  '/static/icons/icon-192.png', '/static/icons/favicon.svg',
];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    // network only; offline fallback page if the network is down
    e.respondWith(fetch(req).catch(() => caches.match('/static/offline.html')));
    return;
  }
  if (url.pathname.startsWith('/static/')) {
    // stale-while-revalidate for public design assets
    e.respondWith(caches.open(VERSION).then(async (cache) => {
      const hit = await cache.match(req);
      const net = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => hit);
      return hit || net;
    }));
  }
  // everything else (receipts, files, exports): browser default, nothing cached here
});
