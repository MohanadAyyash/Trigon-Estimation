// Service worker: opens the app from the device's cache and fetches a new version once after each update (the server
// stamps VERSION with a hash of the app files, so a changed file means a new sw.js and a new cache).
// /api/ (quantities, prices, drawings, renders) is never cached: it always goes to the server. No push notifications.
const VERSION = '__VERSION__', CACHE = 'estimation-' + VERSION;
const SHELL = ['/index.html', '/style.css', '/i18n.js', '/viewer/core.js', '/viewer/aci.js', '/viewer/canvas.js', '/viewer/raster.js',
  '/lib/takeoff/manual.js', '/lib/takeoff/formula.js', '/lib/draft.js', '/lib/units.js', '/lib/takeoff/match.js',
  '/viewer/tools.js', '/viewer/decode-worker.js', '/app.js',
  '/fonts/fonts.css', '/fonts/archivo-latin-400-normal.woff2', '/fonts/archivo-latin-600-normal.woff2', '/fonts/archivo-latin-700-normal.woff2',
  '/fonts/ibm-plex-sans-arabic-arabic-400-normal.woff2', '/fonts/ibm-plex-sans-arabic-arabic-500-normal.woff2',
  '/fonts/ibm-plex-sans-arabic-arabic-600-normal.woff2', '/fonts/ibm-plex-sans-arabic-arabic-700-normal.woff2',
  '/fonts/ibm-plex-mono-latin-400-normal.woff2', '/fonts/ibm-plex-mono-latin-500-normal.woff2',
  '/fonts/trigon-symbols-400.woff2', '/fonts/trigon-symbols-600.woff2',
  '/brand/logo.svg', '/brand/mark.svg', '/manifest.webmanifest', '/icon-192.png'];

self.addEventListener('install', e => {
  // cache: 'reload' skips the browser's HTTP cache, so the new version's files come from the server. If one cannot be
  // fetched the cache stays empty and the app simply loads from the server (never a mix of old and new files).
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).catch(() => {}));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('estimation-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('message', e => { if (e.data === 'update') self.skipWaiting(); });   // the user pressed "reload" on the update bar

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/')) return;                                                       // data: always live, never cached
  if (req.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html')) {        // the app page (routes are in the hash)
    e.respondWith(caches.match('/index.html').then(r => r || fetch(req))); return;
  }
  e.respondWith(caches.match(req).then(r => r || fetch(req)));                                        // the app shell; anything else (pdf.js) from the server
});
