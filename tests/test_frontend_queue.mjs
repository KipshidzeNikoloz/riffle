import assert from 'node:assert/strict';

const storage = new Map();
globalThis.localStorage = {
  get length() {
    return storage.size;
  },
  key(index) {
    return Array.from(storage.keys())[index] ?? null;
  },
  getItem(key) {
    return storage.has(key) ? storage.get(key) : null;
  },
  setItem(key, value) {
    storage.set(key, String(value));
  },
  removeItem(key) {
    storage.delete(key);
  }
};

const api = await import('../web/src/engine/api.js');

const EVENTS_KEY = 'riffle_offline_events_v1';
const TASTE_QUEUE_KEY = 'riffle_offline_taste_v1';
const TASTE_CACHE_KEY = 'riffle_cache_taste_v1';

function resetStorage() {
  storage.clear();
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    }
  };
}

function readEvents() {
  return JSON.parse(localStorage.getItem(EVENTS_KEY) || '[]');
}

// Queue changes during an in-flight batch must not be lost to slice-based removal.
{
  resetStorage();
  localStorage.setItem(
    EVENTS_KEY,
    JSON.stringify([
      { signal: 'save', articleId: 'a1' },
      { signal: 'like', articleId: 'a2' }
    ])
  );
  const sent = [];
  let injected = false;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    sent.push(body.events.map((ev) => ev.signal));
    if (!injected) {
      injected = true;
      const current = readEvents();
      current.push({ signal: 'open-original', articleId: 'a3', _queueId: 'new-entry' });
      localStorage.setItem(EVENTS_KEY, JSON.stringify(current));
    }
    return jsonResponse(200, { ok: true });
  };
  const result = await api.flushPendingEvents();
  assert.equal(result.ok, true);
  assert.equal(result.flushed, 3);
  assert.deepEqual(sent, [['save', 'like'], ['open-original']]);
  assert.deepEqual(readEvents(), []);
}

// 401/403/429 must preserve queued events and stop flushing.
for (const status of [401, 403, 429]) {
  resetStorage();
  localStorage.setItem(EVENTS_KEY, JSON.stringify([{ signal: 'save', articleId: 'a1' }]));
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return jsonResponse(status, { error: 'nope' });
  };
  const result = await api.flushPendingEvents();
  assert.equal(result.ok, false);
  assert.equal(result.status, status);
  assert.equal(calls, 1);
  assert.equal(readEvents().length, 1);
}

// Concurrent flush calls share one in-flight pass.
{
  resetStorage();
  localStorage.setItem(EVENTS_KEY, JSON.stringify([{ signal: 'save', articleId: 'a1' }]));
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  globalThis.fetch = async () => {
    calls += 1;
    await gate;
    return jsonResponse(200, { ok: true });
  };
  const first = api.flushPendingEvents();
  const second = api.flushPendingEvents();
  release();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(calls, 1);
}

// A permanently bad event is dropped without discarding good queued events.
{
  resetStorage();
  localStorage.setItem(
    EVENTS_KEY,
    JSON.stringify([
      { signal: 'bad', articleId: 'a1' },
      { signal: 'good', articleId: 'a2' }
    ])
  );
  const sent = [];
  globalThis.fetch = async (url, options) => {
    const events = JSON.parse(options.body).events;
    sent.push(events.map((ev) => ev.signal));
    if (events.length > 1 || events[0].signal === 'bad') {
      return jsonResponse(400, { error: 'bad event' });
    }
    return jsonResponse(200, { ok: true });
  };
  const result = await api.flushPendingEvents();
  assert.equal(result.ok, true);
  assert.equal(result.flushed, 1);
  assert.deepEqual(sent, [['bad', 'good'], ['bad'], ['good']]);
  assert.deepEqual(readEvents(), []);
}

// Taste cache merges nested fields and offline queue strips internal metadata when sent.
{
  resetStorage();
  localStorage.setItem(
    TASTE_CACHE_KEY,
    JSON.stringify({
      readerPrefs: { fontFamily: 'serif', fontSize: 'md' },
      dials: { explorationRatio: 0.25, lengthPreference: 'balanced' }
    })
  );
  globalThis.fetch = async () => {
    throw new TypeError('network down');
  };
  const offline = await api.putTaste({ readerPrefs: { fontSize: 'lg' } });
  assert.equal(offline.offline, true);
  assert.equal(offline.readerPrefs.fontFamily, 'serif');
  assert.equal(offline.readerPrefs.fontSize, 'lg');
  assert.equal(offline.dials.lengthPreference, 'balanced');
  const queued = JSON.parse(localStorage.getItem(TASTE_QUEUE_KEY));
  assert.equal(queued.length, 1);
  assert.ok(queued[0]._queueId);

  const sentBodies = [];
  globalThis.fetch = async (url, options) => {
    sentBodies.push(JSON.parse(options.body));
    return jsonResponse(200, { ok: true, taste: { readerPrefs: { fontFamily: 'serif', fontSize: 'lg' } } });
  };
  const flushed = await api.flushOfflineTaste();
  assert.equal(flushed.ok, true);
  assert.equal(sentBodies.length, 1);
  assert.equal('_queueId' in sentBodies[0], false);
  assert.deepEqual(sentBodies[0], { readerPrefs: { fontSize: 'lg' } });
  assert.deepEqual(JSON.parse(localStorage.getItem(TASTE_QUEUE_KEY)), []);
}

// PUT /api/taste drops fields the server derives from events; empty patches make no request.
{
  resetStorage();
  let calls = 0;
  let sentBody = null;
  globalThis.fetch = async (url, options) => {
    calls += 1;
    sentBody = JSON.parse(options.body);
    return jsonResponse(200, { ok: true, taste: { theme: 'dark' } });
  };
  const noop = await api.putTaste({ likedIds: ['a1'], savedIds: ['a2'] });
  assert.equal(noop.ok, true);
  assert.equal(calls, 0);
  await api.putTaste({ theme: 'dark', likedIds: ['a1'], savedIds: ['a2'] });
  assert.equal(calls, 1);
  assert.deepEqual(sentBody, { theme: 'dark' });
}

// Pending offline highlight queue counts as unsynced local state.
{
  resetStorage();
  assert.equal(api.hasPendingOfflineChanges(), false);
  localStorage.setItem(
    api.PENDING_HIGHLIGHTS_KEY,
    JSON.stringify([{ tempId: 'p1', articleId: 'a1', quote: 'Offline quote.' }])
  );
  assert.equal(api.hasPendingOfflineChanges(), true);
}


// Deck offline cache keys include limit so limited fetches do not poison the default deck.
{
  resetStorage();
  let requested = [];
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    return jsonResponse(200, {
      mode: 'for-you',
      items: [{ id: 'limited-card', title: 'Limited Deck Card' }],
      isOffline: false
    });
  };
  const limited = await api.getDeck({ mode: 'for-you', limit: 10 });
  assert.equal(limited.items[0].id, 'limited-card');
  assert.ok(requested[0].includes('limit=10'));
  const keys = Array.from(storage.keys());
  assert.ok(keys.some((key) => key.endsWith(':for-you:all:10')));
  assert.ok(!keys.some((key) => key.endsWith(':for-you:all:default')));

  globalThis.fetch = async () => {
    throw new TypeError('offline');
  };
  const offline = await api.getDeck({ mode: 'for-you', limit: 10 });
  assert.equal(offline.offline, true);
  assert.equal(offline.items[0].id, 'limited-card');
  await assert.rejects(
    () => api.getDeck({ mode: 'for-you' }),
    /offline|fetch/i
  );
}

// Profile and reader/social helpers keep JSON/error semantics identical to requestJson.
{
  resetStorage();
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({
      url: String(url),
      method: options.method || 'GET',
      body: options.body ? JSON.parse(options.body) : null,
      headers: options.headers || {}
    });
    return jsonResponse(200, { ok: true });
  };
  await api.updateProfile({ displayName: 'Editorial Name', publicProfile: true });
  assert.equal(calls[0].url, '/api/auth/profile');
  assert.equal(calls[0].method, 'PATCH');
  assert.deepEqual(calls[0].body, { displayName: 'Editorial Name', publicProfile: true });
  assert.equal(calls[0].headers['Content-Type'], 'application/json');

  await api.getReaderProfile('Ada Reader');
  assert.equal(calls[1].url, '/api/readers/Ada%20Reader');
  assert.equal(calls[1].method, 'GET');

  await api.followReader('ada');
  assert.equal(calls[2].url, '/api/readers/ada/follow');
  assert.equal(calls[2].method, 'POST');
  assert.deepEqual(calls[2].body, {});

  await api.unfollowReader('ada');
  assert.equal(calls[3].url, '/api/readers/ada/follow');
  assert.equal(calls[3].method, 'DELETE');
  assert.deepEqual(calls[3].body, {});

  await api.listReaders();
  assert.equal(calls[4].url, '/api/readers');
  assert.equal(calls[4].method, 'GET');
  assert.equal(calls[4].body, null);

  globalThis.fetch = async () =>
    jsonResponse(400, { error: 'website must be a valid public http(s) URL' });
  await assert.rejects(
    () => api.updateProfile({ website: 'not-a-url' }),
    (err) => err.status === 400 && err.payload?.error.includes('website')
  );
}

console.log('frontend queue tests passed');
