let sessionEpoch = 0;

export function bumpSessionEpoch() {
  sessionEpoch += 1;
  return sessionEpoch;
}

const CACHE_KEYS = {
  bootstrap: 'riffle_cache_bootstrap_v1',
  deckPrefix: 'riffle_cache_deck_v1:',
  deckLatest: 'riffle_cache_deck_latest_v1',
  saved: 'riffle_cache_saved_v1',
  taste: 'riffle_cache_taste_v1',
  pendingEvents: 'riffle_offline_events_v1',
  offlineTaste: 'riffle_offline_taste_v1'
};

function readCache(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function isQuotaError(err) {
  if (!err) return false;
  return (
    err.name === 'QuotaExceededError' ||
    err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    err.code === 22 ||
    err.code === 1014
  );
}

function writeCache(key, value) {
  let raw;
  try {
    raw = JSON.stringify(value);
  } catch {
    return false;
  }
  try {
    localStorage.setItem(key, raw);
    return true;
  } catch (err) {
    if (!isQuotaError(err)) return false;
    // Evict the oldest deck caches one at a time and retry after each removal.
    const keys = [];
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith(CACHE_KEYS.deckPrefix) && k !== key) keys.push(k);
      }
    } catch {}
    for (const k of keys) {
      try {
        localStorage.removeItem(k);
      } catch {}
      try {
        localStorage.setItem(key, raw);
        return true;
      } catch (retryErr) {
        if (!isQuotaError(retryErr)) return false;
      }
    }
    try {
      localStorage.setItem(key, raw);
      return true;
    } catch {
      console.warn('Riffle cache write skipped: localStorage quota exceeded');
      return false;
    }
  }
}

function leanDeckPayload(data) {
  if (!data || typeof data !== 'object') return data;
  const stripCard = (card) => {
    if (!card || typeof card !== 'object') return card;
    if (!('readerHtml' in card) && !('slides' in card)) return card;
    const { readerHtml, slides, ...rest } = card;
    if (card.carouselMode === 'highlight-trailer' && Array.isArray(slides)) {
      rest.slides = slides;
    }
    return rest;
  };
  if (Array.isArray(data)) return data.map(stripCard);
  const copy = { ...data };
  for (const field of ['cards', 'articles', 'items']) {
    if (Array.isArray(copy[field])) copy[field] = copy[field].map(stripCard);
  }
  return copy;
}

const PUBLIC_AUTH_ENDPOINTS = new Set([
  '/api/auth/login',
  '/api/auth/setup',
  '/api/auth/status',
  '/api/auth/logout'
]);

function isPublicAuthEndpoint(url) {
  const path = String(url || '').split('?')[0];
  return PUBLIC_AUTH_ENDPOINTS.has(path);
}

async function requestJson(url, options = {}) {
  const providedHeaders = options.headers || {};
  const hasContentType = Object.keys(providedHeaders).some(
    (k) => k.toLowerCase() === 'content-type'
  );
  const headers = {
    Accept: 'application/json',
    ...(options.body && typeof options.body === 'string' && !hasContentType
      ? { 'Content-Type': 'application/json' }
      : {}),
    ...providedHeaders
  };
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers
  });

  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} for ${url}`);
    err.status = res.status;
    try {
      err.payload = await res.json();
    } catch {
      err.payload = null;
    }
    if (res.status === 401 && !isPublicAuthEndpoint(url) && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('riffle:unauthorized'));
    }
    throw err;
  }

  if (res.status === 204) return null;
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error(`Invalid JSON response for ${url}`);
    err.status = res.status;
    throw err;
  }
}

function isNetworkOrServerFailure(err) {
  return !err?.status || err.status >= 500;
}

function deckCacheKey(mode = 'for-you', blogId = null, limit = null) {
  return `${CACHE_KEYS.deckPrefix}${mode || 'for-you'}:${blogId || 'all'}:${limit || 'default'}`;
}

function filterSavedItems(items, filter) {
  if (!Array.isArray(items)) return [];
  if (filter === 'quick') {
    return items.filter((item) => {
      const mins = Number(item?.estimatedReadMinutes ?? item?.snapshot?.estimatedReadMinutes ?? 3);
      return mins < 5;
    });
  }
  if (filter === 'deep') {
    return items.filter((item) => {
      const mins = Number(item?.estimatedReadMinutes ?? item?.snapshot?.estimatedReadMinutes ?? 3);
      return mins >= 5;
    });
  }
  return items;
}

export async function getBootstrap() {
  const epoch = sessionEpoch;
  try {
    const data = await requestJson('/api/bootstrap');
    if (epoch === sessionEpoch) {
      writeCache(CACHE_KEYS.bootstrap, data);
      if (data?.taste || data?.profile) {
        writeCache(CACHE_KEYS.taste, data.taste || data.profile);
      }
    }
    return data;
  } catch (err) {
    if (!err?.status && epoch === sessionEpoch) {
      const cached = readCache(CACHE_KEYS.bootstrap);
      if (cached) return { ...cached, offline: true };
    }
    throw err;
  }
}

export async function getDeck({ mode = 'for-you', blogId = null, limit = null, cursor = null } = {}) {
  const params = new URLSearchParams();
  if (mode) params.set('mode', mode);
  if (blogId) params.set('blogId', blogId);
  if (limit) params.set('limit', String(limit));
  if (cursor) params.set('cursor', cursor);
  const query = params.toString();
  const url = query ? `/api/deck?${query}` : '/api/deck';
  const key = deckCacheKey(mode, blogId, limit);
  const useCache = !cursor;

  const epoch = sessionEpoch;
  try {
    const data = await requestJson(url);
    if (
      epoch === sessionEpoch &&
      useCache &&
      writeCache(key, leanDeckPayload(data)) &&
      !blogId &&
      mode === 'for-you'
    ) {
      // Lean cache is stored under the keyed entry; drop the old duplicate full payload.
      try {
        localStorage.removeItem(CACHE_KEYS.deckLatest);
      } catch {}
    }
    return data;
  } catch (err) {
    if (epoch === sessionEpoch && useCache && isNetworkOrServerFailure(err)) {
      const cached =
        readCache(key) || (!blogId && mode === 'for-you' ? readCache(CACHE_KEYS.deckLatest) : null);
      if (cached) return { ...cached, offline: true };
    }
    throw err;
  }
}

export async function getAuthStatus() {
  return requestJson('/api/auth/status');
}

export async function setupAccount({ username, displayName = '', password, setupToken = '' }) {
  const payload = { username, displayName, password };
  if (setupToken) payload.setupToken = setupToken;
  return requestJson('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function loginAccount({ username, password }) {
  return requestJson('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password })
  });
}

export async function logoutAccount() {
  return requestJson('/api/auth/logout', {
    method: 'POST',
    body: JSON.stringify({})
  });
}

export async function logoutAllAccounts() {
  return requestJson('/api/auth/logout-all', {
    method: 'POST',
    body: JSON.stringify({})
  });
}

export async function changePassword({ currentPassword, newPassword }) {
  return requestJson('/api/auth/password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword })
  });
}

export async function updateProfile(payload = {}) {
  return requestJson('/api/auth/profile', {
    method: 'PATCH',
    body: JSON.stringify(payload)
  });
}

export async function getReaderProfile(username) {
  return requestJson(`/api/readers/${encodeURIComponent(username)}`);
}

export async function followReader(username) {
  return requestJson(`/api/readers/${encodeURIComponent(username)}/follow`, {
    method: 'POST',
    body: JSON.stringify({})
  });
}

export async function unfollowReader(username) {
  return requestJson(`/api/readers/${encodeURIComponent(username)}/follow`, {
    method: 'DELETE',
    body: JSON.stringify({})
  });
}

export async function listReaders() {
  return requestJson('/api/readers');
}

export async function getPacks() {
  return requestJson('/api/packs');
}

export async function getPack(packId) {
  if (!packId) return null;
  return requestJson(`/api/packs/${encodeURIComponent(packId)}`);
}

export async function followPack(packId) {
  return requestJson(`/api/packs/${encodeURIComponent(packId)}/follow`, {
    method: 'POST',
    body: JSON.stringify({})
  });
}

export async function getDiscovery() {
  return requestJson('/api/discovery');
}

export async function getDiscoveryDeck({
  includeNew = true,
  boostIndependent = true,
  topicsOnly = false
} = {}) {
  const params = new URLSearchParams();
  params.set('includeNew', includeNew ? '1' : '0');
  params.set('boostIndependent', boostIndependent ? '1' : '0');
  params.set('topicsOnly', topicsOnly ? '1' : '0');
  return requestJson(`/api/discovery/deck?${params.toString()}`);
}

export async function dismissDiscoveryFeed(feedId) {
  return requestJson('/api/discovery/deck/dismiss', {
    method: 'POST',
    body: JSON.stringify({ feedId })
  });
}

export async function undismissDiscoveryFeed(feedId) {
  return requestJson(`/api/discovery/deck/dismiss/${encodeURIComponent(feedId)}`, {
    method: 'DELETE',
    body: JSON.stringify({})
  });
}

export async function listUsers() {
  return requestJson('/api/users');
}

export async function createUser({ username, displayName = '', password, isAdmin = false }) {
  return requestJson('/api/users', {
    method: 'POST',
    body: JSON.stringify({ username, displayName, password, isAdmin })
  });
}

export async function deleteUser(userId) {
  return requestJson(`/api/users/${encodeURIComponent(userId)}`, {
    method: 'DELETE',
    body: JSON.stringify({})
  });
}

export async function clearSessionLocalState() {
  bumpSessionEpoch();
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith('riffle_')) keys.push(key);
    }
    keys.forEach((key) => localStorage.removeItem(key));
  } catch {}
}

export async function getArticle(articleId) {
  if (!articleId) return null;
  return requestJson(`/api/articles/${encodeURIComponent(articleId)}`);
}

export async function searchArticles(query, { limit = null, offset = null } = {}) {
  const q = String(query || '').trim();
  if (!q) return { query: '', results: [] };
  const params = new URLSearchParams();
  params.set('q', q);
  if (limit != null) params.set('limit', String(limit));
  if (offset) params.set('offset', String(offset));
  return requestJson(`/api/search?${params.toString()}`);
}

export async function searchFeeds(query, limit = 30, offset = 0) {
  const q = String(query || '').trim();
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  params.set('limit', String(limit));
  if (offset) params.set('offset', String(offset));
  return requestJson(`/api/feeds?${params.toString()}`);
}

export async function discoverFeed(url) {
  return requestJson('/api/feeds/discover', {
    method: 'POST',
    body: JSON.stringify({ url })
  });
}

export async function addFeed({ feedUrl, title = '', siteUrl = '', topics = [] }) {
  return requestJson('/api/feeds', {
    method: 'POST',
    body: JSON.stringify({ feedUrl, title, siteUrl, topics })
  });
}

export async function updateFeed(feedId, patch) {
  return requestJson(`/api/feeds/${encodeURIComponent(feedId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch)
  });
}

export async function deleteFeed(feedId) {
  return requestJson(`/api/feeds/${encodeURIComponent(feedId)}`, {
    method: 'DELETE',
    body: JSON.stringify({})
  });
}

export async function listBackfillRuns(feedId) {
  return requestJson(`/api/feeds/${encodeURIComponent(feedId)}/backfill`);
}

export async function startBackfill(feedId, { sitemapUrl = '', maxItems = 20 } = {}) {
  const payload = { maxItems };
  if (sitemapUrl) payload.sitemapUrl = sitemapUrl;
  return requestJson(`/api/feeds/${encodeURIComponent(feedId)}/backfill`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function getFeed(feedId) {
  if (!feedId) return null;
  return requestJson(`/api/feeds/${encodeURIComponent(feedId)}`);
}

export async function getFeedArticles(feedId, cursor = null, limit = 24) {
  if (!feedId) return { items: [], nextCursor: null };
  const params = new URLSearchParams();
  params.set('limit', String(limit));
  if (cursor) params.set('cursor', cursor);
  return requestJson(`/api/feeds/${encodeURIComponent(feedId)}/articles?${params.toString()}`);
}

const MAX_EVENT_BATCH = 50;
let pendingEventsFlush = null;
let offlineTasteFlush = null;
let tasteWriteChain = Promise.resolve();

function newQueueId(prefix = 'q') {
  const rand = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}

function normalizeQueue(key) {
  const raw = readCache(key, []);
  if (!Array.isArray(raw)) return [];
  let changed = false;
  const items = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      changed = true;
      continue;
    }
    if (typeof item._queueId !== 'string' || !item._queueId) {
      changed = true;
      items.push({ ...item, _queueId: newQueueId() });
    } else {
      items.push(item);
    }
  }
  if (changed) writeCache(key, items);
  return items;
}

function stripQueueMeta(item) {
  if (!item || typeof item !== 'object') return item;
  const { _queueId, ...rest } = item;
  return rest;
}

function removeQueuedByKeys(key, keys) {
  const ids = new Set(keys);
  if (ids.size === 0) return;
  const fresh = readCache(key, []);
  if (!Array.isArray(fresh)) return;
  writeCache(
    key,
    fresh.filter((item) => !(item && typeof item === 'object' && ids.has(item._queueId)))
  );
}

function isRetryableQueueError(err) {
  if (!err?.status) return true;
  if (err.status >= 500) return true;
  return err.status === 401 || err.status === 403 || err.status === 408 || err.status === 429;
}

function isOfflineQueueError(err) {
  return !err?.status || err.status >= 500;
}

function mergeTastePatch(base, patch) {
  const merged = { ...(base || {}), ...(patch || {}) };
  if (base?.readerPrefs || patch?.readerPrefs) {
    merged.readerPrefs = { ...(base?.readerPrefs || {}), ...(patch?.readerPrefs || {}) };
  }
  if (base?.dials || patch?.dials) {
    merged.dials = { ...(base?.dials || {}), ...(patch?.dials || {}) };
  }
  return merged;
}

async function doFlushPendingEvents() {
  const epoch = sessionEpoch;
  let flushed = 0;
  let guard = 0;
  while (guard < 1000) {
    guard += 1;
    if (epoch !== sessionEpoch) return { ok: false, stale: true, flushed };
    const queue = normalizeQueue(CACHE_KEYS.pendingEvents);
    if (queue.length === 0) return { ok: true, flushed };
    const batch = queue.slice(0, MAX_EVENT_BATCH);
    const batchIds = batch.map((item) => item._queueId);
    try {
      await requestJson('/api/events', {
        method: 'POST',
        body: JSON.stringify({ events: batch.map(stripQueueMeta) })
      });
      if (epoch !== sessionEpoch) return { ok: false, stale: true, flushed };
      removeQueuedByKeys(CACHE_KEYS.pendingEvents, batchIds);
      flushed += batch.length;
    } catch (err) {
      if (epoch !== sessionEpoch) return { ok: false, stale: true, flushed };
      if (isRetryableQueueError(err)) {
        return { ok: false, offline: isOfflineQueueError(err), status: err?.status || 0, flushed };
      }
      // Permanent batch failure: isolate bad entries and drop only those.
      if (batch.length > 1) {
        for (const item of batch) {
          if (epoch !== sessionEpoch) return { ok: false, stale: true, flushed };
          try {
            await requestJson('/api/events', {
              method: 'POST',
              body: JSON.stringify({ events: [stripQueueMeta(item)] })
            });
            if (epoch !== sessionEpoch) return { ok: false, stale: true, flushed };
            removeQueuedByKeys(CACHE_KEYS.pendingEvents, [item._queueId]);
            flushed += 1;
          } catch (inner) {
            if (epoch !== sessionEpoch) return { ok: false, stale: true, flushed };
            if (isRetryableQueueError(inner)) {
              return { ok: false, offline: isOfflineQueueError(inner), status: inner?.status || 0, flushed };
            }
            removeQueuedByKeys(CACHE_KEYS.pendingEvents, [item._queueId]);
          }
        }
      } else {
        removeQueuedByKeys(CACHE_KEYS.pendingEvents, batchIds);
      }
    }
  }
  return { ok: true, flushed };
}

export function flushPendingEvents() {
  if (pendingEventsFlush) return pendingEventsFlush;
  pendingEventsFlush = doFlushPendingEvents().finally(() => {
    pendingEventsFlush = null;
  });
  return pendingEventsFlush;
}

function enqueueOfflineTastePatch(patch) {
  const queue = normalizeQueue(CACHE_KEYS.offlineTaste);
  const entry = { ...patch, _queueId: newQueueId('t') };
  const next = [...queue, entry];
  writeCache(CACHE_KEYS.offlineTaste, next.slice(-50));
}

async function doFlushOfflineTaste() {
  const epoch = sessionEpoch;
  let flushed = 0;
  let guard = 0;
  while (guard < 1000) {
    guard += 1;
    if (epoch !== sessionEpoch) return { ok: false, stale: true, flushed };
    const queue = normalizeQueue(CACHE_KEYS.offlineTaste);
    if (queue.length === 0) return { ok: true, flushed };
    const entry = queue[0];
    try {
      const res = await requestJson('/api/taste', {
        method: 'PUT',
        body: JSON.stringify(stripQueueMeta(entry))
      });
      if (epoch !== sessionEpoch) return { ok: false, stale: true, flushed };
      if (res && typeof res === 'object') {
        writeCache(CACHE_KEYS.taste, res.taste || res.profile || res);
      }
      removeQueuedByKeys(CACHE_KEYS.offlineTaste, [entry._queueId]);
      flushed += 1;
    } catch (err) {
      if (epoch !== sessionEpoch) return { ok: false, stale: true, flushed };
      if (isRetryableQueueError(err)) {
        return { ok: false, offline: isOfflineQueueError(err), status: err?.status || 0, flushed };
      }
      // 4xx: drop invalid patch rather than retrying forever
      removeQueuedByKeys(CACHE_KEYS.offlineTaste, [entry._queueId]);
    }
  }
  return { ok: true, flushed };
}

export function flushOfflineTaste() {
  if (offlineTasteFlush) return offlineTasteFlush;
  offlineTasteFlush = doFlushOfflineTaste().finally(() => {
    offlineTasteFlush = null;
  });
  return offlineTasteFlush;
}

export const PENDING_HIGHLIGHTS_KEY = 'riffle_pending_highlights_v1';

export function hasPendingOfflineChanges() {
  const events = readCache(CACHE_KEYS.pendingEvents, []);
  const taste = readCache(CACHE_KEYS.offlineTaste, []);
  const highlights = readCache(PENDING_HIGHLIGHTS_KEY, []);
  return (
    (Array.isArray(events) && events.length > 0) ||
    (Array.isArray(taste) && taste.length > 0) ||
    (Array.isArray(highlights) && highlights.length > 0)
  );
}

export async function postEvent({ articleId = null, feedId = null, signal, meta = null }) {
  if (!signal) return null;
  const epoch = sessionEpoch;
  const payload = {
    articleId,
    feedId,
    signal,
    ...(meta ? { meta } : {}),
    timestamp: new Date().toISOString()
  };

  try {
    const res = await requestJson('/api/events', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    flushPendingEvents().catch(() => {});
    flushOfflineTaste().catch(() => {});
    return res;
  } catch (err) {
    if (isNetworkOrServerFailure(err)) {
      if (epoch === sessionEpoch) {
        const queue = normalizeQueue(CACHE_KEYS.pendingEvents);
        const entry = { ...payload, _queueId: newQueueId('e') };
        const next = [...queue.slice(-99), entry];
        writeCache(CACHE_KEYS.pendingEvents, next);
      }
      return { ok: false, offline: true };
    }
    throw err;
  }
}

async function doPutTaste(patch, epoch = sessionEpoch) {
  if (epoch !== sessionEpoch) return { ok: false, stale: true };
  const cachedTaste = readCache(CACHE_KEYS.taste, {});
  const mergedLocal = mergeTastePatch(cachedTaste, patch);
  writeCache(CACHE_KEYS.taste, mergedLocal);

  const pendingBefore = readCache(CACHE_KEYS.offlineTaste, []);
  if (Array.isArray(pendingBefore) && pendingBefore.length > 0) {
    // Preserve ordering: queue this patch behind older unsynced patches and replay in order.
    enqueueOfflineTastePatch(patch);
    const flushed = await flushOfflineTaste();
    if (epoch !== sessionEpoch) return { ok: false, stale: true };
    return { ...mergedLocal, ...(flushed.ok ? {} : { offline: true }) };
  }

  try {
    const res = await requestJson('/api/taste', {
      method: 'PUT',
      body: JSON.stringify(patch)
    });
    if (epoch === sessionEpoch && res && typeof res === 'object') {
      writeCache(CACHE_KEYS.taste, res.taste || res.profile || res);
    }
    return res;
  } catch (err) {
    if (epoch !== sessionEpoch) return { ok: false, stale: true };
    if (isNetworkOrServerFailure(err)) {
      enqueueOfflineTastePatch(patch);
      return { ...mergedLocal, offline: true };
    }
    throw err;
  }
}

const TASTE_SERVER_FIELDS = [
  'onboardingComplete',
  'theme',
  'readerPrefs',
  'selectedTopics',
  'dials',
  'followedFeedIds',
  'mutedFeedIds'
];

export function putTaste(patch) {
  const allowed = {};
  for (const key of TASTE_SERVER_FIELDS) {
    if (patch && Object.prototype.hasOwnProperty.call(patch, key)) {
      allowed[key] = patch[key];
    }
  }
  if (Object.keys(allowed).length === 0) return Promise.resolve({ ok: true });
  const epoch = sessionEpoch;
  const next = tasteWriteChain.then(
    () => doPutTaste(allowed, epoch),
    () => doPutTaste(allowed, epoch)
  );
  tasteWriteChain = next.catch(() => {});
  return next;
}

export async function getLiked() {
  return requestJson('/api/liked');
}

export async function getHistory(limit = 50, offset = 0) {
  const params = new URLSearchParams();
  params.set('limit', String(limit));
  if (offset) params.set('offset', String(offset));
  return requestJson(`/api/history?${params.toString()}`);
}

export async function clearHistory() {
  return requestJson('/api/history', {
    method: 'DELETE',
    body: JSON.stringify({})
  });
}

export async function getHighlights(articleId = null) {
  const query = articleId ? `?articleId=${encodeURIComponent(articleId)}` : '';
  const data = await requestJson(`/api/highlights${query}`);
  return Array.isArray(data) ? data : data?.items || [];
}

export async function createHighlight({ articleId, quote, prefix = '', suffix = '', note = '', blockId = '' }) {
  return requestJson('/api/highlights', {
    method: 'POST',
    body: JSON.stringify({ articleId, quote, prefix, suffix, note, blockId })
  });
}

export async function updateHighlight(highlightId, patch) {
  return requestJson(`/api/highlights/${encodeURIComponent(highlightId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch)
  });
}

export async function deleteHighlight(highlightId) {
  return requestJson(`/api/highlights/${encodeURIComponent(highlightId)}`, {
    method: 'DELETE',
    body: JSON.stringify({})
  });
}

export async function getSaved(filter = 'all') {
  const epoch = sessionEpoch;
  const params = new URLSearchParams();
  if (filter && filter !== 'all') params.set('filter', filter);
  const query = params.toString();
  const url = query ? `/api/saved?${query}` : '/api/saved';

  try {
    const data = await requestJson(url);
    if (epoch === sessionEpoch && (!filter || filter === 'all')) {
      writeCache(CACHE_KEYS.saved, data);
    }
    return data;
  } catch (err) {
    if (epoch === sessionEpoch && isNetworkOrServerFailure(err)) {
      const cached = readCache(CACHE_KEYS.saved);
      if (cached) {
        const rawItems = Array.isArray(cached) ? cached : cached.items || cached.articles || [];
        const filtered = filterSavedItems(rawItems, filter);
        return Array.isArray(cached)
          ? filtered
          : { ...cached, items: filtered, articles: filtered, offline: true };
      }
    }
    throw err;
  }
}

export async function importOpml(xml) {
  return requestJson('/api/opml/import', {
    method: 'POST',
    body: JSON.stringify({ xml })
  });
}

export function exportOpmlUrl() {
  return '/api/opml/export';
}

export async function getStatus() {
  try {
    return await requestJson('/api/status');
  } catch (err) {
    if (isNetworkOrServerFailure(err)) {
      return { status: 'offline', offline: true };
    }
    throw err;
  }
}

export async function triggerRefresh() {
  return requestJson('/api/sync/refresh', {
    method: 'POST',
    body: JSON.stringify({})
  });
}

export function getCachedTasteFallback() {
  return readCache(CACHE_KEYS.taste, null);
}
