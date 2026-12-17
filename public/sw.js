// Service worker for both installable apps: the full station system (scope /)
// and the field app (scope /qorannoo/, registered as /sw.js?app=field).
// Network first, so a new deployment shows at once when online; the last good
// copy of the pages, scripts and styles is used when there is no connection.
// API calls (/api/…) are never cached: data always comes from the server.
const APP = new URL(self.location).searchParams.get('app') === 'field' ? 'field' : 'main';
const CACHE = `transport-${APP}-v1`;
const START = APP === 'field' ? '/qorannoo/' : '/';
const SHELL = [START, '/css/app.css', '/js/app.js', '/js/core.js', '/js/i18n.js', '/js/charts.js', '/js/pwa.js',
  '/js/pages-ops.js', '/js/pages-insight.js', '/js/pages-admin.js', '/js/pages-survey.js', '/js/pages-fleet.js',
  APP === 'field' ? '/qorannoo/manifest.webmanifest' : '/manifest.webmanifest',
  `/icons/${APP}-192.png`, `/icons/${APP}.svg`];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith(`transport-${APP}-`) && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') cache.put(req.mode === 'navigate' ? START : req, res.clone());
      return res;
    } catch (err) {
      const hit = await cache.match(req.mode === 'navigate' ? START : req, { ignoreSearch: true });
      if (hit) return hit;
      throw err;
    }
  })());
});
