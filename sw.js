// Dogear: offline app shell. Photos and recordings live in their own cache ('tp-media'), kept by the page itself.
// Every joe-ray-sites app shares one origin, so only old 'tp-v*' caches are ever deleted. Bump CACHE on every change.
const CACHE = 'tp-v11';
const SHELL = ['./', 'index.html', 'manifest.json', 'assets/icon-192.png', 'assets/icon-512.png', 'assets/apple-touch-icon.png', 'assets/mark.webp', 'assets/scene/scene.js', 'assets/logo.svg', 'assets/scene/dewey-open.webp', 'assets/scene/dewey-shut.webp', 'assets/scene/dewey-book.webp', 'assets/scene/dewey-shape.png', 'assets/scene/three.module.min.js'];
self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(new Request(u, { cache: 'reload' })).catch(err => console.warn('[sw] skip', u, err))))));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => /^tp-v\d+$/.test(k) && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;       // GitHub, fonts: never intercepted
  e.respondWith(caches.open(CACHE).then(c => c.match(e.request).then(hit => hit || fetch(e.request).then(r => {
    if (r.ok && r.type === 'basic') c.put(e.request, r.clone());
    return r;
  }).catch(() => e.request.mode === 'navigate' ? c.match('index.html') : Response.error()))));
});
