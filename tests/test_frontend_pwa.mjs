import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const listeners = new Map();
const cacheStores = new Map();

function normalizeKey(key) {
  if (typeof key === 'string') {
    return new URL(key, 'https://app.example/').href;
  }
  return key.url;
}

function cloneCached(value) {
  return value && typeof value.clone === 'function' ? value.clone() : value;
}

function makeCache(name) {
  if (!cacheStores.has(name)) cacheStores.set(name, new Map());
  const store = cacheStores.get(name);
  return {
    async put(key, response) {
      store.set(normalizeKey(key), response);
    },
    async addAll(urls) {
      for (const url of urls) store.set(normalizeKey(url), { status: 200, body: url });
    },
    async match(key) {
      return cloneCached(store.get(normalizeKey(key)));
    },
    async keys() {
      return Array.from(store.keys()).map((url) => ({ url }));
    },
    async delete(key) {
      return store.delete(normalizeKey(key));
    }
  };
}

const sandbox = {
  URL,
  Request,
  Response,
  console,
  caches: {
    async open(name) {
      return makeCache(name);
    },
    async keys() {
      return Array.from(cacheStores.keys());
    },
    async delete(name) {
      return cacheStores.delete(name);
    },
    async match(key) {
      for (const store of cacheStores.values()) {
        if (store.has(normalizeKey(key))) {
          return cloneCached(store.get(normalizeKey(key)));
        }
      }
      return undefined;
    }
  },
  fetch: async () => new Response('network', { status: 200 }),
  self: {
    location: { origin: 'https://app.example' },
    async skipWaiting() {
      sandbox.skipWaitingCalled = true;
    },
    addEventListener(type, handler) {
      listeners.set(type, handler);
    }
  }
};

const code = fs.readFileSync(new URL('../web/sw.js', import.meta.url), 'utf8');
vm.runInNewContext(code, sandbox);

function lifecycleEvent() {
  const promises = [];
  return {
    promises,
    waitUntil(p) {
      promises.push(Promise.resolve(p));
    }
  };
}

const install = lifecycleEvent();
listeners.get('install')(install);
await Promise.all(install.promises);
const cacheName = Array.from(cacheStores.keys()).find((name) => name.startsWith('riffle-web-'));
assert.ok(cacheName);
assert.ok(cacheStores.get(cacheName).size > 0);
assert.equal(sandbox.skipWaitingCalled, undefined);

// Activate removes only old riffle-web caches.
cacheStores.set('riffle-web-v1', new Map([['old', 1]]));
cacheStores.set('unrelated-app-cache', new Map([['keep', 1]]));
const activate = lifecycleEvent();
listeners.get('activate')(activate);
await Promise.all(activate.promises);
assert.equal(cacheStores.has('riffle-web-v1'), false);
assert.equal(cacheStores.has('unrelated-app-cache'), true);

// Message handler enables skipWaiting only when requested.
listeners.get('message')({ data: { type: 'SKIP_WAITING' } });
assert.equal(sandbox.skipWaitingCalled, true);

async function runFetch(request, fetchImpl) {
  const previousFetch = sandbox.fetch;
  sandbox.fetch = fetchImpl;
  let responsePromise;
  listeners.get('fetch')({
    request,
    respondWith(p) {
      responsePromise = p;
    }
  });
  const result = await responsePromise;
  sandbox.fetch = previousFetch;
  return result;
}

// Two different article navigations share one shell cache entry.
const store = cacheStores.get(cacheName);
const beforeKeys = new Set(store.keys());
for (const path of ['/articles/a', '/articles/b']) {
  const res = await runFetch(
    {
      method: 'GET',
      mode: 'navigate',
      url: `https://app.example${path}`
    },
    async () => new Response('<!doctype html><title>Riffle</title>', { status: 200 })
  );
  assert.equal(res.status, 200);
}
const shellKey = 'https://app.example/index.html';
assert.equal(store.has(shellKey), true);
const articleKeys = Array.from(store.keys()).filter((key) => key.includes('/articles/'));
assert.equal(articleKeys.length, 0);

// no-store and non-200 responses are not cached; static cache stays bounded.
const asset = 'https://app.example/images/not-installed.png';
await runFetch(
  { method: 'GET', mode: 'cors', url: asset },
  async () => new Response('x', { status: 200, headers: { 'Cache-Control': 'no-store' } })
);
assert.equal(store.has(asset), false);

await runFetch(
  { method: 'GET', mode: 'cors', url: asset },
  async () => new Response('x', { status: 302 })
);
assert.equal(store.has(asset), false);

const shellKeys = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/styles/tokens.css',
  '/styles/app.css',
  '/src/app.js',
  '/src/engine/api.js',
  '/src/engine/paginator.js',
  '/src/engine/reader-prefs.js',
  '/src/features/highlights.js',
  '/src/ui/gestures.js',
  '/src/ui/icons.js',
  '/fonts/newsreader-latin.woff2',
  '/fonts/newsreader-italic-latin.woff2',
  '/fonts/inter-tight-latin.woff2',
  '/fonts/ibm-plex-mono-400-latin.woff2',
  '/fonts/ibm-plex-mono-500-latin.woff2',
  '/icons/icon-192.png',
  '/icons/icon-512.png'
].map((path) => new URL(path, 'https://app.example').href);
for (let i = 0; i < 100; i += 1) {
  await runFetch(
    { method: 'GET', mode: 'cors', url: `https://app.example/asset-${i}.js` },
    async () => new Response('x', { status: 200 })
  );
}
await new Promise((resolve) => setTimeout(resolve, 0));
assert.ok(store.size <= 80, `cache grew to ${store.size}`);
for (const key of shellKeys) {
  assert.ok(store.has(key), `shell asset evicted under cache pressure: ${key}`);
}

// App code assets are network-first, updating the cache and falling back when offline.
const appAsset = 'https://app.example/src/app.js';
store.set(appAsset, new Response('stale', { status: 200 }));
const fresh = await runFetch(
  { method: 'GET', mode: 'cors', url: appAsset },
  async () => new Response('fresh', { status: 200 })
);
assert.equal(await fresh.text(), 'fresh');
const cachedFresh = await sandbox.caches.match(appAsset);
assert.equal(await cachedFresh.text(), 'fresh');
const offlineFallback = await runFetch(
  { method: 'GET', mode: 'cors', url: appAsset },
  async () => {
    throw new Error('offline');
  }
);
assert.equal(await offlineFallback.text(), 'fresh');

// Non-code static assets keep stale-while-revalidate behavior.
const fontAsset = 'https://app.example/fonts/newsreader-latin.woff2';
store.set(fontAsset, new Response('cached-font', { status: 200 }));
const fontRes = await runFetch(
  { method: 'GET', mode: 'cors', url: fontAsset },
  async () => new Response('new-font', { status: 200 })
);
assert.equal(await fontRes.text(), 'cached-font');
await new Promise((resolve) => setTimeout(resolve, 0));


// Offline navigation falls back to the cached shell.
store.set(
  'https://app.example/index.html',
  new Response('<!doctype html><title>Riffle</title>', { status: 200 })
);
const offlineNavigation = await runFetch(
  {
    method: 'GET',
    mode: 'navigate',
    url: 'https://app.example/saved/history'
  },
  async () => {
    throw new Error('offline');
  }
);
assert.equal(offlineNavigation.status, 200);
assert.match(await offlineNavigation.text(), /Riffle/);

// API and non-GET requests are left to the network.
let bypassResponded = false;
listeners.get('fetch')({
  request: {
    method: 'GET',
    mode: 'cors',
    url: 'https://app.example/api/deck'
  },
  respondWith() {
    bypassResponded = true;
  }
});
assert.equal(bypassResponded, false);
listeners.get('fetch')({
  request: {
    method: 'POST',
    mode: 'cors',
    url: 'https://app.example/src/app.js'
  },
  respondWith() {
    bypassResponded = true;
  }
});
assert.equal(bypassResponded, false);

console.log('frontend PWA tests passed');
