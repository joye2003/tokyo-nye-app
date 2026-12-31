const CACHE_NAME = 'tokyo-nye-pwa-v6.8';
const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png',
  './vault/manifest.enc',
  './vault/doc_1.enc',
  './vault/doc_2.enc',
  './vault/doc_3.enc',
  './vault/doc_4.enc',
  './vault/doc_5.enc',
  './vault/doc_6.enc',
  './vault/doc_7.enc'
];
const OPTIONAL_CDN_ASSETS = [
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
  'https://unpkg.com/pdfjs-dist@3.11.174/build/pdf.min.js',
  'https://unpkg.com/pdfjs-dist@3.11.174/build/pdf.worker.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(CORE_ASSETS);
      await Promise.allSettled(OPTIONAL_CDN_ASSETS.map((u) => cache.add(u).catch(() => {})));
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

function isSafeToCache(url, res) {
  if (!res || res.status !== 200) return false;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  // Prevent captive portals returning text/html from poisoning CSS/JS/binary assets
  if (/\.(css|js|png|svg|json|enc)$/i.test(url.pathname) && ct.includes('text/html')) {
    return false;
  }
  return true;
}

function fetchWithTimeout(req, ms = 3500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(req).then(
      (res) => { clearTimeout(timer); resolve(res); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Never cache Apps Script API, Google Drive/Docs, or tokenized/API requests
  if (
    url.hostname.includes('script.google.com') ||
    url.hostname.includes('script.googleusercontent.com') ||
    url.hostname.includes('drive.google.com') ||
    url.hostname.includes('docs.google.com') ||
    url.hostname.includes('googleusercontent.com') ||
    url.pathname.startsWith('/api/') ||
    url.pathname === '/api' ||
    url.searchParams.has('token') ||
    event.request.headers.has('authorization')
  ) {
    return;
  }
  if (event.request.method !== 'GET') return;

  const isSameOrigin = url.origin === self.location.origin;
  const isUnpkg = url.hostname.includes('unpkg.com');
  if (!isSameOrigin && !isUnpkg) return;

  const isDocument = event.request.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('/index.html');

  // Cache-first for static assets (styles.css, vault files, icons, versioned unpkg libs)
  if (!isDocument) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((res) => {
          if (isSafeToCache(url, res)) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return res;
        });
      })
    );
    return;
  }

  // Network-first with timeout fallback to cache for HTML so updates arrive online without hanging on weak 5G
  event.respondWith(
    fetchWithTimeout(event.request, 3500)
      .then((res) => {
        if (isSafeToCache(url, res)) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(event.request).then((c) => c || caches.match('./index.html')))
  );
});
