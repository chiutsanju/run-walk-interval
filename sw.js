// 離線快取：有網路時抓最新版並更新快取；沒網路（比賽現場）時用快取
const CACHE = 'runwalk-v7';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest',
  'audio/run.wav', 'audio/walk.wav', 'icon-180.png', 'icon-192.png', 'icon-512.png',
  ...Array.from({ length: 300 }, (_, i) => `rounds/${i + 1}.m4a`)];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.location.origin)) return;
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
