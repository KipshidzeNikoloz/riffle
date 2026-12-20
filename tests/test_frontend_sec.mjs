import assert from 'node:assert/strict';
import fs from 'node:fs';

const app = fs.readFileSync(new URL('../web/src/app.js', import.meta.url), 'utf8');
const apiSrc = fs.readFileSync(new URL('../web/src/engine/api.js', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../web/styles/app.css', import.meta.url), 'utf8');
const tokens = fs.readFileSync(new URL('../web/styles/tokens.css', import.meta.url), 'utf8');
const sw = fs.readFileSync(new URL('../web/sw.js', import.meta.url), 'utf8');

function section(source, start, end) {
  const i = source.indexOf(start);
  assert.notEqual(i, -1, `missing ${start}`);
  const j = source.indexOf(end, i + start.length);
  assert.notEqual(j, -1, `missing ${end}`);
  return source.slice(i, j);
}

function hexLuminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const f = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(a, b) {
  const la = hexLuminance(a);
  const lb = hexLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

// --- Mocked storage/fetch: clearing session data drops all user queues/caches ---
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

{
  storage.clear();
  const sentinelKeys = [
    'riffle_web_taste_v1',
    'riffle_auth_user_v1',
    'riffle_last_user_id_v1',
    'riffle_reader_positions_v1',
    'riffle_pending_highlights_v1',
    'riffle_offline_events_v1',
    'riffle_offline_taste_v1',
    'riffle_cache_bootstrap_v1',
    'riffle_cache_deck_v1:for-you:all:default',
    'riffle_cache_taste_v1',
    'riffle_cache_saved_v1',
    'riffle_discovery_deck_controls_v1'
  ];
  for (const key of sentinelKeys) localStorage.setItem(key, 'user-a-private');
  localStorage.setItem('unrelated-key', 'keep');
  await api.clearSessionLocalState();
  for (const key of sentinelKeys) assert.equal(localStorage.getItem(key), null, `${key} should clear`);
  assert.equal(localStorage.getItem('unrelated-key'), 'keep');

  // After clearing, stale queued events/taste from user A cannot be replayed into B.
  localStorage.setItem(
    'riffle_offline_events_v1',
    JSON.stringify([{ _queueId: 'a1', signal: 'save', articleId: 'private-a' }])
  );
  localStorage.setItem(
    'riffle_offline_taste_v1',
    JSON.stringify([{ _queueId: 't1', theme: 'dark' }])
  );
  localStorage.setItem(
    'riffle_pending_highlights_v1',
    JSON.stringify([{ tempId: 'p1', articleId: 'private-a', quote: 'A quote' }])
  );
  assert.equal(api.hasPendingOfflineChanges(), true);
  await api.clearSessionLocalState();
  assert.equal(api.hasPendingOfflineChanges(), false);
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      async json() {
        return {};
      },
      async text() {
        return '{}';
      }
    };
  };
  const events = await api.flushPendingEvents();
  const taste = await api.flushOfflineTaste();
  assert.equal(fetchCalls, 0, 'cleared queues must not replay into the next user');
  assert.equal(events.flushed, 0);
  assert.equal(taste.flushed, 0);

  // Same-user offline events still flush when not cleared.
  localStorage.setItem(
    'riffle_offline_events_v1',
    JSON.stringify([{ _queueId: 'b1', signal: 'like', articleId: 'same-user' }])
  );
  fetchCalls = 0;
  const flushed = await api.flushPendingEvents();
  assert.equal(fetchCalls, 1);
  assert.equal(flushed.flushed, 1);
  assert.deepEqual(JSON.parse(localStorage.getItem('riffle_offline_events_v1')), []);
}

// --- Session epoch guard: in-flight cache writes cannot leak across accounts ---
{
  storage.clear();
  let resolveFetch;
  globalThis.fetch = () =>
    new Promise((resolve) => {
      resolveFetch = resolve;
    });
  const pending = api.getBootstrap();
  await api.clearSessionLocalState();
  assert.equal(resolveFetch !== undefined, true);
  resolveFetch({
    ok: true,
    status: 200,
    async json() {
      return {};
    },
    async text() {
      return JSON.stringify({ taste: { theme: 'dark' }, sentinel: 'previous-user' });
    }
  });
  await pending;
  assert.equal(
    localStorage.getItem('riffle_cache_bootstrap_v1'),
    null,
    'stale in-flight bootstrap must not write cache after account switch'
  );

  storage.clear();
  let resolveTaste;
  globalThis.fetch = () =>
    new Promise((resolve) => {
      resolveTaste = resolve;
    });
  const pendingTaste = api.putTaste({ theme: 'dark' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await api.clearSessionLocalState();
  resolveTaste({
    ok: true,
    status: 200,
    async json() {
      return {};
    },
    async text() {
      return JSON.stringify({ taste: { theme: 'dark' } });
    }
  });
  await pendingTaste;
  assert.equal(
    localStorage.getItem('riffle_cache_taste_v1'),
    null,
    'stale in-flight taste response must not rewrite cache after account switch'
  );
}

// --- Source invariants: client data isolation + cross-tab listener ---
const initAuth = section(app, 'async function initializeAuth()', 'function renderBootFailure');
assert.ok(initAuth.includes('readLastUserId() || String(readCachedAuthUser()?.id'));
assert.ok(initAuth.includes('storedIdentity !== nextIdentity'), 'missing/stale identity must clear prior local data');
assert.ok(!initAuth.includes('storedIdentity && nextIdentity && storedIdentity !== nextIdentity'));
assert.ok(initAuth.indexOf('await clearSessionLocalState()') < initAuth.indexOf('cacheAuthUser(authState.user);'));
assert.ok(initAuth.includes('clearInMemorySessionState()'));
const authSubmit = section(app, 'async function handleAuthSubmit', 'async function initializeAuth');
assert.ok(authSubmit.includes('if (!sameUser) {\n      await clearSessionLocalState();\n      clearInMemorySessionState();\n    }'));
assert.ok(app.includes("window.addEventListener('storage'"));
assert.ok(app.includes('authStorageSyncBusy'));
assert.ok(app.includes('clearInMemorySessionState();'));
const logoutCase = section(app, "case 'logout':", "case 'create-user':");
assert.ok(logoutCase.includes('await clearSessionLocalState()'));
assert.ok(logoutCase.includes('clearInMemorySessionState()'));

// --- 401 expiry: unauthorized handler stops timers/pollers and shows login once ---
const unauthorizedFn = section(app, 'function handleUnauthorized()', "window.addEventListener('riffle:unauthorized'");
assert.ok(unauthorizedFn.includes('clearInMemorySessionState()'));
assert.ok(unauthorizedFn.includes('cacheAuthUser(null)'));
assert.ok(unauthorizedFn.includes('authState.user = null'));
assert.ok(unauthorizedFn.includes("renderAuthScreen('login')"));
const clearMemoryFn = section(app, 'function clearInMemorySessionState()', 'let readerState');
assert.ok(clearMemoryFn.includes('bumpSessionEpoch()'));
assert.ok(clearMemoryFn.includes('stopSessionTimers()'));
assert.ok(app.includes("window.addEventListener('riffle:unauthorized', handleUnauthorized)"));
const firstBootPoll = section(app, 'async function pollFirstBootSync()', 'function ensureFirstBootSyncPolling');
assert.ok(firstBootPoll.includes("err?.status === 401 || err?.status === 403"));
assert.ok(firstBootPoll.includes('isAuthenticatedStreamActive()'));
const statusLoop = section(app, 'async function pollStatusLoop()', 'async function startManualRefresh');
assert.ok(statusLoop.includes("err?.status === 401 || err?.status === 403"));
assert.ok(statusLoop.includes('if (!isAuthenticatedStreamActive()) return;'));
const tuneSupport = section(app, 'function loadTuneSupportData()', 'function openTuneDrawer');
assert.ok(tuneSupport.includes("err?.status === 401 || err?.status === 403"));

// --- Background inert under overlays; active overlay never inert ---
const inertFn = section(app, 'function hasSheetOverlayOpen()', 'const FOCUS_CONTAINER_SELECTORS');
assert.ok(inertFn.includes('streamMount.inert = modalActive'));
assert.ok(inertFn.includes("streamMount.setAttribute('aria-hidden', modalActive ? 'true' : 'false')"));
assert.ok(inertFn.includes('readerMount.inert = readerHasContent && sheetOverlay'));
assert.ok(inertFn.includes('sheetMount.inert = false'));
assert.ok(inertFn.includes('sheetMount.removeAttribute(\'aria-hidden\')'));
for (const overlay of [
  'savedShelfOpen',
  'creatorFeedId',
  'tuneDrawerOpen',
  'settingsOpen',
  'publicProfileUsername',
  'moreSheetArticleId',
  'searchOpen',
  'browseOpen',
  'packId',
  'discoveryDeckOpen'
]) {
  assert.ok(inertFn.includes(overlay), `sheet overlay list missing ${overlay}`);
}
assert.ok(!inertFn.includes('profileOpen'), 'duplicated profile surface removed');
assert.ok(!inertFn.includes('moreBlogId'), 'duplicated more-blog modal removed');
assert.ok(!inertFn.includes('accountOpen'), 'intermediate Account sheet removed');
assert.ok(app.includes("el.inert = lightboxOpen"));

// --- A11y / UX quick fixes ---
const topicCss = section(css, '.tune-topic-check {', '.tune-topic-check:has(input:checked)');
assert.ok(topicCss.includes('min-height: var(--size-touch)'));
assert.ok(topicCss.includes('appearance: auto'));
assert.ok(topicCss.includes('visibility: visible'));
assert.ok(css.includes('@media (forced-colors: active)'));
const forcedColors = section(css, '@media (forced-colors: active) {', '/* Avoid breaking short labels');
assert.ok(forcedColors.includes('.settings-switch[aria-checked="true"]'));
assert.ok(forcedColors.includes('.profile-tab-btn[aria-selected="true"]'));
assert.ok(forcedColors.includes('.creator-tab-btn[aria-selected="true"]'));
assert.ok(forcedColors.includes('.reader-highlight'));
assert.ok(tokens.includes('html[data-reduce-motion="true"] {\n  --dur-fast: 1ms;\n  --dur-mid: 1ms;\n}'));
assert.ok(css.includes('html[data-reduce-motion="true"] .hero-cover-frame.is-loading'));
assert.ok(css.includes('html[data-reduce-motion="true"] .stream-health-progress.is-indeterminate .stream-health-progress-fill'));
assert.ok(css.includes('.search-input:focus-visible'));
assert.ok(!/\.search-input\s*\{[^}]*outline:\s*none/s.test(css), 'search input must keep a visible focus outline');
const crumbCss = css.slice(css.indexOf('.reader-crumb-blog {', css.indexOf('#reader-percent')));
assert.ok(/\.reader-crumb-blog\s*\{[^}]*min-height:\s*var\(--size-touch\)/s.test(crumbCss));
assert.ok(app.includes('data-health-note\n        data-action="open-settings"'));
assert.ok(app.includes('data-section="feeds"'));
assert.ok(app.includes('data-health-note'));
assert.ok(app.includes('--range-progress'));
assert.ok(app.includes("['includeNew', 'Include new blogs', 'sparkles']"));
assert.ok(app.includes("['boostIndependent', 'Small web boost', 'home']"));
assert.ok(app.includes("['topicsOnly', 'Topics I follow only', 'grid']"));
assert.ok(app.includes("icon('plus', { size: 15 })"));
assert.ok(app.includes("id=\"profile-edit-preview\""));
const settingsAside = section(app, 'function renderSettingsAsideHtml', 'function renderAddFeedFormHtml');
assert.ok(!settingsAside.includes('renderAccountPreviewCardHtml'));
assert.ok(settingsAside.includes("if (section === 'profile') return renderQuickKeysCardHtml();"), 'profile section keeps session security in main without duplicate preview loop');

// --- Contrast: all text accent on soft/elevated surfaces uses accent-strong; dark avatar uses accent-ink ---
assert.ok(!/(?<![-a-z])color:\s*var\(--accent\)\s*;/.test(css), 'text color should use --accent-strong');
assert.ok(css.includes('color: var(--accent-strong);'));
const avatarCss = section(css, '.following-avatar {', '.following-mini-list');
assert.ok(avatarCss.includes('color: var(--accent-ink);'));
const tokenBlock = (selector) => section(tokens, selector, '}');
const lightTokens = tokenBlock(':root {');
const darkTokens = tokenBlock('html[data-theme="dark"] {');
const token = (block, name) => {
  const m = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
  assert.ok(m, `missing token ${name}`);
  return m[1];
};
assert.ok(contrast(token(lightTokens, '--accent-strong'), token(lightTokens, '--accent-soft')) >= 4.5);
assert.ok(contrast(token(lightTokens, '--accent-strong'), token(lightTokens, '--bg-elevated')) >= 4.5);
assert.ok(contrast(token(darkTokens, '--accent-strong'), token(darkTokens, '--accent-soft')) >= 4.5);
assert.ok(contrast(token(darkTokens, '--accent-strong'), token(darkTokens, '--bg-elevated')) >= 4.5);
assert.ok(contrast(token(darkTokens, '--accent-ink'), '#E8956C') >= 4.5);

// --- Image fallback + lazy data-src ---
const sanitize = section(app, 'function sanitizeReaderRoot', 'function prepareReaderBody');
assert.ok(sanitize.includes("orig.src || orig['data-src'] || orig['data-lazy-src']"));
assert.ok(sanitize.includes("el.removeAttribute('data-src')"));
const imageError = section(app, "document.addEventListener(\n  'error'", "window.addEventListener('popstate'");
assert.ok(imageError.includes('reader-lightbox'));
assert.ok(imageError.includes('closeReaderLightbox()'));
assert.ok(imageError.includes('.deck-article-cover, .creator-featured-cover'));
assert.ok(imageError.includes('figure.hidden = true'));
assert.ok(imageError.includes('img.hidden = true'));
assert.ok(app.includes("img.addEventListener('error', () => {\n      if (cardId) failedImageIds.add(cardId);"));
assert.ok(css.includes('.slide-figure[hidden]'));

// --- Optimistic UI rollback / undo / popstate guard ---
assert.ok(app.includes('function isClientActionError(err)'));
const likeFn = section(app, 'function toggleLike(', 'function triggerDoubleTapLike');
assert.ok(likeFn.includes('isClientActionError(err)'));
assert.ok(likeFn.includes('previousLiked'));
assert.ok(likeFn.includes("showToast('Could not update Like. Try again.')"));
const saveFn = section(app, 'function toggleSave(', 'async function toggleFollowBlog');
assert.ok(saveFn.includes('isClientActionError(err)'));
assert.ok(saveFn.includes('previousSaved'));
assert.ok(saveFn.includes("showToast('Could not update Saved. Try again.')"));
const followFn = section(app, 'async function toggleFollowBlog', 'function lessLikeThis');
assert.ok(followFn.includes('isClientActionError(err)'));
assert.ok(followFn.includes('previousFollowed'));
assert.ok(followFn.includes("showToast('Could not update Follow. Try again.')"));
const muteFn = section(app, 'async function toggleMuteBlog', 'function updateDockStates');
assert.ok(muteFn.includes('Restore only this feed'));
assert.ok(muteFn.includes('state.mutedFeedIds'));
assert.ok(muteFn.includes('state.followedFeedIds'));
const lessFn = section(app, 'function lessLikeThis', 'async function toggleMuteBlog');
assert.ok(!lessFn.includes('prevDeck'));
assert.ok(lessFn.includes('Reinsert the removed card into the current deck'));
assert.ok(app.includes('tasteRevision !== revisionAtStart'));
assert.ok(app.includes('let popstateHandling = false;'));
assert.ok(app.includes('let queuedPopstateEvent = null;'));
assert.ok(app.includes('queuedPopstateEvent = event;'));
assert.ok(app.includes('currentEvent = queuedPopstateEvent;'));

// --- Service worker shell protection + sticky update toast ---
assert.ok(sw.includes("CACHE_NAME = 'riffle-web-v15'"));
assert.ok(sw.includes('SHELL_PATHS'));
assert.ok(sw.includes('const removable = keys.filter((key) => !isShellCacheKey(key));'));
assert.ok(app.includes('sticky: true'));
assert.ok(app.includes('function showToast(msg, { undoLabel = null, onUndo = null, sticky = false } = {})'));
assert.ok(app.includes('if (sticky) return;'));


// --- safeMediaUrl rejects SVG data URIs; mute rollback; sticky toast preserved ---
{
  const safeMedia = section(app, 'function safeMediaUrl', 'function proxiedMediaUrl');
  assert.ok(safeMedia.includes('svg\\+xml'), 'safeMediaUrl must reject data:image/svg+xml');
  const muteFn2 = section(app, 'async function toggleMuteBlog', 'function updateDockStates');
  assert.ok(muteFn2.includes('isClientActionError(err)'), 'mute rollback only on 4xx');
  assert.ok(muteFn2.includes('previousMuted') || muteFn2.includes('prevMuted'), 'mute rollback restores previous muted ids');
  assert.ok(muteFn2.includes('prevFollowed'), 'mute rollback restores previous followed ids');
  assert.ok(muteFn2.includes("showToast('Could not update Mute. Try again.')"));
  assert.ok(muteFn2.includes('nextActionToken(`mute:${feedId}`)'));
}
{
  const toastSrc = section(app, 'function renderToastPillHtml', 'function registerBlog');
  assert.ok(toastSrc.includes('stickyToast'));
  assert.ok(toastSrc.includes('normalToast'));
  assert.ok(toastSrc.includes('paintToasts()'));
  const manifest = fs.readFileSync(new URL('../web/manifest.webmanifest', import.meta.url), 'utf8');
  assert.ok(manifest.includes('"url": "./library"'), 'manifest shortcut should open Library');
  assert.ok(!manifest.includes('"url": "./saved"'), 'manifest shortcut should not use legacy ./saved');
}

console.log('frontend security/data/a11y tests passed');
