const CACHE_NAME = 'riffle-web-v10';
const MAX_CACHE_ENTRIES = 80;
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './styles/tokens.css',
  './styles/app.css',
  './src/app.js',
  './src/engine/api.js',
  './src/engine/paginator.js',
  './src/ui/gestures.js',
  './src/ui/icons.js',
  './fonts/newsreader-latin.woff2',
  './fonts/newsreader-italic-latin.woff2',
  './fonts/inter-tight-latin.woff2',
  './fonts/ibm-plex-mono-400-latin.woff2',
  './fonts/ibm-plex-mono-500-latin.woff2',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

function isCacheableResponse(res) {
  if (!res || res.status !== 200) return false;
  const cacheControl = (res.headers.get('cache-control') || '').toLowerCase();
  return !cacheControl.includes('no-store');
}

async function putBounded(cacheKey, response) {
  const cache = await caches.open(CACHE_NAME);
  await cache.put(cacheKey, response);
  const keys = await cache.keys();
  if (keys.length > MAX_CACHE_ENTRIES) {
    await Promise.all(
      keys.slice(0, keys.length - MAX_CACHE_ENTRIES).map((key) => cache.delete(key))
    );
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith('riffle-web-') && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  // Network-first for navigations; cache only the SPA shell under one bounded key.
  if (event.request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(event.request);
          if (isCacheableResponse(res)) {
            await putBounded('./index.html', res.clone());
          }
          return res;
        } catch {
          return (await caches.match('./index.html')) || Response.error();
        }
      })()
    );
    return;
  }

  // App shell code/styles are network-first so a new deploy never mixes a
  // fresh index with stale modules; offline falls back to the cached copy.
  if (
    url.pathname === '/' ||
    url.pathname === '/index.html' ||
    url.pathname === '/manifest.webmanifest' ||
    url.pathname.startsWith('/src/') ||
    url.pathname.startsWith('/styles/')
  ) {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(event.request);
          if (isCacheableResponse(res)) {
            await putBounded(event.request, res.clone());
          }
          return res;
        } catch {
          return (await caches.match(event.request)) || Response.error();
        }
      })()
    );
    return;
  }

  // Stale-While-Revalidate for remaining same-origin static assets (fonts, icons).
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const networkFetch = fetch(event.request)
        .then((res) => {
          if (isCacheableResponse(res)) {
            putBounded(event.request, res.clone()).catch(() => {});
          }
          return res;
        })
        .catch(() => cached || Response.error());
      return cached || networkFetch;
    })
  );
});
