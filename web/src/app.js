import {
  getBootstrap,
  getDeck,
  getArticle,
  postEvent,
  putTaste,
  getSaved,
  getLiked,
  getHighlights,
  getHistory,
  clearHistory,
  createHighlight,
  updateHighlight,
  deleteHighlight,
  importOpml,
  exportOpmlUrl,
  getStatus,
  triggerRefresh,
  getCachedTasteFallback,
  flushPendingEvents,
  flushOfflineTaste,
  hasPendingOfflineChanges,
  PENDING_HIGHLIGHTS_KEY,
  searchArticles,
  searchFeeds,
  getFeed,
  getFeedArticles,
  discoverFeed,
  addFeed,
  updateFeed,
  deleteFeed,
  getAuthStatus,
  setupAccount,
  loginAccount,
  logoutAccount,
  logoutAllAccounts,
  createUser,
  changePassword,
  updateProfile,
  getReaderProfile,
  followReader,
  unfollowReader,
  listReaders,
  listUsers,
  deleteUser,
  getPacks,
  getPack,
  followPack,
  getDiscovery,
  getDiscoveryDeck,
  dismissDiscoveryFeed,
  undismissDiscoveryFeed,
  startBackfill,
  listBackfillRuns,
  clearSessionLocalState
} from './engine/api.js';
import { paginateArticle } from './engine/paginator.js';
import { attachGestures } from './ui/gestures.js';
import { icon } from './ui/icons.js';

const appEl = document.getElementById('app');
const toastRegion = document.getElementById('toast-region');
const opmlFileInput = document.getElementById('opml-file-input');

// Persistent root containers (never wiped wholesale during normal use)
appEl.innerHTML = `
  <div id="view-onboarding"></div>
  <div id="view-stream" hidden></div>
  <div id="overlay-reader"></div>
  <div id="overlay-sheet"></div>
  <div id="sr-announcer" class="sr-only" aria-live="polite" aria-atomic="true"></div>
`;

const onboardingMount = document.getElementById('view-onboarding');
const streamMount = document.getElementById('view-stream');
const readerMount = document.getElementById('overlay-reader');
const sheetMount = document.getElementById('overlay-sheet');
const srAnnouncer = document.getElementById('sr-announcer');

function skipLinkTargetElement() {
  if (isModalOpen()) {
    const dialog =
      sheetMount.querySelector('[role="dialog"]') || readerMount.querySelector('[role="dialog"]');
    if (dialog instanceof HTMLElement) {
      const main = dialog.querySelector('main');
      if (main instanceof HTMLElement) return main;
      const heading = dialog.querySelector('h1, h2, [role="heading"]');
      if (heading instanceof HTMLElement) return heading;
      return dialog;
    }
  }
  const activeRoot = onboardingMount.hidden ? streamMount : onboardingMount;
  const main = activeRoot.querySelector('main') || document.querySelector('main');
  return main instanceof HTMLElement ? main : null;
}

document.querySelector('.skip-link')?.addEventListener('click', (e) => {
  const target = skipLinkTargetElement();
  if (!target) return;
  e.preventDefault();
  e.stopPropagation();
  target.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'start' });
});

const DEFAULT_TOPICS = [
  { id: 'indie-tech', label: 'Indie Tech' },
  { id: 'urbanism', label: 'Urbanism' },
  { id: 'personal-essays', label: 'Personal Essays' },
  { id: 'cooking', label: 'Cooking' },
  { id: 'film-music', label: 'Film & Music' },
  { id: 'weird-history', label: 'Weird History' },
  { id: 'design-type', label: 'Design & Type' },
  { id: 'science-nature', label: 'Science & Nature' },
  { id: 'books-lit', label: 'Books & Lit' },
  { id: 'indie-games', label: 'Indie Games' },
  { id: 'photography', label: 'Photography' },
  { id: 'philosophy', label: 'Philosophy' }
];

const LOCAL_STATE_KEY = 'riffle_web_taste_v1';

function createDefaultTaste() {
  return {
    onboardingComplete: false,
    theme: 'light',
    readerPrefs: {
      fontFamily: 'serif',
      fontSize: 'md',
      showCardMeta: true,
      reduceMotion: false
    },
    selectedTopics: ['indie-tech', 'urbanism', 'personal-essays'],
    followedFeedIds: [],
    mutedFeedIds: [],
    likedIds: [],
    savedIds: [],
    importedFeeds: [],
    dials: {
      explorationRatio: 0.25,
      lengthPreference: 'balanced'
    }
  };
}

function normalizeTaste(raw) {
  const base = createDefaultTaste();
  if (!raw || typeof raw !== 'object') return base;
  const exp = Number(raw.dials?.explorationRatio);
  return {
    onboardingComplete: Boolean(raw.onboardingComplete),
    theme: raw.theme === 'dark' ? 'dark' : 'light',
    readerPrefs: {
      fontFamily: ['serif', 'sans', 'mono'].includes(raw.readerPrefs?.fontFamily)
        ? raw.readerPrefs.fontFamily
        : base.readerPrefs.fontFamily,
      fontSize: ['sm', 'md', 'lg'].includes(raw.readerPrefs?.fontSize)
        ? raw.readerPrefs.fontSize
        : base.readerPrefs.fontSize,
      showCardMeta:
        typeof raw.readerPrefs?.showCardMeta === 'boolean'
          ? raw.readerPrefs.showCardMeta
          : base.readerPrefs.showCardMeta,
      reduceMotion:
        typeof raw.readerPrefs?.reduceMotion === 'boolean'
          ? raw.readerPrefs.reduceMotion
          : base.readerPrefs.reduceMotion
    },
    selectedTopics: Array.isArray(raw.selectedTopics) ? raw.selectedTopics : base.selectedTopics,
    followedFeedIds: Array.isArray(raw.followedFeedIds) ? raw.followedFeedIds : [],
    mutedFeedIds: Array.isArray(raw.mutedFeedIds) ? raw.mutedFeedIds : [],
    likedIds: Array.isArray(raw.likedIds) ? raw.likedIds : [],
    savedIds: Array.isArray(raw.savedIds) ? raw.savedIds : [],
    importedFeeds: Array.isArray(raw.importedFeeds) ? raw.importedFeeds : [],
    dials: {
      explorationRatio: Number.isFinite(exp) ? Math.max(0.1, Math.min(0.5, exp)) : base.dials.explorationRatio,
      lengthPreference: ['quick', 'balanced', 'deep'].includes(raw.dials?.lengthPreference)
        ? raw.dials.lengthPreference
        : base.dials.lengthPreference
    }
  };
}

function loadLocalTaste() {
  try {
    const raw = localStorage.getItem(LOCAL_STATE_KEY);
    if (raw) return normalizeTaste(JSON.parse(raw));
  } catch {}
  return normalizeTaste(getCachedTasteFallback());
}

function saveLocalTaste(next) {
  try {
    localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(next));
  } catch {}
}

// Application State
let state = loadLocalTaste();
let tasteRevision = 0;
let topics = [...DEFAULT_TOPICS];
const blogById = new Map();
const articleById = new Map();
const slideCache = new Map();
const failedImageIds = new Set();
const actionTokens = new Map();

let streamMode = 'for-you'; // 'for-you' | 'following'
let scopedBlogId = null;
const blogHistoryStack = [];
const streamCache = {
  'for-you': null,
  following: null
};

let deck = [];
let blogRelatedBlogs = [];
let starterBlogs = [];
let deckLoading = true;
let deckError = '';
let isOffline = false;
let postIndex = 0;
let slideIndex = 0;
let followingPickerOpen = false;

let heroEnteredAt = performance.now();
let heroDwellPausedAt = null;
const sessionEmitted = new Map(); // articleId -> Set(signal)
const dismissedSessionIds = new Set();
const pendingSeenRequests = new Set();
let endOfDeckFetchInFlight = false;

// Auth state
const AUTH_USER_CACHE_KEY = 'riffle_auth_user_v1';
const LAST_USER_ID_KEY = 'riffle_last_user_id_v1';
let authState = { checked: false, needsSetup: false, setupTokenRequired: false, user: null };
let authView = null; // 'setup' | 'login' | null
let authError = '';
let authBusy = false;

function isAuthenticatedStreamActive() {
  return !authView && Boolean(authState.user) && state.onboardingComplete;
}

function readLastUserId() {
  try {
    return localStorage.getItem(LAST_USER_ID_KEY) || '';
  } catch {
    return '';
  }
}

function writeLastUserId(userId) {
  try {
    if (userId) localStorage.setItem(LAST_USER_ID_KEY, String(userId));
    else localStorage.removeItem(LAST_USER_ID_KEY);
  } catch {}
}

function stopSessionTimers() {
  stopFirstBootPolling();
  stopStatusPolling();
  clearTimeout(backfillPollTimer);
  backfillPollTimer = null;
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = null;
  clearTimeout(selectionCheckTimer);
  selectionCheckTimer = null;
  clearTimeout(readerPositionSaveTimer);
  readerPositionSaveTimer = null;
  clearTimeout(upcomingPreloadTimer);
  upcomingPreloadTimer = null;
  clearTimeout(toastTimer);
  toastTimer = null;
  if (toastRegion) toastRegion.innerHTML = '';
  undoHandler = null;
}

function clearInMemorySessionState() {
  stopSessionTimers();
  state = normalizeTaste(createDefaultTaste());
  tasteRevision += 1;
  topics = [...DEFAULT_TOPICS];
  deck = [];
  postIndex = 0;
  slideIndex = 0;
  blogHistoryStack.length = 0;
  streamCache['for-you'] = null;
  streamCache.following = null;
  blogRelatedBlogs = [];
  starterBlogs = [];
  deckLoading = false;
  deckError = '';
  articleById.clear();
  blogById.clear();
  slideCache.clear();
  failedImageIds.clear();
  actionTokens.clear();
  preloadedImages.clear();
  sessionEmitted.clear();
  dismissedSessionIds.clear();
  pendingSeenRequests.clear();
  readerState = null;
  readerLightbox = null;
  aaPopoverOpen = false;
  readerMoreOpen = false;
  readerHighlights = [];
  readerHighlightsError = '';
  pendingHighlightSelection = null;
  savedItemsList = [];
  savedHighlights = [];
  likedItemsList = [];
  historyItemsList = [];
  syncStatus = { status: 'idle', cachedDeckCount: 0, lastCompletedAt: null, activeJob: null };
  refreshInProgress = false;
  refreshStartedAt = 0;
  pollObservedSyncing = false;
  pendingRefreshDeckReload = false;
  savedShelfOpen = false;
  tuneDrawerOpen = false;
  settingsOpen = false;
  profileOpen = false;
  publicProfileUsername = null;
  publicProfileData = null;
  moreSheetArticleId = null;
  searchOpen = false;
  browseOpen = false;
  packId = null;
  packData = null;
  discoveryDeckOpen = false;
  discoveryDeckItems = [];
  discoveryDeckIndex = 0;
  moreBlogId = null;
  creatorFeedId = null;
  accountOpen = false;
  discoveryDeckControls = loadDiscoveryDeckControls();
}

// Overlays
let readerState = null; // { articleId, resumeAnchorId, loading, restoreRatio, restored }
const READER_POSITIONS_KEY = 'riffle_reader_positions_v1';
const READER_POSITIONS_MAX = 200;
let readerPositionSaveTimer = null;
let aaPopoverOpen = false;
let readerMoreOpen = false;
let readerLightbox = null; // { src, alt, caption, returnFocus }
let savedShelfOpen = false;
let savedFilter = 'all';
let savedQuery = '';
let savedView = 'articles'; // 'articles' | 'highlights' | 'liked' | 'continue' | 'history'
let savedItemsList = [];
let savedHighlights = [];
let savedHighlightsLoading = false;
let savedHighlightsError = '';
let likedItemsList = [];
let likedLoading = false;
let likedError = '';
let historyItemsList = [];
let historyLoading = false;
let historyError = '';
let continueLoading = false;
let savedLoading = false;
let savedError = '';
let creatorFeedId = null;
let creatorProfile = null;
let creatorRelatedBlogs = [];
let creatorArchive = [];
let creatorArchiveCursor = null;
let creatorProfileError = '';
let creatorArchiveLoading = false;
let creatorArchiveError = '';
let creatorProfileToken = 0;
let creatorTab = 'latest';
let moreBlogId = null;
let moreBlogProfile = null;
let moreBlogArticles = [];
let moreBlogRelated = [];
let moreBlogLoading = false;
let moreBlogError = '';
let moreBlogToken = 0;
let discoveryData = null;
let discoveryLoading = false;
let discoveryError = '';
let discoveryToken = 0;
let hubReaders = [];
let hubReadersLoaded = false;
let hubReadersLoading = false;
let hubReadersError = '';
let hubReadersToken = 0;
let packId = null;
let packData = null;
let packLoading = false;
let packError = '';
let packErrorStatus = 0;
let packFollowBusy = false;
let packToken = 0;
let discoveryDeckOpen = false;
let discoveryDeckItems = [];
let discoveryDeckIndex = 0;
let discoveryDeckDate = '';
let discoveryDeckLoading = false;
let discoveryDeckError = '';
let discoveryDeckBusy = false;
let discoveryDeckToken = 0;
const DISCOVERY_DECK_CONTROLS_KEY = 'riffle_discovery_deck_controls_v1';
let discoveryDeckControls = loadDiscoveryDeckControls();
let blogDeckCursor = null;
let blogDeckLoadingMore = false;
let tuneFeeds = [];
let tuneAllFeeds = [];
let tuneFeedsLoading = false;
let tuneFeedsError = '';
let settingsOpen = false;
let settingsSection = 'reading';
let profileOpen = false;
let profileTab = 'articles';
let profileEditing = false;
let profileShareBusy = false;
let profileShareUrl = '';
let publicProfileUsername = null;
let publicProfileData = null;
let publicProfileLoading = false;
let publicProfileError = '';
let publicProfileErrorStatus = 0;
let publicProfileTab = 'saved';
let publicProfileToken = 0;
let publicProfileFollowBusy = false;
let discoverCandidates = [];
let discoverCandidateIndex = 0;
let discoverSiteUrl = '';
let backfillRunsByFeed = new Map();
let backfillTrackedFeedIds = new Set();
let backfillPollTimer = null;
let backfillRunsToken = 0;
let tuneUsers = [];
let tuneUsersLoading = false;
let tuneUsersError = '';
let accountAdminMessage = '';
let accountAdminMessageKind = 'status';
let passwordChangeMessage = '';
let passwordChangeMessageKind = 'status';
let readerHighlights = [];
let readerHighlightsError = '';
let readerHighlightsOffline = false;
let readerHighlightsToken = 0;
let readerNoteEditingId = null;
let highlightNoteSaving = false;
let pendingHighlightSelection = null;
let highlightSaving = false;
let selectionCheckTimer = null;
let tuneDrawerOpen = false;
let moreSheetArticleId = null;
let searchOpen = false;
let searchQuery = '';
let searchResults = [];
let searchArticleOffset = 0;
let searchBlogResults = [];
let searchBlogsError = '';
let searchLoading = false;
let searchLoadingMore = false;
let searchHasMore = false;
let searchOffline = false;
let searchError = '';
let searchDebounceTimer = null;
let searchRequestToken = 0;
let searchArticleAppendToken = 0;
let searchBlogAppendToken = 0;
let searchBlogsHasMore = false;
let searchBlogsLoadingMore = false;
let browseOpen = false;
let accountOpen = false;
let browseFeeds = [];
let browseFeedsLoading = false;
let browseFeedsError = '';
let browseLoaded = false;
let browseQuery = '';
let browseTopic = 'all';
let browseToken = 0;
let readerHeadings = [];

// Status & Refresh Polling
let syncStatus = {
  status: 'idle',
  cachedDeckCount: 0,
  lastCompletedAt: null,
  activeJob: null
};
let statusPollTimer = null;
let firstBootPollTimer = null;
let firstBootStartedAt = performance.now();
let firstBootLastCheckedCompleted = -1;
let firstBootPollCount = 0;
let refreshInProgress = false;
let refreshStartedAt = 0;
let pollObservedSyncing = false;
let pendingRefreshDeckReload = false;
let tuneOpenToken = 0;
let deckLoadToken = 0;
let tuneFeedsToken = 0;
let tuneUsersToken = 0;
let savedShelfToken = 0;
let highlightsShelfToken = 0;
let likedShelfToken = 0;
let continueShelfToken = 0;
let historyShelfToken = 0;
let statusPollToken = 0;

const INSECURE_NOTICE_KEY = 'riffle_insecure_notice_dismissed_v1';
let insecureNoticeDismissed = (() => {
  try {
    return localStorage.getItem(INSECURE_NOTICE_KEY) === '1';
  } catch {
    return false;
  }
})();

function renderInsecureNoticeHtml() {
  if (
    typeof window === 'undefined' ||
    window.isSecureContext ||
    location.protocol === 'https:' ||
    insecureNoticeDismissed
  ) {
    return '';
  }
  return `
    <div class="insecure-notice" role="status">
      <span>Offline install needs HTTPS — open Riffle via Tailscale or a secure proxy to enable offline caching.</span>
      <button type="button" class="btn-link" data-action="dismiss-insecure-notice">Dismiss</button>
    </div>
  `;
}
let toastTimer = null;
let undoHandler = null;
let lastFocusedEl = null;
let lastFocusedDescriptor = null;
let pendingAnim = null;
let ignoreNextHistoryPopstate = false;
let suppressHistoryBackOnClose = false;
let skipDirtyFieldRestoreOnce = false;

function esc(str = '') {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isPrivateHostName(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    (host.includes(':') &&
      (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')))
  ) {
    return true;
  }
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part))) {
    const [a, b] = parts.map(Number);
    if ([a, b].some((part) => part > 255)) return false;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return false;
}

function safeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (isPrivateHostName(parsed.hostname)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function safeMediaUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:image/')) return trimmed;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.startsWith('/\\')) return trimmed;
  return safeHttpUrl(trimmed) || '';
}

function proxiedMediaUrl(raw) {
  const safe = safeMediaUrl(raw);
  if (!safe) return '';
  if (safe.startsWith('data:image/') || safe.startsWith('/')) return safe;
  try {
    const parsed = new URL(safe);
    if (parsed.origin === location.origin) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch {}
  return `/api/image?url=${encodeURIComponent(safe)}`;
}

function decodeHtmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(Number(dec));
      } catch {
        return '';
      }
    });
}

function htmlContainsImageUrl(html, url) {
  if (!html || !url) return false;
  const target = decodeHtmlEntities(String(url).trim());
  if (!target) return false;
  let targetNorm = target;
  try {
    targetNorm = new URL(target, location.href).href;
  } catch {}
  const imgRegex = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
  let match;
  while ((match = imgRegex.exec(html))) {
    const rawSrc = match[1] ?? match[2] ?? match[3] ?? '';
    const decoded = decodeHtmlEntities(rawSrc).trim();
    if (!decoded) continue;
    if (decoded === target || decoded === targetNorm) return true;
    try {
      if (new URL(decoded, location.href).href === targetNorm) return true;
    } catch {}
  }
  return false;
}

function prefersReducedMotion() {
  if (state?.readerPrefs?.reduceMotion) return true;
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function scrollBehavior() {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}

function safeAccentHex(raw, fallback = 'var(--accent)') {
  if (typeof raw !== 'string') return fallback;
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(raw.trim()) ? raw.trim() : fallback;
}

function languageDirection(lang) {
  const base = String(lang || '').trim().toLowerCase().split('-')[0];
  return ['ar', 'fa', 'he', 'ur', 'ps', 'sd', 'yi', 'dv', 'ku', 'ckb'].includes(base)
    ? 'rtl'
    : 'ltr';
}

async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function moreDotsIcon(size = 17) {
  return `<svg class="ui-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>`;
}

function announce(msg) {
  if (!srAnnouncer) return;
  srAnnouncer.textContent = '';
  requestAnimationFrame(() => {
    srAnnouncer.textContent = msg;
  });
}

function showToast(msg, { undoLabel = null, onUndo = null, sticky = false } = {}) {
  clearTimeout(toastTimer);
  toastTimer = null;
  undoHandler = onUndo;
  toastRegion.setAttribute('role', 'status');
  toastRegion.innerHTML = `
    <div class="toast-pill">
      <span>${esc(msg)}</span>
      ${undoLabel ? `<button type="button" class="toast-undo-btn" data-action="toast-undo">${esc(undoLabel)}</button>` : ''}
    </div>
  `;
  if (sticky) return;
  toastTimer = setTimeout(() => {
    toastRegion.innerHTML = '';
    undoHandler = null;
  }, undoLabel ? 4200 : 2400);
}

function registerBlog(blog) {
  if (!blog || !blog.id) return;
  const existing = blogById.get(blog.id);
  blogById.set(blog.id, existing ? { ...existing, ...blog } : blog);
}

function registerArticle(article) {
  if (!article || !article.id) return;
  if (article.blog) registerBlog(article.blog);
  const existing = articleById.get(article.id);
  const merged = existing ? { ...existing, ...article } : article;
  articleById.set(article.id, merged);
}

function resolveBlogForArticle(article) {
  if (!article) return null;
  const fromMap = blogById.get(article.feedId);
  if (fromMap) return fromMap;
  if (article.blog) {
    registerBlog(article.blog);
    return article.blog;
  }
  return {
    id: article.feedId || 'unknown',
    title: article.feedTitle || article.domain || 'Independent Blog',
    domain: article.feedDomain || article.domain || 'blog',
    author: article.author || '',
    bio: '',
    accentLight: '#A33E1E',
    accentDark: '#E68A65',
    typographyStyle: 'editorial',
    blogrollIds: []
  };
}

let measuredSlideBudget = null;
let measuredSlideWidth = null;
let measuredSlideBudgetKey = '';

function slideBudgetCacheKey() {
  const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
  const vw = typeof window !== 'undefined' ? window.innerWidth || 420 : 420;
  const fontSize = state.readerPrefs?.fontSize || 'md';
  return `${Math.round(vw)}x${Math.round(vh)}:${fontSize}`;
}

function getCachedSlideLayout() {
  if (measuredSlideBudgetKey !== slideBudgetCacheKey()) return null;
  if (!measuredSlideBudget || !measuredSlideWidth) return null;
  return { budget: measuredSlideBudget, width: measuredSlideWidth };
}

const MAX_CAROUSEL_CONTENT_SLIDES = 12;

function paginateBlocksToContentSlides(blocks, options) {
  return paginateArticle({ blocks: Array.isArray(blocks) ? blocks : [] }, options).filter(
    (slide) => slide && slide.kind === 'content'
  );
}

function buildServerTrailerSlides(card, options) {
  if (!card || !Array.isArray(card.slides) || card.slides.length === 0) return null;
  const handoffSource = card.slides.find((slide) => slide && slide.kind === 'reader-handoff');
  if (!handoffSource) return null;
  if (card.carouselMode && card.carouselMode !== 'highlight-trailer') return null;
  const content = [];
  for (const slide of card.slides) {
    if (!slide || slide.kind !== 'content') continue;
    content.push(...paginateBlocksToContentSlides(slide.blocks, options));
  }
  if (content.length === 0) return null;
  const bounded = content.slice(0, MAX_CAROUSEL_CONTENT_SLIDES);
  return [
    ...bounded,
    {
      index: bounded.length + 1,
      kind: 'reader-handoff',
      resumeAnchorId: handoffSource.resumeAnchorId || 'resume-anchor',
      remainingMinutes: Number(handoffSource.remainingMinutes) || 4,
      blocks: []
    }
  ];
}

function pickClientPreviewBlocks(card) {
  const blocks = Array.isArray(card?.blocks) ? card.blocks : [];
  if (blocks.length === 0) return [];
  const substantive = (block) => {
    if (!block || typeof block !== 'object') return false;
    if (block.type === 'paragraph' || block.type === 'blockquote') {
      return String(block.text || '').trim().length >= 60;
    }
    if (block.type === 'code') return String(block.code || '').trim().length >= 40;
    if (block.type === 'list') {
      return Array.isArray(block.items) && block.items.join(' ').trim().length >= 60;
    }
    return false;
  };
  const candidates = blocks
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => substantive(block));
  if (candidates.length === 0) return [];
  const scoreOf = ({ block }) =>
    (Number(block.highlightScore) || 0) + (block.type === 'blockquote' ? 0.12 : 0);
  const ranked = [...candidates].sort((a, b) => {
    const diff = scoreOf(b) - scoreOf(a);
    return diff !== 0 ? diff : a.index - b.index;
  });
  const picked = [];
  const opener = candidates.find(
    ({ block }) => block.type === 'paragraph' || block.type === 'blockquote'
  );
  if (opener) picked.push(opener);
  for (const entry of ranked) {
    if (picked.length >= 3) break;
    if (!picked.includes(entry)) picked.push(entry);
  }
  picked.sort((a, b) => a.index - b.index);
  return picked.map(({ block }) => block);
}

function buildClientPreviewSlides(card, options) {
  const blocks = pickClientPreviewBlocks(card);
  if (blocks.length === 0) return null;
  const content = [];
  for (const block of blocks) {
    content.push(...paginateBlocksToContentSlides([block], options));
  }
  if (content.length === 0) return null;
  const bounded = content.slice(0, MAX_CAROUSEL_CONTENT_SLIDES);
  const mins = Number(card.estimatedReadMinutes) || 1;
  return [
    ...bounded,
    {
      index: bounded.length + 1,
      kind: 'reader-handoff',
      resumeAnchorId: null,
      remainingMinutes: Math.max(1, mins - 1),
      blocks: []
    }
  ];
}

function getSlidesForCard(card, layout = null) {
  if (!card) return [];
  const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
  const vw = typeof window !== 'undefined' ? window.innerWidth || 420 : 420;
  const fontSize = state.readerPrefs?.fontSize || 'md';
  const budget =
    Number.isFinite(Number(layout?.budget)) && Number(layout.budget) > 0
      ? Math.round(Number(layout.budget))
      : null;
  const width =
    Number.isFinite(Number(layout?.width)) && Number(layout.width) > 0
      ? Math.round(Number(layout.width))
      : null;
  const serverSlidesCount = Array.isArray(card.slides) ? card.slides.length : 0;
  const key = `${card.id}:${Math.round(vw)}x${Math.round(vh)}:${fontSize}:${card.carouselMode || 'complete'}:${card.blocks?.length || 0}:${serverSlidesCount}:${budget ?? 'auto'}:${width ?? 'auto'}`;
  if (slideCache.has(key)) return slideCache.get(key);
  const options = {
    viewportHeight: vh,
    viewportWidth: vw,
    fontSize,
    contentBudget: budget,
    contentWidth: width
  };
  let slides = buildServerTrailerSlides(card, options);
  if (!slides) {
    slides = paginateArticle(card, options);
    const contentCount = slides.filter((slide) => slide && slide.kind === 'content').length;
    if (contentCount > MAX_CAROUSEL_CONTENT_SLIDES) {
      const preview = buildClientPreviewSlides(card, options);
      if (preview) slides = preview;
    }
  }
  slideCache.set(key, slides);
  return slides;
}

function measureSlideContentBudget() {
  const stageEl = document.getElementById('card-stage');
  const content = stageEl?.querySelector('.slide-panel:not(.slide-panel-hero) .carousel-content');
  if (!stageEl || !content) return null;
  const prevSlide = stageEl.getAttribute('data-slide');
  const prevCompact = stageEl.style.getPropertyValue('--header-compact');
  stageEl.classList.add('is-measuring');
  stageEl.style.setProperty('--header-compact', '1');
  if (prevSlide === '0') stageEl.setAttribute('data-slide', '1');
  const style = getComputedStyle(content);
  const paddingTop = parseFloat(style.paddingTop) || 0;
  const paddingBottom = parseFloat(style.paddingBottom) || 0;
  const paddingLeft = parseFloat(style.paddingLeft) || 0;
  const paddingRight = parseFloat(style.paddingRight) || 0;
  const height = content.clientHeight;
  const width = content.clientWidth - paddingLeft - paddingRight;
  if (prevSlide != null) stageEl.setAttribute('data-slide', prevSlide);
  if (prevCompact) stageEl.style.setProperty('--header-compact', prevCompact);
  else stageEl.style.removeProperty('--header-compact');
  stageEl.classList.remove('is-measuring');
  if (!height || height < 100 || width < 100) return null;
  // Keep a small safety margin because paginator estimates font metrics before paint.
  return {
    budget: Math.max(140, Math.round((height - paddingTop - paddingBottom) * 0.92)),
    width: Math.max(180, Math.round(width))
  };
}

function calibrateSlideLayout(card) {
  if (!card || authView || isModalOpen()) return;
  if (currentCard()?.id !== card.id) return;
  const measured = measureSlideContentBudget();
  if (!measured) return;
  const key = slideBudgetCacheKey();
  if (
    measuredSlideBudgetKey === key &&
    measuredSlideBudget === measured.budget &&
    measuredSlideWidth === measured.width
  ) {
    return;
  }
  measuredSlideBudget = measured.budget;
  measuredSlideWidth = measured.width;
  measuredSlideBudgetKey = key;
  renderStream();
}

function totalSlidesFor(card) {
  return 1 + getSlidesForCard(card, getCachedSlideLayout()).length;
}

function slideContentPageNumber(slides, idx) {
  if (!Array.isArray(slides) || idx <= 0) return 0;
  return slides
    .slice(0, idx)
    .filter((slide) => slide && slide.kind === 'content').length;
}

function folioCounterLabel(slides, idx) {
  const totalSlides = (Array.isArray(slides) ? slides.length : 0) + 1;
  if (idx <= 0) return `COVER · 01/${String(totalSlides).padStart(2, '0')}`;
  const slide = slides[idx - 1];
  if (slide?.kind === 'outtro') return 'FINISHED';
  if (slide?.kind === 'reader-handoff') return 'CONTINUE';
  const total = Math.max(
    1,
    slides.filter((item) => item && item.kind === 'content').length
  );
  return `PAGE ${Math.max(1, slideContentPageNumber(slides, idx))} OF ${total}`;
}

function slideAriaLabel(slides, idx) {
  if (idx <= 0) return 'Cover page';
  const slide = Array.isArray(slides) ? slides[idx - 1] : null;
  if (slide?.kind === 'outtro') return 'Finished page';
  if (slide?.kind === 'reader-handoff') return 'Continue reading page';
  const total = Math.max(
    1,
    (Array.isArray(slides) ? slides : []).filter((item) => item && item.kind === 'content').length
  );
  return `Page ${Math.max(1, slideContentPageNumber(slides, idx))} of ${total}`;
}

function isStarterFollowVisible() {
  if (scopedBlogId || streamMode !== 'following') return false;
  return followingPickerOpen || state.followedFeedIds.length === 0;
}

function hasBlogrollCard() {
  return Boolean(scopedBlogId && deck.length > 0 && blogRelatedBlogs.length > 0);
}

function isOnBlogrollCard() {
  return Boolean(scopedBlogId && hasBlogrollCard() && postIndex >= deck.length);
}

function maxPostIndex() {
  if (scopedBlogId) {
    return hasBlogrollCard() ? deck.length : Math.max(0, deck.length - 1);
  }
  return Math.max(0, deck.length - 1);
}

function currentCard() {
  if (isStarterFollowVisible() || isOnBlogrollCard()) return null;
  return deck[postIndex] || null;
}

function formatAge(publishedAt) {
  const ts = Date.parse(publishedAt || '');
  if (!Number.isFinite(ts)) return 'recently';
  const days = Math.max(0, Math.floor((Date.now() - ts) / 86400000));
  if (days === 0) return 'today';
  if (days === 1) return '1 day ago';
  if (days < 14) return `${days} days ago`;
  if (days < 45) return `${Math.round(days / 7)} weeks ago`;
  if (days < 365) {
    const months = Math.max(1, Math.min(11, Math.round(days / 30)));
    return `${months} ${months === 1 ? 'month' : 'months'} ago`;
  }
  const years = Math.max(1, Math.round(days / 365));
  return `${years} ${years === 1 ? 'year' : 'years'} ago`;
}

function formatRelativeTime(iso) {
  const ts = Date.parse(iso || '');
  if (!Number.isFinite(ts)) return 'just now';
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (diffMin < 1) return 'just now';
  if (diffMin === 1) return '1 min ago';
  if (diffMin < 60) return `${diffMin} min ago`;
  const diffHours = Math.round(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.round(diffMin / 1440);
  if (diffDays < 30) return `${diffDays}d ago`;
  const diffMonths = Math.round(diffDays / 30);
  if (diffMonths < 12) return `${diffMonths}mo ago`;
  return `${Math.round(diffDays / 365)}y ago`;
}

function countLabel(count, singular, plural = `${singular}s`) {
  const value = Number(count) || 0;
  return `${value} ${value === 1 ? singular : plural}`;
}

function formatCompactRelativeTime(iso) {
  const ts = Date.parse(iso || '');
  if (!Number.isFinite(ts)) return 'just now';
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  if (diffMin < 1440) return `${Math.round(diffMin / 60)}h ago`;
  return `${Math.round(diffMin / 1440)}d ago`;
}

function formatTopSyncText() {
  if (refreshInProgress || isStatusSyncing(syncStatus)) return 'Syncing…';
  if (syncStatus?.status === 'offline' || syncStatus?.offline || isOffline) return 'Offline';
  const lastAt = syncStatus?.lastCompletedAt || syncStatus?.lastRefreshedAt;
  return lastAt ? `Synced ${formatCompactRelativeTime(lastAt)}` : 'Synced';
}

function topicLabelFor(card, blog) {
  const candidateIds = [
    ...(Array.isArray(card?.topics) ? card.topics : []),
    ...(Array.isArray(blog?.topics) ? blog.topics : [])
  ];
  if (candidateIds.length === 0) return '';
  const topicMap = new Map((topics || []).map((t) => [t.id, t.label]));
  for (const id of candidateIds) {
    if (topicMap.has(id)) return topicMap.get(id);
  }
  return '';
}

function heroKickerText(card, blog) {
  const mins = Number(card?.estimatedReadMinutes) || 1;
  const topic = topicLabelFor(card, blog);
  return topic ? `${topic} · ${mins} min read` : `${mins} min read`;
}

function patchTopSyncPill() {
  const syncing = refreshInProgress || isStatusSyncing(syncStatus);
  const offline = Boolean(syncStatus?.offline || syncStatus?.status === 'offline' || isOffline);
  document.querySelectorAll('.top-sync-pill').forEach((pill) => {
    const dot = pill.querySelector('.status-dot');
    const textEl = pill.querySelector('[data-top-sync-text]');
    if (dot) {
      dot.classList.toggle('is-syncing', syncing);
      dot.classList.toggle('is-offline', !syncing && offline);
    }
    if (textEl) textEl.textContent = formatTopSyncText();
  });
}

function applyThemeAndReaderVars() {
  const html = document.documentElement;
  html.setAttribute('data-theme', state.theme === 'dark' ? 'dark' : 'light');

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', state.theme === 'dark' ? '#17130F' : '#F4EEE3');
  }

  const fontMap = {
    serif: 'var(--font-serif)',
    sans: 'var(--font-sans)',
    mono: 'var(--font-mono)'
  };
  const sizeMap = { sm: '0.96rem', md: '1.0625rem', lg: '1.18rem' };
  html.style.setProperty('--reader-font', fontMap[state.readerPrefs.fontFamily] || 'var(--font-serif)');
  html.style.setProperty('--reader-size', sizeMap[state.readerPrefs.fontSize] || '1.0625rem');
  html.setAttribute('data-reduce-motion', state.readerPrefs.reduceMotion ? 'true' : 'false');
}

function persistTastePatch(patch, { localOnly = false } = {}) {
  state = normalizeTaste({ ...state, ...patch });
  tasteRevision += 1;
  saveLocalTaste(state);
  applyThemeAndReaderVars();
  if (localOnly) return Promise.resolve({ ok: true });
  return putTaste(patch)
    .then(() => ({ ok: true }))
    .catch((err) => ({ ok: false, err }));
}

function emitSignalOnce(article, signal, meta = null) {
  if (!article) return;
  let set = sessionEmitted.get(article.id);
  if (!set) {
    set = new Set();
    sessionEmitted.set(article.id, set);
  }
  if (set.has(signal)) return;
  set.add(signal);
  postEvent({ articleId: article.id, feedId: article.feedId, signal, meta }).catch(() => {});
}

function isModalOpen() {
  return Boolean(
    readerState ||
      savedShelfOpen ||
      creatorFeedId ||
      tuneDrawerOpen ||
      settingsOpen ||
      profileOpen ||
      publicProfileUsername ||
      moreSheetArticleId ||
      searchOpen ||
      browseOpen ||
      packId ||
      discoveryDeckOpen ||
      moreBlogId ||
      accountOpen
  );
}

function loadDiscoveryDeckControls() {
  try {
    const raw = localStorage.getItem(DISCOVERY_DECK_CONTROLS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object') {
      return {
        includeNew: parsed.includeNew !== false,
        boostIndependent: parsed.boostIndependent !== false,
        topicsOnly: Boolean(parsed.topicsOnly)
      };
    }
  } catch {}
  return { includeNew: true, boostIndependent: true, topicsOnly: false };
}

function saveDiscoveryDeckControls() {
  try {
    localStorage.setItem(DISCOVERY_DECK_CONTROLS_KEY, JSON.stringify(discoveryDeckControls));
  } catch {}
}

function pauseDwell() {
  if (!heroDwellPausedAt) heroDwellPausedAt = performance.now();
}

function resumeDwell() {
  if (heroDwellPausedAt) {
    heroEnteredAt += performance.now() - heroDwellPausedAt;
    heroDwellPausedAt = null;
  }
}

function hasSheetOverlayOpen() {
  return Boolean(
    savedShelfOpen ||
      creatorFeedId ||
      tuneDrawerOpen ||
      settingsOpen ||
      profileOpen ||
      publicProfileUsername ||
      moreSheetArticleId ||
      searchOpen ||
      browseOpen ||
      packId ||
      discoveryDeckOpen ||
      moreBlogId ||
      accountOpen
  );
}

function syncBackgroundInert() {
  const modalActive = isModalOpen();
  const sheetOverlay = hasSheetOverlayOpen();
  if (streamMount) {
    streamMount.inert = modalActive;
    streamMount.setAttribute('aria-hidden', modalActive ? 'true' : 'false');
  }
  if (readerMount) {
    // Reader stays interactive when it is the top overlay; a sheet opened above it
    // (or a lightbox, handled by patchReaderLightbox) makes the reader background inert.
    const readerHasContent = Boolean(readerState);
    readerMount.inert = readerHasContent && sheetOverlay;
    if (readerHasContent && sheetOverlay) readerMount.setAttribute('aria-hidden', 'true');
    else readerMount.removeAttribute('aria-hidden');
  }
  if (sheetMount) {
    // The active sheet overlay must never be inert.
    sheetMount.inert = false;
    sheetMount.removeAttribute('aria-hidden');
  }
  if (modalActive) pauseDwell();
  else resumeDwell();
}

const FOCUS_CONTAINER_SELECTORS = [
  '.sheet-panel',
  '.reader-header',
  '.reader-article',
  '.aa-popover',
  '.top-chrome',
  '.stream-topics-row',
  '.starter-follow-card',
  '.blogroll-card',
  '.outtro-box',
  '.handoff-box',
  '.slide-panel',
  '.hero-body',
  '.card-blog-row',
  '.card-dock',
  '.tune-box',
  '.list-row',
  '.discovery-card-footer',
  '.onboarding-card'
];

const FOCUS_ID_ATTRS = [
  'data-action',
  'data-value',
  'data-topic-id',
  'data-blog-id',
  'data-article-id',
  'data-mode',
  'id',
  'aria-label'
];

const OVERLAY_HISTORY_LAYERS = new Set([
  'reader',
  'saved',
  'tune',
  'settings',
  'profile',
  'public-profile',
  'more',
  'more-blog',
  'search',
  'creator',
  'browse',
  'pack',
  'deck',
  'account'
]);
const DISCOVERY_HISTORY_LAYERS = new Set(['browse', 'pack', 'deck']);

function describeFocusContainer(el) {
  for (const selector of FOCUS_CONTAINER_SELECTORS) {
    const container = el.closest(selector);
    if (!container) continue;
    if (selector === '.slide-panel' && container.getAttribute('data-slide-index') != null) {
      return `.slide-panel[data-slide-index="${container.getAttribute('data-slide-index')}"]`;
    }
    return selector;
  }
  return null;
}

function captureFocusDescriptor() {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement) || el === document.body) return null;
  const rootEl = el.closest('#overlay-reader, #overlay-sheet, #view-onboarding, #view-stream');
  if (!rootEl || !rootEl.id) return null;
  const attrs = {};
  for (const attr of FOCUS_ID_ATTRS) {
    const value = el.getAttribute(attr);
    if (value != null && value !== '') attrs[attr] = value;
  }
  if (Object.keys(attrs).length === 0) return null;
  return { rootId: rootEl.id, container: describeFocusContainer(el), attrs };
}

function focusAttrSelector(attrs) {
  return Object.entries(attrs)
    .map(([key, value]) => {
      const escaped =
        typeof CSS !== 'undefined' && CSS.escape
          ? CSS.escape(value)
          : String(value).replace(/["\\]/g, '\\$&');
      return `[${key}="${escaped}"]`;
    })
    .join('');
}

function restoreFocusDescriptor(desc) {
  if (!desc) return false;
  const root = document.getElementById(desc.rootId);
  if (!root) return false;
  const selector = focusAttrSelector(desc.attrs);
  let target = null;
  if (desc.container) {
    try {
      target = root.querySelector(`${desc.container} ${selector}`);
    } catch {
      target = null;
    }
  }
  if (!target) {
    try {
      target = root.querySelector(selector);
    } catch {
      target = null;
    }
  }
  if (
    target instanceof HTMLElement &&
    !target.disabled &&
    (target.offsetParent !== null ||
      target.getClientRects().length > 0 ||
      target === document.activeElement)
  ) {
    target.focus({ preventScroll: true });
    return true;
  }
  return false;
}

function layerForOpenModal() {
  if (searchOpen) return 'search';
  if (moreSheetArticleId) return 'more';
  if (moreBlogId) return 'more-blog';
  if (savedShelfOpen) return 'saved';
  if (tuneDrawerOpen) return 'tune';
  if (settingsOpen) return 'settings';
  if (profileOpen) return 'profile';
  if (publicProfileUsername) return 'public-profile';
  if (packId) return 'pack';
  if (discoveryDeckOpen) return 'deck';
  if (browseOpen) return 'browse';
  if (accountOpen) return 'account';
  if (creatorFeedId) return 'creator';
  if (readerState) return 'reader';
  return null;
}

function currentHistoryLayer() {
  const st = history.state;
  return st && typeof st.riffleLayer === 'string' ? st.riffleLayer : 'base';
}

function canonicalUrlForHistoryLayer(layer) {
  if (layer === 'reader' && readerState?.articleId) {
    return `/articles/${encodeURIComponent(readerState.articleId)}`;
  }
  if (layer === 'settings') return '/settings';
  if (layer === 'profile') return '/profile';
  if (layer === 'public-profile' && publicProfileUsername) {
    return `/u/${encodeURIComponent(publicProfileUsername)}`;
  }
  if (layer === 'saved') return savedViewRoute(savedView);
  if (layer === 'creator' && creatorFeedId) {
    return `/feeds/${encodeURIComponent(creatorFeedId)}`;
  }
  if (layer === 'more-blog' && moreBlogId) {
    return `/feeds/${encodeURIComponent(moreBlogId)}`;
  }
  if (layer === 'browse') return '/browse';
  if (layer === 'pack' && packId) return `/browse/packs/${encodeURIComponent(packId)}`;
  if (layer === 'deck') return '/browse/deck';
  if (layer === 'blog' && scopedBlogId) {
    return `/feeds/${encodeURIComponent(scopedBlogId)}?stream=1`;
  }
  return null;
}

function pushOrReplaceUiLayer(layer, url = null, { replace = false, from = null } = {}) {
  try {
    const cur = currentHistoryLayer();
    const nextUrl = url || '';
    const targetUrl = nextUrl || location.href;
    if (replace) {
      const payload = { riffleLayer: layer, ...(from ? { riffleFrom: from } : {}) };
      history.replaceState(payload, '', targetUrl);
      return;
    }
    if (DISCOVERY_HISTORY_LAYERS.has(layer)) {
      if (cur === layer) {
        const payload = { riffleLayer: layer, ...(from ? { riffleFrom: from } : {}) };
        history.replaceState(payload, '', targetUrl);
      } else {
        const payload = { riffleLayer: layer, ...(from ? { riffleFrom: from } : {}) };
        history.pushState(payload, '', targetUrl);
      }
      return;
    }
    const payload = { riffleLayer: layer };
    if (OVERLAY_HISTORY_LAYERS.has(layer)) {
      if (DISCOVERY_HISTORY_LAYERS.has(cur)) {
        payload.riffleUnder = cur;
        history.pushState(payload, '', targetUrl);
      } else if (
        layer === 'reader' &&
        ['saved', 'profile', 'public-profile', 'creator'].includes(cur)
      ) {
        payload.riffleUnder = cur;
        history.pushState(payload, '', targetUrl);
      } else if (OVERLAY_HISTORY_LAYERS.has(cur)) {
        if (history.state?.riffleUnder) payload.riffleUnder = history.state.riffleUnder;
        history.replaceState(payload, '', targetUrl);
      } else if (cur === layer) {
        history.replaceState(payload, '', targetUrl);
      } else {
        history.pushState(payload, '', targetUrl);
      }
    } else if (layer === 'blog') {
      if (OVERLAY_HISTORY_LAYERS.has(cur)) history.replaceState(payload, '', targetUrl);
      else history.pushState(payload, '', targetUrl);
    }
  } catch {}
}

function updateLayerUrl(url) {
  try {
    const st = history.state && typeof history.state === 'object' ? history.state : null;
    const payload = st || { riffleLayer: currentHistoryLayer() };
    history.replaceState(payload, '', url);
  } catch {}
}

function syncDocumentTitle() {
  let title = 'Riffle';
  if (moreBlogId) {
    title = `${blogById.get(moreBlogId)?.title || 'Blog'} · More from blog · Riffle`;
  } else if (creatorFeedId) {
    title = creatorProfile?.title ? `${creatorProfile.title} · Riffle` : 'Creator · Riffle';
  } else if (readerState) {
    const article = articleById.get(readerState.articleId);
    title = article?.title ? `${article.title} · Riffle` : 'Reader · Riffle';
  } else if (packId) {
    title = `${packData?.pack?.title || 'Pack'} · Discover · Riffle`;
  } else if (discoveryDeckOpen) {
    title = 'Discovery Deck · Riffle';
  } else if (browseOpen) {
    title = 'Discover · Riffle';
  } else if (settingsOpen) {
    title = 'Settings · Riffle';
  } else if (profileOpen) {
    title = 'Profile · Riffle';
  } else if (publicProfileUsername) {
    const name = publicProfileData?.profile?.displayName || `@${publicProfileUsername}`;
    title = `${name} · Riffle`;
  } else if (accountOpen) {
    title = 'Account · Riffle';
  } else if (savedShelfOpen) {
    title = `${SAVED_VIEW_LABELS[savedView] || 'Saved'} · Riffle`;
  } else if (scopedBlogId) {
    title = `${blogById.get(scopedBlogId)?.title || 'Blog'} · Riffle`;
  }
  document.title = title;
}

function popOverlayHistoryLayer() {
  if (suppressHistoryBackOnClose || ignoreNextHistoryPopstate) return;
  const currentLayer = currentHistoryLayer();
  if (!OVERLAY_HISTORY_LAYERS.has(currentLayer)) return;
  const under = history.state && typeof history.state === 'object' ? history.state.riffleUnder : null;
  if (DISCOVERY_HISTORY_LAYERS.has(under)) {
    // Let popstate restore the discovery route underneath instead of swallowing it.
    try {
      history.back();
    } catch {}
    return;
  }
  if (
    currentLayer !== 'reader' &&
    ['saved', 'profile', 'public-profile', 'creator'].includes(under)
  ) {
    // Let popstate reopen the overlay that was underneath (e.g. reader -> blog profile).
    try {
      history.back();
    } catch {}
    return;
  }
  ignoreNextHistoryPopstate = true;
  try {
    history.back();
  } catch {
    ignoreNextHistoryPopstate = false;
  }
}

function popBlogHistoryLayers(count = 1) {
  if (suppressHistoryBackOnClose || ignoreNextHistoryPopstate) return;
  if (currentHistoryLayer() !== 'blog') return;
  const steps = Math.max(1, Math.min(20, Number(count) || 1));
  ignoreNextHistoryPopstate = true;
  try {
    history.go(-steps);
  } catch {
    ignoreNextHistoryPopstate = false;
  }
}

function captureFocusForModal() {
  if (
    !isModalOpen() &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body
  ) {
    lastFocusedEl = document.activeElement;
    lastFocusedDescriptor = captureFocusDescriptor();
  }
}

function focusInsideModal(containerEl) {
  requestAnimationFrame(() => {
    const dialog = containerEl?.querySelector('[role="dialog"]');
    if (!dialog) return;
    const focusable = dialog.querySelector(
      'button:not([disabled]), a[href]:not(.skip-link), input:not([disabled]), [tabindex]:not([tabindex="-1"]):not(.skip-link)'
    );
    if (focusable instanceof HTMLElement) {
      focusable.focus({ preventScroll: true });
    } else {
      dialog.setAttribute('tabindex', '-1');
      dialog.focus({ preventScroll: true });
    }
  });
}

function restoreFocusAfterModal() {
  if (isModalOpen()) return;
  const targetEl = lastFocusedEl;
  const targetDesc = lastFocusedDescriptor;
  lastFocusedEl = null;
  lastFocusedDescriptor = null;
  requestAnimationFrame(() => {
    if (isModalOpen()) return;
    if (targetEl && targetEl !== document.body && document.contains(targetEl)) {
      targetEl.focus({ preventScroll: true });
      return;
    }
    if (targetDesc && restoreFocusDescriptor(targetDesc)) return;
    const fallback = document.querySelector(
      '#view-stream .stream-mode-tab.is-active, #view-stream [data-action="open-tune"], #view-stream button'
    );
    if (fallback instanceof HTMLElement) fallback.focus({ preventScroll: true });
  });
}

/* ============================================================
   STREAM CACHE & BACKEND HYDRATION
   ============================================================ */
function tasteFingerprint() {
  return {
    followedKey: state.followedFeedIds.join(','),
    mutedKey: state.mutedFeedIds.join(','),
    topicsKey: state.selectedTopics.join(','),
    dialsKey: `${state.dials.explorationRatio}:${state.dials.lengthPreference}`,
    importedKey: state.importedFeeds.length
  };
}

function saveCurrentStreamToCache() {
  if (scopedBlogId || (streamMode !== 'for-you' && streamMode !== 'following')) return;
  streamCache[streamMode] = {
    deck: [...deck],
    postIndex,
    slideIndex,
    blogRelatedBlogs: [...blogRelatedBlogs],
    starterBlogs: [...starterBlogs],
    ...tasteFingerprint()
  };
}

function invalidateStreamCaches(modes = ['for-you', 'following']) {
  for (const m of modes) {
    streamCache[m] = null;
  }
}

function isStreamCacheValid(cached) {
  if (!cached) return false;
  const fp = tasteFingerprint();
  return (
    cached.followedKey === fp.followedKey &&
    cached.mutedKey === fp.mutedKey &&
    cached.topicsKey === fp.topicsKey &&
    cached.dialsKey === fp.dialsKey &&
    cached.importedKey === fp.importedKey
  );
}

function extractStatusObject(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.syncStatus && typeof raw.syncStatus === 'object') return raw.syncStatus;
  if (raw.status && typeof raw.status === 'object') return raw.status;
  if ('status' in raw || 'activeJob' in raw || 'completedCount' in raw) return raw;
  return null;
}

function hasStoredLocalTaste() {
  try {
    return Boolean(localStorage.getItem(LOCAL_STATE_KEY));
  } catch {
    return false;
  }
}

function ingestBootstrapPayload(data, { preserveLocalState = false } = {}) {
  if (!data || typeof data !== 'object') return;
  const offlineBoot = Boolean(data.offline);
  isOffline = offlineBoot;

  if (Array.isArray(data.topics) && data.topics.length > 0) {
    topics = data.topics;
  }
  if (Array.isArray(data.blogs)) {
    data.blogs.forEach(registerBlog);
  }
  if (Array.isArray(data.starterBlogs)) {
    data.starterBlogs.forEach(registerBlog);
    starterBlogs = data.starterBlogs;
  }
  const serverTaste = data.taste || data.profile;
  const pendingChanges = hasPendingOfflineChanges();
  const storedLocalTaste = hasStoredLocalTaste() ? loadLocalTaste() : null;

  if (pendingChanges || preserveLocalState) {
    // Merge unsynced local fields over cached/stale server taste.
    const serverNorm = normalizeTaste(serverTaste || {});
    const local = storedLocalTaste || state;
    state = normalizeTaste({
      ...serverNorm,
      onboardingComplete: Boolean(local.onboardingComplete || serverNorm.onboardingComplete),
      selectedTopics: local.selectedTopics,
      dials: local.dials,
      readerPrefs: local.readerPrefs,
      theme: local.theme,
      mutedFeedIds: local.mutedFeedIds,
      followedFeedIds: local.followedFeedIds,
      importedFeeds: local.importedFeeds,
      savedIds: local.savedIds,
      likedIds: local.likedIds
    });
    saveLocalTaste(state);
    applyThemeAndReaderVars();
  } else if (offlineBoot) {
    // Offline reload: preserve newer local onboarding/taste state.
    if (storedLocalTaste) {
      state = normalizeTaste(storedLocalTaste);
    }
    saveLocalTaste(state);
    applyThemeAndReaderVars();
  } else if (serverTaste) {
    state = normalizeTaste(serverTaste);
    saveLocalTaste(state);
    applyThemeAndReaderVars();
  }
  const incomingStatus = extractStatusObject(data.syncStatus || data.status);
  if (incomingStatus) {
    syncStatus = { ...syncStatus, ...incomingStatus };
  }
}

function extractDeckCards(data) {
  if (Array.isArray(data)) return data;
  return data?.cards || data?.articles || data?.items || [];
}

function ingestDeckPayload(data, { avoidArticleId = null, restorePostId = null, restoreSlide = 0 } = {}) {
  isOffline = Boolean(data?.offline);
  if (Array.isArray(data?.blogs)) data.blogs.forEach(registerBlog);
  if (data?.blog) registerBlog(data.blog);
  if (Array.isArray(data?.relatedBlogs)) {
    data.relatedBlogs.forEach(registerBlog);
    blogRelatedBlogs = data.relatedBlogs;
  } else if (scopedBlogId) {
    const scoped = blogById.get(scopedBlogId);
    blogRelatedBlogs = (scoped?.blogrollIds || []).map((id) => blogById.get(id)).filter(Boolean);
  } else {
    blogRelatedBlogs = [];
  }

  if (Array.isArray(data?.starterBlogs)) {
    data.starterBlogs.forEach(registerBlog);
    starterBlogs = data.starterBlogs;
  }

  const rawCards = extractDeckCards(data);
  const previousDeck = Array.isArray(deck) ? deck : [];

  rawCards.forEach(registerArticle);

  const muted = new Set(state.mutedFeedIds || []);
  deck = rawCards.filter((card) => {
    if (!card || !card.id) return false;
    if (dismissedSessionIds.has(card.id)) return false;
    if (!scopedBlogId && muted.has(card.feedId)) return false;
    return true;
  });

  if (restorePostId) {
    let idx = deck.findIndex((c) => c.id === restorePostId);
    if (idx < 0) {
      const retained =
        previousDeck.find((c) => c && c.id === restorePostId) ||
        articleById.get(restorePostId) ||
        null;
      const canRetain =
        retained &&
        !dismissedSessionIds.has(retained.id) &&
        (scopedBlogId || !muted.has(retained.feedId));
      if (canRetain) {
        registerArticle(retained);
        const freshCount = deck.length;
        deck = [retained, ...deck];
        if (freshCount > 0) deck = deck.slice(0, freshCount);
        idx = 0;
      }
    }
    postIndex = idx >= 0 ? idx : 0;
    slideIndex = idx >= 0 ? restoreSlide : 0;
  } else if (avoidArticleId && deck.length > 1 && deck[0]?.id === avoidArticleId) {
    postIndex = 1;
    slideIndex = 0;
  } else {
    postIndex = 0;
    slideIndex = 0;
  }

  heroEnteredAt = performance.now();
  heroDwellPausedAt = null;
  if (scopedBlogId) blogDeckCursor = data?.nextCursor || null;
  else blogDeckCursor = null;
}

async function loadActiveDeck({ avoidArticleId = null, restorePostId = null, restoreSlide = 0 } = {}) {
  if (!isAuthenticatedStreamActive()) return;
  const targetMode = scopedBlogId ? 'blog' : streamMode;
  const targetBlogId = scopedBlogId;
  const token = ++deckLoadToken;
  deckLoading = true;
  deckError = '';
  renderStream();

  try {
    const data = await getDeck({ mode: targetMode, blogId: targetBlogId });
    // Ignore stale responses if another load started while this one was in flight.
    if (token !== deckLoadToken) return;
    if ((scopedBlogId || null) !== (targetBlogId || null)) return;
    if (!targetBlogId && streamMode !== targetMode) return;

    ingestDeckPayload(data, { avoidArticleId, restorePostId, restoreSlide });
    saveCurrentStreamToCache();
  } catch (err) {
    if (token === deckLoadToken) {
      const status = Number(err?.status || 0);
      if (deck.length > 0) {
        showToast(
          status
            ? 'Could not refresh stream — showing the last loaded deck'
            : 'Could not reach server — showing the last loaded deck'
        );
      } else {
        const offlineNow =
          !status &&
          (isOffline || (typeof navigator !== 'undefined' && navigator.onLine === false));
        deckError = offlineNow
          ? 'You’re offline and no cached stream is available. Reconnect to load your stream.'
          : status === 401
          ? 'Your session expired. Please sign in again.'
          : 'Could not load your stream from the server. Check the connection and try again.';
      }
    }
  } finally {
    if (token === deckLoadToken) {
      deckLoading = false;
      renderStream();
      patchSyncStatusBox();
    }
  }
}

function withTimeout(promise, ms = 1500) {
  return Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((resolve) => setTimeout(resolve, ms))
  ]);
}

async function initApp() {
  try {
    history.replaceState({ riffleLayer: 'base' }, '');
  } catch {}
  applyThemeAndReaderVars();
  const authReady = await initializeAuth();
  if (!authReady) return;
  renderOnboarding();
  if (state.onboardingComplete) {
    renderStream();
  }

  // Best-effort replay of queued offline events/taste before fresh bootstrap/deck.
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    await withTimeout(flushPendingEvents(), 1200);
    await withTimeout(flushOfflineTaste(), 1200);
    await withTimeout(flushPendingHighlights(), 1200);
  }

  const revisionAtStart = tasteRevision;
  try {
    const boot = await getBootstrap();
    ingestBootstrapPayload(boot, { preserveLocalState: tasteRevision !== revisionAtStart });
    renderOnboarding();
    if (state.onboardingComplete) {
      await Promise.all([installRouteRestoreAfterBoot(), loadActiveDeck()]);
    }
  } catch (err) {
    renderBootFailure(err);
    return;
  }
}

/* ============================================================
   FIRST-BOOT LIVE SYNC POLLING
   ============================================================ */
function stopFirstBootPolling() {
  if (firstBootPollTimer) {
    clearTimeout(firstBootPollTimer);
    firstBootPollTimer = null;
  }
}

function patchFirstBootSyncCard() {
  const card = document.getElementById('first-boot-sync-card');
  if (!card) return;
  const msgEl = card.querySelector('[data-first-boot-status]');
  const fillEl = card.querySelector('.live-sync-progress-fill');
  const active = syncStatus?.activeJob;
  const completed = Number(active?.completedCount ?? syncStatus?.completedCount ?? 0);
  const total = Number(active?.totalCount ?? syncStatus?.totalCount ?? 0);
  const elapsed = ((performance.now() - firstBootStartedAt) / 1000).toFixed(0);

  if (msgEl) {
    msgEl.textContent = total > 0
      ? `Fetching initial feeds… ${completed} of ${total} (${elapsed}s)`
      : `Fetching initial feeds… (${elapsed}s)`;
  }
  if (fillEl) {
    if (total > 0) {
      fillEl.classList.remove('is-indeterminate');
      fillEl.style.width = `${Math.min(100, Math.round((completed / total) * 100))}%`;
    } else {
      fillEl.classList.add('is-indeterminate');
      fillEl.style.width = '';
    }
  }
}

async function pollFirstBootSync() {
  stopFirstBootPolling();
  if (!isAuthenticatedStreamActive()) return;
  if (!state.onboardingComplete || scopedBlogId || isStarterFollowVisible() || deck.length > 0) {
    return;
  }
  if (!isStatusSyncing(syncStatus)) return;

  firstBootPollCount += 1;
  try {
    const statusData = await getStatus();
    if (!isAuthenticatedStreamActive()) return;
    if (statusData && typeof statusData === 'object') {
      syncStatus = { ...syncStatus, ...statusData };
      isOffline = Boolean(statusData.offline || statusData.status === 'offline');
    }
    patchFirstBootSyncCard();

    const completed = Number(syncStatus?.activeJob?.completedCount ?? syncStatus?.completedCount ?? 0);
    const stillSyncing = isStatusSyncing(syncStatus);

    if (!stillSyncing) {
      await loadActiveDeck();
      return;
    }

    // Auto-load stream as soon as real articles land, even before all feeds complete
    if (completed > 0 && (completed !== firstBootLastCheckedCompleted || firstBootPollCount % 2 === 0)) {
      firstBootLastCheckedCompleted = completed;
      const modeAtCheck = streamMode;
      const probe = await getDeck({ mode: modeAtCheck }).catch(() => null);
      if (!isAuthenticatedStreamActive()) return;
      const cards = Array.isArray(probe) ? probe : probe?.cards || probe?.articles || probe?.items || [];
      if (cards.length > 0 && !scopedBlogId && streamMode === modeAtCheck) {
        ingestDeckPayload(probe);
        saveCurrentStreamToCache();
        renderStream();
        return;
      }
    }
  } catch (err) {
    if (err?.status === 401 || err?.status === 403) {
      stopFirstBootPolling();
      return;
    }
    // Keep trying on next tick unless offline
  }

  if (
    isAuthenticatedStreamActive() &&
    isStatusSyncing(syncStatus) &&
    deck.length === 0 &&
    !scopedBlogId
  ) {
    firstBootPollTimer = setTimeout(pollFirstBootSync, 800);
  }
}

function ensureFirstBootSyncPolling() {
  if (firstBootPollTimer) return;
  if (!state.onboardingComplete || scopedBlogId || isStarterFollowVisible() || deck.length > 0) return;
  if (!isStatusSyncing(syncStatus)) return;
  firstBootStartedAt = firstBootStartedAt || performance.now();
  firstBootPollTimer = setTimeout(pollFirstBootSync, 800);
}

/* ============================================================
   NAVIGATION ACTIONS & SLIDE SCROLL-SNAP SYNC
   ============================================================ */
function syncSlidePanelA11y(activeIdx) {
  const panels = document.querySelectorAll('#card-slides-track .slide-panel');
  panels.forEach((panel, idx) => {
    const active = idx === activeIdx;
    panel.inert = !active;
    panel.setAttribute('aria-hidden', active ? 'false' : 'true');
  });
}

function updateHeaderMorph(track = null, stageEl = null) {
  const card = stageEl || document.getElementById('card-stage');
  if (!card) return;
  const t = track || document.getElementById('card-slides-track');
  const width = t?.clientWidth || 0;
  const compact = width > 0 ? Math.max(0, Math.min(1, t.scrollLeft / width)) : slideIndex > 0 ? 1 : 0;
  card.style.setProperty('--header-compact', compact.toFixed(3));
}

function syncCarouselChrome(newIdx, card, slides) {
  const maxIdx = slides.length;
  const clamped = Math.max(0, Math.min(maxIdx, newIdx));
  slideIndex = clamped;
  syncSlidePanelA11y(clamped);

  const stageEl = document.getElementById('card-stage');
  if (stageEl) {
    stageEl.setAttribute('data-slide', String(clamped));
  }

  const bars = document.querySelectorAll('#card-stage .slide-bar');
  bars.forEach((bar, idx) => {
    const active = idx === clamped;
    bar.classList.toggle('is-done', idx < clamped);
    bar.classList.toggle('is-active', active);
    if (active) bar.setAttribute('aria-current', 'step');
    else bar.removeAttribute('aria-current');
  });

  const rail = document.querySelector('#card-stage .slide-rail');
  if (rail) {
    const railLabel = slideAriaLabel(slides, clamped);
    rail.setAttribute('aria-valuenow', String(clamped + 1));
    rail.setAttribute('aria-valuetext', railLabel);
    rail.querySelectorAll('.slide-rail-segment').forEach((segment, idx) => {
      segment.classList.toggle('is-done', idx < clamped);
      segment.classList.toggle('is-active', idx === clamped);
    });
  }

  const counterEl = document.querySelector('#card-stage .card-folio-counter');
  if (counterEl) counterEl.textContent = folioCounterLabel(slides, clamped);

  const sourceEl = document.querySelector('#card-stage .card-folio-source');
  if (sourceEl) {
    const cardBlog = card ? resolveBlogForArticle(card) : null;
    sourceEl.textContent = clamped === 0 ? '' : cardBlog?.title || '';
  }

  const prevBtn = document.querySelector('.desktop-side-controls [data-action="prev-slide"]');
  if (prevBtn) prevBtn.disabled = clamped === 0;

  const nextBtn = document.querySelector('.desktop-side-controls [data-action="next-slide"]');
  if (nextBtn) {
    nextBtn.setAttribute(
      'aria-label',
      clamped >= maxIdx ? (scopedBlogId ? 'Next post' : 'End of post') : 'Next slide'
    );
  }

  if (clamped > 0) {
    if (clamped === maxIdx) {
      emitSignalOnce(card, 'carousel-complete');
    } else if (clamped >= 2) {
      emitSignalOnce(card, 'carousel-progress');
    }
  }
}

function attachCarouselTrackSync(card, slides) {
  const track = document.getElementById('card-slides-track');
  if (!track) return;

  if (slideIndex > 0) {
    requestAnimationFrame(() => {
      if (!track.isConnected) return;
      const width = track.clientWidth;
      if (width <= 0) return;
      const prevBehavior = track.style.scrollBehavior;
      track.style.scrollBehavior = 'auto';
      track.scrollLeft = slideIndex * width;
      track.style.scrollBehavior = prevBehavior;
      updateHeaderMorph(track);
    });
  } else {
    requestAnimationFrame(() => updateHeaderMorph(track));
  }

  let rafPending = false;
  let fallbackTimer = null;

  const syncFromScroll = () => {
    rafPending = false;
    // Ignore detached/zero-width tracks from a previous render.
    if (!track.isConnected || track.clientWidth <= 0) return;
    const width = track.clientWidth;
    updateHeaderMorph(track);
    const idx = Math.round(track.scrollLeft / width);
    if (idx !== slideIndex) {
      syncCarouselChrome(idx, card, slides);
    }
  };

  track.addEventListener(
    'scroll',
    () => {
      if (!track.isConnected) return;
      if (!rafPending) {
        rafPending = true;
        requestAnimationFrame(syncFromScroll);
      }
      clearTimeout(fallbackTimer);
      fallbackTimer = setTimeout(syncFromScroll, 120);
    },
    { passive: true }
  );

  track.addEventListener('scrollend', () => {
    clearTimeout(fallbackTimer);
    syncFromScroll();
  });
}

function scrollToSlide(targetIdx) {
  const card = currentCard();
  if (!card) return;
  const slides = getSlidesForCard(card, getCachedSlideLayout());
  const clamped = Math.max(0, Math.min(slides.length, targetIdx));
  const track = document.getElementById('card-slides-track');
  if (track && track.clientWidth > 0) {
    track.scrollTo({ left: clamped * track.clientWidth, behavior: scrollBehavior() });
  }
  syncCarouselChrome(clamped, card, slides);
}

function sendSeenEvent(card) {
  if (!card || !card.id) return Promise.resolve(null);
  const request = postEvent({
    articleId: card.id,
    feedId: card.feedId,
    signal: 'seen'
  }).catch(() => null);
  pendingSeenRequests.add(request);
  request.finally(() => pendingSeenRequests.delete(request));
  return request;
}

async function goNextPost({ skipDwellSignal = false } = {}) {
  if (isStarterFollowVisible()) return;
  const maxIdx = maxPostIndex();
  if (deck.length === 0 && !hasBlogrollCard()) return;

  const card = currentCard();
  if (card && !skipDwellSignal && slideIndex === 0) {
    const dwell = performance.now() - heroEnteredAt;
    if (dwell < 2500) emitSignalOnce(card, 'quick-skip', { dwellMs: Math.round(dwell) });
    else if (dwell <= 15000) emitSignalOnce(card, 'hero-linger', { dwellMs: Math.round(dwell) });
  }

  if (
    scopedBlogId &&
    !isOnBlogrollCard() &&
    card &&
    postIndex >= deck.length - 1 &&
    blogDeckCursor &&
    !blogDeckLoadingMore
  ) {
    blogDeckLoadingMore = true;
    sendSeenEvent(card);
    const startedBlog = scopedBlogId;
    const deckRef = deck;
    try {
      const data = await getDeck({ mode: 'blog', blogId: startedBlog, cursor: blogDeckCursor });
      if (scopedBlogId !== startedBlog || deck !== deckRef) return;
      if (!data || data.offline) return;
      if (data.blog) registerBlog(data.blog);
      if (
        blogRelatedBlogs.length === 0 &&
        Array.isArray(data.relatedBlogs) &&
        data.relatedBlogs.length > 0
      ) {
        data.relatedBlogs.forEach(registerBlog);
        blogRelatedBlogs = data.relatedBlogs;
      }
      const fresh = extractDeckCards(data);
      const existingIds = new Set(deck.map((c) => c && c.id).filter(Boolean));
      const added = fresh.filter((c) => c && c.id && !existingIds.has(c.id));
      added.forEach(registerArticle);
      blogDeckCursor = data.nextCursor || null;
      if (added.length > 0) {
        deck = [...deck, ...added];
        postIndex = Math.min(deck.length - 1, postIndex + 1);
        slideIndex = 0;
        heroEnteredAt = performance.now();
        heroDwellPausedAt = null;
        pendingAnim = 'post-next';
        saveCurrentStreamToCache();
        renderStream();
        const next = currentCard();
        if (next) announce(`Post ${postIndex + 1} of ${deck.length}: ${next.title}`);
        return;
      }
    } catch {
      // Fall back to the existing blogroll/wrap path if the archive page cannot load.
    } finally {
      blogDeckLoadingMore = false;
    }
  }

  const isMainDeckEnd = Boolean(
    !scopedBlogId && !isOnBlogrollCard() && card && postIndex >= maxIdx
  );

  if (isMainDeckEnd) {
    if (endOfDeckFetchInFlight) return;
    endOfDeckFetchInFlight = true;
    const startedMode = streamMode;
    const startedPostIndex = postIndex;
    const deckSnapshot = deck;
    const oldIds = new Set(deckSnapshot.map((c) => c && c.id).filter(Boolean));
    try {
      // Always record the card being left as seen, including when changing slides.
      await sendSeenEvent(card);
      await Promise.allSettled([...pendingSeenRequests]);
      if (
        scopedBlogId ||
        streamMode !== startedMode ||
        deck !== deckSnapshot ||
        postIndex !== startedPostIndex ||
        isModalOpen()
      ) {
        return;
      }

      let data = null;
      try {
        data = await getDeck({ mode: startedMode });
        if (data?.offline) data = null;
      } catch {
        data = null;
      }
      if (
        scopedBlogId ||
        streamMode !== startedMode ||
        deck !== deckSnapshot ||
        postIndex !== startedPostIndex ||
        isModalOpen()
      ) {
        return;
      }

      if (data) {
        const freshCards = extractDeckCards(data);
        const muted = new Set(state.mutedFeedIds || []);
        const freshIds = freshCards
          .filter(
            (freshCard) =>
              freshCard &&
              freshCard.id &&
              !dismissedSessionIds.has(freshCard.id) &&
              !muted.has(freshCard.feedId)
          )
          .map((freshCard) => freshCard.id);
        const hasNewCards = freshIds.some((id) => !oldIds.has(id));
        if (freshIds.length > 0) {
          ingestDeckPayload(data);
          if (hasNewCards) {
            const firstNewIdx = deck.findIndex((c) => c && !oldIds.has(c.id));
            postIndex = firstNewIdx >= 0 ? firstNewIdx : 0;
          }
          slideIndex = 0;
          heroEnteredAt = performance.now();
          heroDwellPausedAt = null;
          pendingAnim = 'post-next';
          saveCurrentStreamToCache();
          renderStream();
          if (hasNewCards) {
            showToast('Fresh posts loaded');
            const next = currentCard();
            if (next) announce(`Post ${postIndex + 1} of ${deck.length}: ${next.title}`);
          } else {
            showToast('Wrapped to top of your stream');
            const next = currentCard();
            if (next) announce(`Post ${postIndex + 1} of ${deck.length}: ${next.title}`);
          }
          return;
        }
      }

      // Network/empty/offline fallback: wrap to the top of the existing deck.
      postIndex = 0;
      slideIndex = 0;
      heroEnteredAt = performance.now();
      heroDwellPausedAt = null;
      pendingAnim = 'post-next';
      saveCurrentStreamToCache();
      renderStream();
      showToast('Wrapped to top of your stream');
      const next = currentCard();
      if (next) announce(`Post 1 of ${deck.length}: ${next.title}`);
      return;
    } finally {
      endOfDeckFetchInFlight = false;
    }
  }

  if (card) sendSeenEvent(card);

  if (postIndex < maxIdx) {
    postIndex += 1;
  } else {
    postIndex = 0;
    showToast(scopedBlogId ? 'Wrapped to newest post from this blog' : 'Wrapped to top of your stream');
  }
  slideIndex = 0;
  heroEnteredAt = performance.now();
  heroDwellPausedAt = null;
  pendingAnim = 'post-next';
  saveCurrentStreamToCache();
  renderStream();

  if (isOnBlogrollCard()) {
    const blog = blogById.get(scopedBlogId);
    announce(`Blogs linked by ${blog?.title || 'this blog'}`);
  } else {
    const next = currentCard();
    if (next) announce(`Post ${postIndex + 1} of ${deck.length}: ${next.title}`);
  }
}

function goPrevPost() {
  if (isStarterFollowVisible()) return;
  if (postIndex === 0) return;
  postIndex -= 1;
  slideIndex = 0;
  heroEnteredAt = performance.now();
  heroDwellPausedAt = null;
  pendingAnim = 'post-prev';
  saveCurrentStreamToCache();
  renderStream();

  const prev = currentCard();
  if (prev) announce(`Post ${postIndex + 1} of ${deck.length}: ${prev.title}`);
}

function announceEndOfCarouselHint(card) {
  const blog = resolveBlogForArticle(card);
  const blogTitle = blog?.title || 'this blog';
  showToast(`Use "More from ${blogTitle}" or swipe past the end`);
}

function goNextSlide() {
  const card = currentCard();
  if (!card) return;
  const slides = getSlidesForCard(card, getCachedSlideLayout());
  const maxIdx = slides.length;
  if (slideIndex < maxIdx) {
    const nextIdx = slideIndex + 1;
    scrollToSlide(nextIdx);
    announce(slideAriaLabel(slides, nextIdx));
    return;
  }
  if (scopedBlogId) {
    goNextPost();
    return;
  }
  // Main stream: never silently jump into a blog stream from generic Next.
  announceEndOfCarouselHint(card);
}

function goPrevSlide() {
  if (slideIndex > 0) {
    const card = currentCard();
    const slides = card ? getSlidesForCard(card, getCachedSlideLayout()) : [];
    const prevIdx = slideIndex - 1;
    scrollToSlide(prevIdx);
    announce(slideAriaLabel(slides, prevIdx));
  }
}

async function enterBlogStream(blogId, { avoidArticleId = null, replaceHistory = false } = {}) {
  if (!blogId) return;

  // Close Full Reader or sheet if triggered from inside an overlay
  if (
    readerState ||
    savedShelfOpen ||
    creatorFeedId ||
    tuneDrawerOpen ||
    settingsOpen ||
    profileOpen ||
    publicProfileUsername ||
    moreSheetArticleId ||
    searchOpen ||
    browseOpen ||
    packId ||
    discoveryDeckOpen ||
    moreBlogId ||
    accountOpen
  ) {
    if (readerState) closeReaderState();
    savedShelfOpen = false;
    if (creatorFeedId) clearCreatorProfileState();
    if (tuneDrawerOpen || settingsOpen) closeTuneDrawerState();
    if (profileOpen) closeProfileState();
    if (publicProfileUsername) closePublicProfileState();
    moreSheetArticleId = null;
    searchOpen = false;
    if (browseOpen || packId || discoveryDeckOpen) clearDiscoveryPageState();
    if (moreBlogId) clearMoreBlogState();
    accountOpen = false;
    renderSheet();
    syncBackgroundInert();
  }

  if (!scopedBlogId) {
    saveCurrentStreamToCache();
    blogHistoryStack.push({
      scopedBlogId: null,
      mode: streamMode,
      postIndex,
      slideIndex,
      postId: currentCard()?.id || null,
      blogDeckCursor: null
    });
  } else {
    blogHistoryStack.push({
      scopedBlogId,
      postIndex,
      slideIndex,
      deck: [...deck],
      blogRelatedBlogs: [...blogRelatedBlogs],
      postId: currentCard()?.id || null,
      blogDeckCursor
    });
  }

  pushOrReplaceUiLayer('blog', `/feeds/${encodeURIComponent(blogId)}?stream=1`, {
    replace: replaceHistory
  });
  scopedBlogId = blogId;
  blogDeckCursor = null;
  blogDeckLoadingMore = false;
  deck = [];
  postIndex = 0;
  slideIndex = 0;
  pendingAnim = 'post-next';
  await loadActiveDeck({ avoidArticleId });
  const blog = blogById.get(blogId);
  if (blog?.title) {
    announce(`Entered ${blog.title} stream`);
  }
}

async function exitBlogStream({ targetMode = null } = {}) {
  if (!scopedBlogId && !targetMode) return;
  const hadScopedBlog = Boolean(scopedBlogId);
  const historyDepth = blogHistoryStack.length;

  if (targetMode) {
    blogHistoryStack.length = 0;
    scopedBlogId = null;
    blogDeckCursor = null;
    streamMode = targetMode;
    followingPickerOpen = targetMode === 'following' && state.followedFeedIds.length === 0;
    if (hadScopedBlog) popBlogHistoryLayers(Math.max(1, historyDepth));
    pendingAnim = 'post-prev';
    const cached = streamCache[targetMode];
    if (isStreamCacheValid(cached)) {
      deck = [...cached.deck];
      postIndex = Math.min(cached.postIndex || 0, Math.max(0, deck.length - 1));
      slideIndex = cached.slideIndex || 0;
      blogRelatedBlogs = [...(cached.blogRelatedBlogs || [])];
      starterBlogs = [...(cached.starterBlogs || [])];
      renderStream();
    } else {
      deck = [];
      postIndex = 0;
      slideIndex = 0;
      await loadActiveDeck();
    }
    announce(`Switched to ${targetMode === 'following' ? 'Following' : 'For You'}`);
    return;
  }

  const prev = blogHistoryStack.pop();
  if (prev && prev.scopedBlogId) {
    scopedBlogId = prev.scopedBlogId;
    deck = [...(prev.deck || [])];
    slideIndex = prev.slideIndex || 0;
    blogRelatedBlogs = [...(prev.blogRelatedBlogs || [])];
    blogDeckCursor = prev.blogDeckCursor || null;
    const canShowBlogroll = Boolean(scopedBlogId && deck.length > 0 && blogRelatedBlogs.length > 0);
    postIndex = Math.min(
      prev.postIndex || 0,
      canShowBlogroll ? deck.length : Math.max(0, deck.length - 1)
    );
    popBlogHistoryLayers(1);
    pendingAnim = 'post-prev';
    renderStream();
    const blog = blogById.get(scopedBlogId);
    announce(`Returned to ${blog?.title || 'blog'} stream`);
    return;
  }

  scopedBlogId = null;
  blogDeckCursor = null;
  streamMode = prev?.mode || streamMode;
  if (streamMode === 'following' && state.followedFeedIds.length === 0) followingPickerOpen = true;
  else if (streamMode !== 'following') followingPickerOpen = false;
  popBlogHistoryLayers(1);
  pendingAnim = 'post-prev';
  const cached = streamCache[streamMode];
  if (isStreamCacheValid(cached) && cached.deck.length > 0) {
    deck = [...cached.deck];
    const foundIdx = prev?.postId ? deck.findIndex((c) => c.id === prev.postId) : -1;
    postIndex = foundIdx >= 0 ? foundIdx : Math.min(prev?.postIndex || 0, Math.max(0, deck.length - 1));
    slideIndex = prev?.slideIndex || 0;
    blogRelatedBlogs = [...(cached.blogRelatedBlogs || [])];
    starterBlogs = [...(cached.starterBlogs || [])];
    renderStream();
  } else {
    deck = [];
    postIndex = 0;
    slideIndex = 0;
    await loadActiveDeck({
      restorePostId: prev?.postId || null,
      restoreSlide: prev?.slideIndex || 0
    });
  }
  announce(`Returned to ${streamMode === 'following' ? 'Following' : 'For You'} stream`);
}

async function switchStreamMode(nextMode) {
  if (nextMode !== 'for-you' && nextMode !== 'following') return;
  if (scopedBlogId) {
    await exitBlogStream({ targetMode: nextMode });
    return;
  }
  if (streamMode === nextMode) return;

  saveCurrentStreamToCache();
  streamMode = nextMode;
  followingPickerOpen = nextMode === 'following' && state.followedFeedIds.length === 0;
  pendingAnim = 'post-next';

  const cached = streamCache[nextMode];
  if (isStreamCacheValid(cached) && Array.isArray(cached.deck) && cached.deck.length > 0) {
    deck = [...cached.deck];
    postIndex = Math.min(cached.postIndex || 0, Math.max(0, deck.length - 1));
    slideIndex = cached.slideIndex || 0;
    blogRelatedBlogs = [...(cached.blogRelatedBlogs || [])];
    starterBlogs = [...(cached.starterBlogs || [])];
    heroEnteredAt = performance.now();
    heroDwellPausedAt = null;
    renderStream();
  } else {
    deck = [];
    postIndex = 0;
    slideIndex = 0;
    blogRelatedBlogs = [];
    await loadActiveDeck();
  }
  announce(`Switched to ${nextMode === 'following' ? 'Following' : 'For You'}`);
}

function loadReaderPositions() {
  try {
    const parsed = JSON.parse(localStorage.getItem(READER_POSITIONS_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function getReaderPositionRatio(articleId) {
  if (!articleId) return 0;
  const entry = loadReaderPositions()[articleId];
  const ratio = Number(entry?.ratio);
  return Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
}

function persistReaderPosition(articleId, ratio) {
  if (!articleId || !Number.isFinite(ratio)) return;
  const positions = loadReaderPositions();
  const clamped = Math.max(0, Math.min(1, ratio));
  if (clamped <= 0.02 || clamped >= 0.98) {
    delete positions[articleId];
  } else {
    const article = articleById.get(articleId);
    const blog = article ? resolveBlogForArticle(article) : null;
    positions[articleId] = {
      ratio: Number(clamped.toFixed(4)),
      updatedAt: Date.now(),
      title: article?.title || '',
      canonicalUrl: article?.canonicalUrl || '',
      feedTitle: blog?.title || article?.feedTitle || '',
      feedDomain: blog?.domain || article?.feedDomain || ''
    };
  }
  const keys = Object.keys(positions);
  if (keys.length > READER_POSITIONS_MAX) {
    keys
      .sort((a, b) => (Number(positions[a]?.updatedAt) || 0) - (Number(positions[b]?.updatedAt) || 0))
      .slice(0, keys.length - READER_POSITIONS_MAX)
      .forEach((key) => delete positions[key]);
  }
  try {
    localStorage.setItem(READER_POSITIONS_KEY, JSON.stringify(positions));
  } catch {}
}

function captureCurrentReaderPosition() {
  if (!readerState || readerState.loading || !readerState.restored) return;
  const scroller = document.getElementById('reader-scroll');
  if (!scroller) return;
  const maxScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
  persistReaderPosition(readerState.articleId, scroller.scrollTop / maxScroll);
}

function captureReaderOrigin() {
  if (savedShelfOpen) {
    return {
      type: 'saved',
      view: savedView,
      query: savedQuery,
      filter: savedFilter
    };
  }
  if (profileOpen) {
    return {
      type: 'profile',
      tab: profileTab,
      query: savedQuery,
      filter: savedFilter
    };
  }
  if (publicProfileUsername) {
    return {
      type: 'public-profile',
      username: publicProfileUsername,
      tab: publicProfileTab,
      data: publicProfileData
    };
  }
  if (creatorFeedId) {
    return {
      type: 'creator',
      feedId: creatorFeedId,
      tab: creatorTab,
      profile: creatorProfile,
      related: creatorRelatedBlogs,
      archive: creatorArchive,
      archiveCursor: creatorArchiveCursor,
      profileError: creatorProfileError,
      archiveError: creatorArchiveError
    };
  }
  return null;
}

function restoreReaderOrigin(origin) {
  if (!origin || typeof origin !== 'object') return false;
  if (origin.type === 'saved') {
    savedShelfOpen = true;
    savedView = origin.view;
    savedQuery = origin.query || '';
    savedFilter = origin.filter || 'all';
    return true;
  }
  if (origin.type === 'profile') {
    profileOpen = true;
    profileEditing = false;
    profileTab = origin.tab;
    savedQuery = origin.query || '';
    savedFilter = origin.filter || 'all';
    return true;
  }
  if (origin.type === 'public-profile') {
    publicProfileUsername = origin.username;
    publicProfileTab = origin.tab || 'saved';
    publicProfileData = origin.data;
    publicProfileLoading = false;
    publicProfileError = '';
    publicProfileErrorStatus = 0;
    publicProfileFollowBusy = false;
    return true;
  }
  if (origin.type === 'creator') {
    creatorFeedId = origin.feedId;
    creatorTab = origin.tab || 'latest';
    creatorProfile = origin.profile;
    creatorRelatedBlogs = origin.related || [];
    creatorArchive = origin.archive || [];
    creatorArchiveCursor = origin.archiveCursor || null;
    creatorProfileError = origin.profileError || '';
    creatorArchiveError = origin.archiveError || '';
    creatorArchiveLoading = false;
    creatorProfileToken += 1;
    return true;
  }
  return false;
}

function readerBackUi() {
  const origin = readerState?.returnContext || null;
  let destination = 'stream';
  if (origin) {
    if (origin.type === 'saved') destination = 'Saved';
    else if (origin.type === 'profile' || origin.type === 'public-profile') destination = 'Profile';
    else if (origin.type === 'creator') destination = 'Blog';
  } else if (readerState?.returnToSearchQuery) {
    destination = 'Search';
  }
  const full = destination === 'stream' ? 'Back to stream' : `Back to ${destination}`;
  return { full, short: 'Back' };
}

async function openReaderFor(
  article,
  resumeAnchorId = null,
  { replaceHistory = false, returnToSearchQuery = null, origin = null } = {}
) {
  if (!article) return;
  const previous = readerState;
  const nextReturnToSearchQuery =
    returnToSearchQuery || (previous?.returnToSearchQuery ?? null);
  const nextOrigin = origin || previous?.returnContext || null;
  if (previous && previous.articleId !== article.id) {
    captureCurrentReaderPosition();
  }
  clearTimeout(readerPositionSaveTimer);
  readerPositionSaveTimer = null;
  registerArticle(article);
  captureFocusForModal();
  const needsFetch = !article.readerHtml;
  readerState = {
    articleId: article.id,
    resumeAnchorId,
    loading: needsFetch,
    restoreRatio: resumeAnchorId ? null : getReaderPositionRatio(article.id),
    restored: false,
    returnToSearchQuery: nextReturnToSearchQuery,
    returnContext: nextOrigin
  };
  readerNoteEditingId = null;
  readerHighlights = [];
  readerHighlightsError = '';
  readerHighlightsOffline = false;
  pendingHighlightSelection = null;
  readerMoreOpen = false;
  readerLightbox = null;
  hideHighlightSelectionBar();
  pushOrReplaceUiLayer('reader', `/articles/${encodeURIComponent(article.id)}`, {
    replace: replaceHistory
  });
  aaPopoverOpen = false;
  renderReader();
  syncBackgroundInert();
  focusInsideModal(readerMount);
  emitSignalOnce(article, 'reader-open');
  refreshReaderHighlights(article.id);

  if (needsFetch) {
    try {
      const full = await getArticle(article.id);
      if (full && typeof full === 'object') {
        registerArticle(full);
      }
    } catch {
      // Keep fallback hook/blocks rendering if offline
    } finally {
      if (readerState?.articleId === article.id) {
        const focusDesc = captureFocusDescriptor();
        const fallbackScroller = document.getElementById('reader-scroll');
        if (fallbackScroller && !readerState.resumeAnchorId) {
          const fallbackMax = Math.max(1, fallbackScroller.scrollHeight - fallbackScroller.clientHeight);
          const fallbackRatio = fallbackScroller.scrollTop / fallbackMax;
          if (fallbackRatio > 0.005) readerState.restoreRatio = fallbackRatio;
        }
        readerState.loading = false;
        renderReader();
        if (focusDesc) {
          restoreFocusDescriptor(focusDesc);
        } else if (!readerMount.contains(document.activeElement)) {
          focusInsideModal(readerMount);
        }
      }
    }
  }
}

function isTuneSurfaceOpen() {
  return tuneDrawerOpen || settingsOpen;
}

function closeTuneDrawerState() {
  if (!tuneDrawerOpen && !settingsOpen) return;
  tuneDrawerOpen = false;
  settingsOpen = false;
  tuneOpenToken += 1;
  backfillRunsToken += 1;
  backfillTrackedFeedIds = new Set();
  clearTimeout(backfillPollTimer);
  backfillPollTimer = null;
  const stillRefreshing = refreshInProgress || pollObservedSyncing || isStatusSyncing(syncStatus);
  stopStatusPolling();
  if (stillRefreshing) {
    // Keep polling so the stream health card and deck stay live after closing Tune.
    pendingRefreshDeckReload = true;
    pollObservedSyncing = pollObservedSyncing || isStatusSyncing(syncStatus);
    if (isAuthenticatedStreamActive()) {
      statusPollTimer = setTimeout(pollStatusLoop, 600);
    }
    return;
  }
  pendingRefreshDeckReload = false;
  refreshInProgress = false;
  refreshStartedAt = 0;
  pollObservedSyncing = false;
}

function closeProfileState() {
  profileOpen = false;
  profileEditing = false;
  profileShareBusy = false;
  profileShareUrl = '';
}

function closePublicProfileState() {
  publicProfileToken += 1;
  publicProfileUsername = null;
  publicProfileData = null;
  publicProfileLoading = false;
  publicProfileError = '';
  publicProfileErrorStatus = 0;
  publicProfileTab = 'saved';
  publicProfileFollowBusy = false;
}

function closeSheetSurfacesForReader() {
  savedShelfOpen = false;
  closeProfileState();
  if (publicProfileUsername) closePublicProfileState();
  if (settingsOpen || tuneDrawerOpen) closeTuneDrawerState();
}

function closeReaderState() {
  if (!readerState) return null;
  const returnQuery = readerState.returnToSearchQuery || '';
  const origin = readerState.returnContext || null;
  captureCurrentReaderPosition();
  clearTimeout(readerPositionSaveTimer);
  readerPositionSaveTimer = null;
  readerState = null;
  aaPopoverOpen = false;
  readerMoreOpen = false;
  readerLightbox = null;
  readerHeadings = [];
  readerHighlights = [];
  readerHighlightsError = '';
  readerHighlightsOffline = false;
  readerHighlightsToken += 1;
  pendingHighlightSelection = null;
  hideHighlightSelectionBar();
  renderReader();
  if (origin && restoreReaderOrigin(origin)) {
    renderSheet();
    syncBackgroundInert();
  }
  return returnQuery;
}

function closeActiveModal() {
  if (aaPopoverOpen) {
    aaPopoverOpen = false;
    patchAaPopoverInPlace();
    const aaBtn = readerMount.querySelector('[data-action="toggle-aa"]');
    if (aaBtn instanceof HTMLElement) aaBtn.focus({ preventScroll: true });
    return;
  }
  if (readerLightbox) {
    closeReaderLightbox();
    return;
  }
  if (readerMoreOpen) {
    readerMoreOpen = false;
    patchReaderMorePopover();
    const moreBtn = readerMount.querySelector('[data-action="toggle-reader-more"]');
    if (moreBtn instanceof HTMLElement) moreBtn.focus({ preventScroll: true });
    return;
  }
  if (packId || discoveryDeckOpen) {
    leaveDiscoverySubroute();
    return;
  }
  if (moreSheetArticleId) {
    moreSheetArticleId = null;
    renderSheet();
  } else if (moreBlogId) {
    clearMoreBlogState();
    renderSheet();
  } else if (creatorFeedId) {
    clearCreatorProfileState();
    renderSheet();
  } else if (savedShelfOpen) {
    savedShelfOpen = false;
    renderSheet();
  } else if (settingsOpen) {
    closeTuneDrawerState();
    renderSheet();
  } else if (tuneDrawerOpen) {
    closeTuneDrawerState();
    renderSheet();
  } else if (profileOpen) {
    closeProfileState();
    renderSheet();
  } else if (publicProfileUsername) {
    closePublicProfileState();
    renderSheet();
  } else if (searchOpen) {
    searchOpen = false;
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
    searchRequestToken += 1;
    searchLoading = false;
    searchBlogsLoadingMore = false;
    renderSheet();
  } else if (browseOpen) {
    browseOpen = false;
    renderSheet();
  } else if (accountOpen) {
    accountOpen = false;
    renderSheet();
  } else if (readerState) {
    const returnQuery = closeReaderState();
    if (returnQuery) {
      openSearchSheet(returnQuery);
    }
  }
  syncBackgroundInert();
  restoreFocusAfterModal();
  popOverlayHistoryLayer();
}

async function refreshTuneUsers() {
  if (!authState.user?.isAdmin) return;
  const token = ++tuneUsersToken;
  tuneUsersLoading = true;
  tuneUsersError = '';
  try {
    const data = await listUsers();
    if (token !== tuneUsersToken) return;
    tuneUsers = Array.isArray(data?.users) ? data.users : [];
  } catch {
    if (token !== tuneUsersToken) return;
    tuneUsersError = 'Could not load accounts.';
  } finally {
    if (token === tuneUsersToken) {
      tuneUsersLoading = false;
      if (isTuneSurfaceOpen()) renderSheet();
    }
  }
}

function renderTuneUsersHtml() {
  if (tuneUsersLoading && tuneUsers.length === 0) {
    return `<p class="list-row-sub" role="status">Loading accounts…</p>`;
  }
  if (tuneUsersError) {
    return `<p class="tune-feed-error" role="alert">${esc(tuneUsersError)}</p>`;
  }
  if (tuneUsers.length === 0) return '';
  const currentId = Number(authState.user?.id);
  return `<div class="auth-admin-users">${tuneUsers
    .map((user) => {
      const isSelf = Number(user.id) === currentId;
      return `<div class="list-row-sub auth-admin-user-row">
        <span dir="auto">${esc(user.username)}${user.isAdmin ? ' · admin' : ''}${
          user.displayName && user.displayName !== user.username ? ` (${esc(user.displayName)})` : ''
        }</span>
        ${
          isSelf
            ? ''
            : `<button type="button" class="btn-secondary auth-delete-user-btn" data-action="delete-user" data-user-id="${esc(user.id)}">Remove</button>`
        }
      </div>`;
    })
    .join('')}</div>`;
}

function renderDiscoverCandidatesHtml() {
  if (discoverCandidates.length <= 1) return '';
  return `
    <div class="discover-candidates-list" role="group" aria-label="Feed candidates">
      ${discoverCandidates
        .map(
          (candidate, index) => `
        <button
          type="button"
          class="discover-candidate-btn ${index === discoverCandidateIndex ? 'is-selected' : ''}"
          data-action="choose-discover-candidate"
          data-index="${index}"
          aria-pressed="${index === discoverCandidateIndex ? 'true' : 'false'}"
        >
          <span class="discover-candidate-title">${esc(candidate.title || candidate.feedUrl || 'Feed')}</span>
          <span class="discover-candidate-url">${esc(candidate.feedUrl || '')}</span>
        </button>
      `
        )
        .join('')}
    </div>
  `;
}

function patchDiscoverCandidates() {
  const slot = document.getElementById('discover-candidates');
  if (slot) slot.innerHTML = renderDiscoverCandidatesHtml();
}

function latestBackfillRun(feedId) {
  return backfillRunsByFeed.get(feedId) || null;
}

function formatBackfillStatus(run) {
  if (!run) return '';
  const added = Number(run.itemsAdded) || 0;
  if (run.status === 'queued') return 'Backfill queued…';
  if (run.status === 'running') {
    return `Backfill running… ${added} ${added === 1 ? 'post' : 'posts'} added`;
  }
  if (run.status === 'completed') {
    return `Backfill finished · ${added} ${added === 1 ? 'post' : 'posts'} added`;
  }
  if (run.status === 'failed') {
    return `Backfill failed: ${run.error || 'unknown error'}`;
  }
  return '';
}

function updateBackfillStatusElement(el, run) {
  const text = formatBackfillStatus(run);
  el.textContent = text;
  el.hidden = !text;
  el.setAttribute('role', run?.status === 'failed' ? 'alert' : 'status');
}

function isBackfillActive(run) {
  return Boolean(run && (run.status === 'queued' || run.status === 'running'));
}

function patchBackfillStatuses() {
  sheetMount.querySelectorAll('[data-backfill-status]').forEach((el) => {
    updateBackfillStatusElement(el, latestBackfillRun(el.getAttribute('data-backfill-status')));
  });
  sheetMount.querySelectorAll('[data-action="start-backfill"]').forEach((btn) => {
    const run = latestBackfillRun(btn.getAttribute('data-feed-id'));
    const active = isBackfillActive(run);
    btn.disabled = active;
    btn.textContent = active ? 'Backfilling…' : 'Backfill';
  });
  const adminSelect = document.getElementById('tune-admin-backfill-feed');
  if (adminSelect instanceof HTMLSelectElement) {
    const run = latestBackfillRun(adminSelect.value);
    const adminStatus = document.getElementById('admin-backfill-status');
    if (adminStatus) updateBackfillStatusElement(adminStatus, run);
    const adminBtn = sheetMount.querySelector('[data-action="start-backfill-selected"]');
    if (adminBtn instanceof HTMLButtonElement) {
      const active = isBackfillActive(run);
      adminBtn.disabled = active;
      adminBtn.textContent = active ? 'Backfilling…' : 'Backfill selected feed';
    }
  }
}

async function startBackfillForFeed(feedId, trigger) {
  if (!feedId) return;
  backfillTrackedFeedIds.add(feedId);
  if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
  try {
    const res = await startBackfill(feedId, { maxItems: 20 });
    if (res?.run) backfillRunsByFeed.set(feedId, res.run);
    showToast('Backfill started');
    await refreshBackfillRuns(Array.from(backfillTrackedFeedIds));
  } catch (err) {
    showToast(err?.payload?.error || 'Could not start backfill');
  } finally {
    patchBackfillStatuses();
  }
}

function scheduleBackfillPoll(activeIds) {
  clearTimeout(backfillPollTimer);
  backfillPollTimer = null;
  const ids = (Array.isArray(activeIds) ? activeIds : []).filter(Boolean);
  if (ids.length === 0 || !isTuneSurfaceOpen()) return;
  backfillPollTimer = setTimeout(() => {
    backfillPollTimer = null;
    if (isTuneSurfaceOpen()) refreshBackfillRuns(ids);
  }, 1200);
}

async function refreshBackfillRuns(feedIds = null) {
  const tracked = backfillTrackedFeedIds.size
    ? Array.from(backfillTrackedFeedIds)
    : tuneFeeds.map((feed) => feed.id);
  const ids = (feedIds || tracked).filter(Boolean);
  if (ids.length === 0) {
    backfillRunsByFeed = new Map();
    scheduleBackfillPoll([]);
    return;
  }
  const token = ++backfillRunsToken;
  const results = await Promise.allSettled(
    ids.map(async (feedId) => ({ feedId, data: await listBackfillRuns(feedId) }))
  );
  if (token !== backfillRunsToken || !isTuneSurfaceOpen()) return;
  const activeIds = [];
  let completedTransition = false;
  results.forEach((result) => {
    if (result.status !== 'fulfilled') return;
    const feedId = result.value.feedId;
    const runs = Array.isArray(result.value.data?.runs) ? result.value.data.runs : [];
    const latest = runs[0] || null;
    const previous = backfillRunsByFeed.get(feedId) || null;
    if (
      latest?.status === 'completed' &&
      previous &&
      previous.id === latest.id &&
      (previous.status === 'queued' || previous.status === 'running')
    ) {
      completedTransition = true;
    }
    if (latest) backfillRunsByFeed.set(feedId, latest);
    else backfillRunsByFeed.delete(feedId);
    if (isBackfillActive(latest)) activeIds.push(feedId);
  });
  patchBackfillStatuses();
  scheduleBackfillPoll(activeIds);
  if (completedTransition) {
    invalidateStreamCaches();
    const card = currentCard();
    loadActiveDeck({
      restorePostId: card?.id || null,
      restoreSlide: slideIndex
    }).catch(() => {});
  }
}

function tuneHealthFeeds() {
  const isAdmin = Boolean(authState.user?.isAdmin);
  const userId = Number(authState.user?.id);
  return tuneAllFeeds.filter((feed) => {
    if (!feed || !(feed.status === 'degraded' || feed.status === 'dead' || feed.lastError)) {
      return false;
    }
    if (isAdmin) return true;
    const owned = feed.ownerUserId != null && Number(feed.ownerUserId) === userId;
    return owned || state.followedFeedIds.includes(feed.id);
  });
}

function renderTuneHealthHtml() {
  const health = tuneHealthFeeds();
  const isAdmin = Boolean(authState.user?.isAdmin);
  const currentUserId = Number(authState.user?.id);
  const catalogFeeds = isAdmin
    ? tuneAllFeeds.filter((feed) => feed && feed.id && feed.ownerUserId == null)
    : [];
  if (health.length === 0 && catalogFeeds.length === 0) return '';
  const rows = health
    .map((feed) => {
      const canBackfill =
        isAdmin ||
        (feed.ownerUserId != null && Number(feed.ownerUserId) === currentUserId);
      const run = latestBackfillRun(feed.id);
      const statusText =
        feed.status === 'dead'
          ? 'Not updating'
          : feed.status === 'degraded' || feed.lastError
          ? 'Needs attention'
          : 'Active';
      return `
        <div class="tune-health-item">
          <div class="tune-health-head">
            <div class="tune-imported-main">
              <strong class="tune-imported-title">${esc(feed.title || 'Feed')}</strong>
              <span class="list-row-sub">${esc(feed.domain || '')} · ${statusText}</span>
            </div>
            ${
              canBackfill
                ? `<button
                     type="button"
                     class="btn-secondary"
                     data-action="start-backfill"
                     data-feed-id="${esc(feed.id)}"
                     ${isBackfillActive(run) ? 'disabled' : ''}
                   >${isBackfillActive(run) ? 'Backfilling…' : 'Backfill'}</button>`
                : ''
            }
          </div>
          ${feed.lastError ? `<span class="tune-health-error">${esc(feed.lastError)}</span>` : ''}
          <span
            class="list-row-sub tune-backfill-status"
            data-backfill-status="${esc(feed.id)}"
            role="${run?.status === 'failed' ? 'alert' : 'status'}"
            ${formatBackfillStatus(run) ? '' : 'hidden'}
          >${esc(formatBackfillStatus(run))}</span>
        </div>
      `;
    })
    .join('');
  const adminHtml =
    isAdmin && catalogFeeds.length > 0
      ? `<details class="auth-admin-details tune-admin-backfill">
           <summary>Backfill a catalog feed</summary>
           <div class="admin-backfill-form">
             <label class="auth-field">
               <span>Catalog feed</span>
               <select id="tune-admin-backfill-feed">
                 ${catalogFeeds
                   .map(
                     (feed) =>
                       `<option value="${esc(feed.id)}">${esc(feed.title || feed.id)} · ${esc(
                         feed.domain || ''
                       )}${
                         feed.status === 'degraded' || feed.status === 'dead' || feed.lastError
                           ? ' (needs attention)'
                           : ''
                       }</option>`
                   )
                   .join('')}
               </select>
             </label>
             <span
               id="admin-backfill-status"
               class="list-row-sub tune-backfill-status"
               role="status"
               hidden
             ></span>
             <button type="button" class="btn-secondary" data-action="start-backfill-selected">
               Backfill selected feed
             </button>
           </div>
         </details>`
      : '';
  return `
    <div class="tune-box tune-health-box">
      <strong>Feed health</strong>
      ${
        health.length > 0
          ? `<div class="tune-health-list">${rows}</div>`
          : `<div class="list-row-sub">All feeds are updating normally.</div>`
      }
      ${adminHtml}
    </div>
  `;
}

function renderTuneFeedsHtml() {
  if (tuneFeedsLoading && tuneFeeds.length === 0) {
    return `<p class="list-row-sub" role="status">Loading your feeds…</p>`;
  }
  if (tuneFeedsError) {
    return `<p class="tune-feed-error" role="alert">${esc(tuneFeedsError)}</p>`;
  }
  if (tuneFeeds.length === 0) {
    return `<p class="list-row-sub">No imported feeds yet. Add a feed URL above or import OPML.</p>`;
  }
  return tuneFeeds
    .map((feed) => {
      const isPaused = feed.status === 'paused';
      const statusLabel =
        feed.status === 'paused'
          ? 'Paused'
          : feed.status === 'degraded' || feed.lastError
          ? 'Needs attention'
          : 'Active';
      const count = Number(feed.articleCount) || 0;
      const backfillRun = latestBackfillRun(feed.id);
      const backfillActive = Boolean(
        backfillRun && (backfillRun.status === 'queued' || backfillRun.status === 'running')
      );
      const backfillText = formatBackfillStatus(backfillRun);
      return `
        <div class="tune-imported-item">
          <div class="tune-imported-main">
            <strong class="tune-imported-title">${esc(feed.title || 'Imported feed')}</strong>
            <span class="list-row-sub">${esc(feed.domain || '')} · ${statusLabel}${
              count ? ` · ${count} ${count === 1 ? 'post' : 'posts'}` : ''
            }</span>
            ${feed.lastError ? `<span class="tune-feed-error">${esc(feed.lastError)}</span>` : ''}
            <span
              class="list-row-sub tune-backfill-status"
              data-backfill-status="${esc(feed.id)}"
              role="${backfillRun?.status === 'failed' ? 'alert' : 'status'}"
              ${backfillText ? '' : 'hidden'}
            >${esc(backfillText)}</span>
          </div>
          <div class="tune-imported-actions">
            <button
              type="button"
              class="btn-secondary"
              data-action="toggle-feed-pause"
              data-feed-id="${esc(feed.id)}"
              data-status="${esc(feed.status || 'active')}"
            >
              ${isPaused ? 'Resume' : 'Pause'}
            </button>
            <button
              type="button"
              class="btn-secondary"
              data-action="start-backfill"
              data-feed-id="${esc(feed.id)}"
              ${backfillActive ? 'disabled' : ''}
            >
              ${backfillActive ? 'Backfilling…' : 'Backfill'}
            </button>
            <button
              type="button"
              class="btn-secondary"
              data-action="remove-feed"
              data-feed-id="${esc(feed.id)}"
            >
              Remove
            </button>
          </div>
        </div>
      `;
    })
    .join('');
}

async function refreshTuneFeeds() {
  const token = ++tuneFeedsToken;
  tuneFeedsLoading = true;
  tuneFeedsError = '';
  if (isTuneSurfaceOpen()) renderSheet();
  try {
    const data = await searchFeeds('', 500);
    if (token !== tuneFeedsToken) return;
    const feeds = Array.isArray(data) ? data : data?.feeds || [];
    feeds.forEach((feed) => {
      if (feed && feed.id) registerBlog(feed);
    });
    const userId = Number(authState.user?.id);
    tuneAllFeeds = feeds.filter((feed) => feed && feed.id);
    tuneFeeds = tuneAllFeeds.filter(
      (feed) =>
        feed.sourceTier === 'imported' &&
        feed.ownerUserId != null &&
        Number(feed.ownerUserId) === userId
    );
    backfillTrackedFeedIds = new Set([
      ...tuneFeeds.map((feed) => feed.id),
      ...tuneHealthFeeds().map((feed) => feed.id)
    ]);
  } catch {
    if (token !== tuneFeedsToken) return;
    tuneFeedsError = 'Could not load your imported feeds.';
  } finally {
    if (token === tuneFeedsToken) {
      tuneFeedsLoading = false;
      if (isTuneSurfaceOpen()) {
        renderSheet();
        refreshBackfillRuns();
      }
    }
  }
}

function resetTuneSupportState() {
  discoverCandidates = [];
  discoverCandidateIndex = 0;
  discoverSiteUrl = '';
  accountAdminMessage = '';
  accountAdminMessageKind = 'status';
  passwordChangeMessage = '';
  passwordChangeMessageKind = 'status';
  tuneAllFeeds = [];
  backfillRunsByFeed = new Map();
  backfillTrackedFeedIds = new Set();
  clearTimeout(backfillPollTimer);
  backfillPollTimer = null;
}

function loadTuneSupportData() {
  if (!isAuthenticatedStreamActive()) return;
  refreshTuneFeeds();
  refreshTuneUsers();
  const token = ++tuneOpenToken;
  getStatus()
    .then(async (data) => {
      if (!isTuneSurfaceOpen() || token !== tuneOpenToken || !isAuthenticatedStreamActive()) return;
      const offlineNow = Boolean(data?.offline || data?.status === 'offline');
      if (data && typeof data === 'object') {
        syncStatus = { ...syncStatus, ...data };
        isOffline = offlineNow;
      }
      patchSyncStatusBox();
      const syncing = isStatusSyncing(syncStatus);
      if (pendingRefreshDeckReload && offlineNow) {
        pendingRefreshDeckReload = false;
        patchSyncStatusBox();
        return;
      }
      if (pendingRefreshDeckReload && !syncing) {
        pendingRefreshDeckReload = false;
        invalidateStreamCaches();
        const card = currentCard();
        await loadActiveDeck({
          restorePostId: card?.id || null,
          restoreSlide: slideIndex
        });
        showToast('Feeds refreshed');
        if (isTuneSurfaceOpen()) {
          patchSyncStatusBox();
          renderSheet();
        }
        return;
      }
      if ((refreshInProgress || syncing) && isAuthenticatedStreamActive()) {
        pollObservedSyncing = Boolean(syncing);
        stopStatusPolling();
        statusPollTimer = setTimeout(pollStatusLoop, 800);
      }
    })
    .catch((err) => {
      if (err?.status === 401 || err?.status === 403) stopStatusPolling();
    });
}

function isDesktopSettingsViewport() {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(min-width: 900px)').matches
  );
}

function openTuneDrawer() {
  if (isDesktopSettingsViewport()) {
    openSettingsPage('reading');
    return;
  }
  if (!isAuthenticatedStreamActive()) return;
  captureFocusForModal();
  if (readerState) closeReaderState();
  if (savedShelfOpen) savedShelfOpen = false;
  if (accountOpen) accountOpen = false;
  if (browseOpen || packId || discoveryDeckOpen) clearDiscoveryPageState();
  if (moreBlogId) clearMoreBlogState();
  if (searchOpen) searchOpen = false;
  if (creatorFeedId) clearCreatorProfileState();
  if (profileOpen) closeProfileState();
  if (publicProfileUsername) closePublicProfileState();
  if (settingsOpen) settingsOpen = false;
  pushOrReplaceUiLayer('tune');
  tuneDrawerOpen = true;
  resetTuneSupportState();
  renderSheet();
  syncBackgroundInert();
  focusInsideModal(sheetMount);
  loadTuneSupportData();
}

function clearCreatorProfileState() {
  creatorFeedId = null;
  creatorProfile = null;
  creatorRelatedBlogs = [];
  creatorArchive = [];
  creatorArchiveCursor = null;
  creatorProfileError = '';
  creatorArchiveLoading = false;
  creatorArchiveError = '';
  creatorTab = 'latest';
  creatorProfileToken += 1;
}

function clearMoreBlogState() {
  moreBlogId = null;
  moreBlogProfile = null;
  moreBlogArticles = [];
  moreBlogRelated = [];
  moreBlogLoading = false;
  moreBlogError = '';
  moreBlogToken += 1;
}

function clearPackState() {
  packId = null;
  packData = null;
  packLoading = false;
  packError = '';
  packErrorStatus = 0;
  packFollowBusy = false;
  packToken += 1;
}

function clearDiscoveryDeckState() {
  discoveryDeckOpen = false;
  discoveryDeckItems = [];
  discoveryDeckIndex = 0;
  discoveryDeckDate = '';
  discoveryDeckLoading = false;
  discoveryDeckError = '';
  discoveryDeckBusy = false;
  discoveryDeckToken += 1;
}

function clearDiscoveryPageState() {
  browseOpen = false;
  if (packId) clearPackState();
  if (discoveryDeckOpen) clearDiscoveryDeckState();
}

function closeExistingSurfacesForDiscovery() {
  if (readerState) closeReaderState();
  if (savedShelfOpen) savedShelfOpen = false;
  if (accountOpen) accountOpen = false;
  if (searchOpen) {
    searchOpen = false;
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
    searchRequestToken += 1;
    searchLoading = false;
    searchLoadingMore = false;
    searchBlogsLoadingMore = false;
  }
  if (creatorFeedId) clearCreatorProfileState();
  if (moreSheetArticleId) moreSheetArticleId = null;
  if (moreBlogId) clearMoreBlogState();
  if (tuneDrawerOpen || settingsOpen) closeTuneDrawerState();
  if (profileOpen) closeProfileState();
  if (publicProfileUsername) closePublicProfileState();
}

function leaveDiscoverySubroute() {
  const canGoBack = Boolean(history.state && history.state.riffleFrom === 'browse');
  clearDiscoveryPageState();
  renderSheet();
  syncBackgroundInert();
  restoreFocusAfterModal();
  if (canGoBack) {
    try {
      history.back();
      return;
    } catch {}
  }
  openBrowseHub({ replaceHistory: true });
}

function applyServerTaste(taste) {
  if (!taste || typeof taste !== 'object') return;
  state = normalizeTaste({
    ...state,
    ...taste,
    readerPrefs: { ...state.readerPrefs, ...(taste.readerPrefs || {}) },
    dials: { ...state.dials, ...(taste.dials || {}) }
  });
  saveLocalTaste(state);
  applyThemeAndReaderVars();
}

async function openCreatorProfile(
  feedId,
  { replaceHistory = false, initialTab = null } = {}
) {
  if (!feedId) return;
  if (!creatorFeedId) captureFocusForModal();
  if (readerState) closeReaderState();
  if (searchOpen) {
    searchOpen = false;
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
    searchRequestToken += 1;
    searchLoading = false;
    searchLoadingMore = false;
    searchBlogsLoadingMore = false;
  }
  if (moreSheetArticleId) moreSheetArticleId = null;
  if (moreBlogId) clearMoreBlogState();
  if (savedShelfOpen) savedShelfOpen = false;
  if (browseOpen || packId || discoveryDeckOpen) clearDiscoveryPageState();
  if (accountOpen) accountOpen = false;
  if (tuneDrawerOpen || settingsOpen) closeTuneDrawerState();
  if (profileOpen) closeProfileState();
  if (publicProfileUsername) closePublicProfileState();
  pushOrReplaceUiLayer('creator', `/feeds/${encodeURIComponent(feedId)}`, {
    replace: replaceHistory
  });
  creatorFeedId = feedId;
  creatorProfile = blogById.get(feedId) || null;
  creatorRelatedBlogs = [];
  creatorArchive = [];
  creatorArchiveCursor = null;
  creatorProfileError = '';
  creatorArchiveLoading = false;
  creatorArchiveError = '';
  creatorTab = ['latest', 'archive', 'about', 'related'].includes(initialTab)
    ? initialTab
    : 'latest';
  const token = ++creatorProfileToken;
  renderSheet();
  syncBackgroundInert();
  focusInsideModal(sheetMount);

  const [detailRes, archiveRes] = await Promise.allSettled([
    getFeed(feedId),
    getFeedArticles(feedId, null, 24)
  ]);
  if (token !== creatorProfileToken || creatorFeedId !== feedId) return;
  if (detailRes.status === 'fulfilled' && detailRes.value) {
    const feed = detailRes.value.feed;
    if (feed) {
      registerBlog(feed);
      creatorProfile = feed;
    }
    if (Array.isArray(detailRes.value.relatedBlogs)) {
      detailRes.value.relatedBlogs.forEach(registerBlog);
      creatorRelatedBlogs = detailRes.value.relatedBlogs;
    }
  } else {
    const status = Number(detailRes.reason?.status || 0);
    creatorProfileError =
      status === 404
        ? 'This blog is not in the directory.'
        : 'Could not load this blog profile. Try again when online.';
  }
  if (archiveRes.status === 'fulfilled' && archiveRes.value) {
    const items = Array.isArray(archiveRes.value.items) ? archiveRes.value.items : [];
    items.forEach(registerArticle);
    creatorArchive = items;
    creatorArchiveCursor = archiveRes.value.nextCursor || null;
  } else {
    creatorArchiveError = 'Could not load posts from this blog.';
  }
  creatorArchiveLoading = false;
  if (creatorFeedId === feedId) {
    renderSheet();
    if (document.activeElement === document.body) focusInsideModal(sheetMount);
  }
}

async function loadMoreCreatorArchive() {
  if (creatorArchiveLoading || !creatorArchiveCursor || !creatorFeedId) return;
  const feedId = creatorFeedId;
  const token = creatorProfileToken;
  creatorArchiveLoading = true;
  creatorArchiveError = '';
  patchCreatorArchiveUi();
  try {
    const data = await getFeedArticles(feedId, creatorArchiveCursor, 24);
    if (token !== creatorProfileToken || creatorFeedId !== feedId) return;
    const items = Array.isArray(data?.items) ? data.items : [];
    items.forEach(registerArticle);
    const seen = new Set(creatorArchive.map((item) => item.id));
    creatorArchive = [
      ...creatorArchive,
      ...items.filter((item) => item && item.id && !seen.has(item.id))
    ];
    creatorArchiveCursor = data?.nextCursor || null;
  } catch {
    if (token === creatorProfileToken && creatorFeedId === feedId) {
      creatorArchiveError = 'Could not load more posts.';
    }
  } finally {
    if (token === creatorProfileToken && creatorFeedId === feedId) {
      creatorArchiveLoading = false;
      patchCreatorArchiveUi();
    }
  }
}

function renderCreatorArchiveItemsHtml() {
  if (creatorArchiveLoading && creatorArchive.length === 0) {
    return `<p class="saved-empty" role="status">Loading posts…</p>`;
  }
  if (creatorArchiveError && creatorArchive.length === 0) {
    return `<p class="saved-empty" role="alert">${esc(creatorArchiveError)}</p>`;
  }
  if (creatorArchive.length === 0) {
    return `<p class="saved-empty">No posts indexed from this blog yet.</p>`;
  }
  return `
    <div class="creator-archive-list">
      ${creatorArchive
        .map((article) => {
          const mins = Number(article.estimatedReadMinutes) || 1;
          return `
            <button
              type="button"
              class="creator-archive-item"
              data-action="open-creator-article"
              data-article-id="${esc(article.id)}"
            >
              <span class="creator-archive-title" dir="auto">${esc(article.title || 'Untitled')}</span>
              <span class="creator-archive-meta">${esc(formatAge(article.publishedAt))} · ${mins} min read</span>
            </button>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderCreatorArchiveMoreHtml() {
  if (creatorArchiveError && creatorArchive.length > 0) {
    return `<p class="creator-inline-error" role="alert">${esc(creatorArchiveError)}</p>${
      creatorArchiveCursor
        ? `<button type="button" class="btn-secondary creator-archive-more-btn" data-action="load-more-creator-archive" ${creatorArchiveLoading ? 'disabled' : ''}>${creatorArchiveLoading ? 'Loading…' : 'Load more posts'}</button>`
        : ''
    }`;
  }
  if (creatorArchiveCursor) {
    return `<button type="button" class="btn-secondary creator-archive-more-btn" data-action="load-more-creator-archive" ${creatorArchiveLoading ? 'disabled' : ''}>${creatorArchiveLoading ? 'Loading…' : 'Load more posts'}</button>`;
  }
  if (creatorArchive.length > 0) {
    return `<p class="creator-archive-end">No older indexed posts.</p>`;
  }
  return '';
}

function patchCreatorArchiveUi() {
  const list = document.getElementById('creator-archive-list');
  if (list) list.innerHTML = renderCreatorArchiveItemsHtml();
  const more = document.getElementById('creator-archive-more');
  if (more) more.innerHTML = renderCreatorArchiveMoreHtml();
  const count = document.querySelector('.creator-archive-count');
  if (count) {
    count.textContent = creatorArchive.length
      ? `${creatorArchive.length} ${creatorArchive.length === 1 ? 'post' : 'posts'} loaded`
      : '';
  }
}

function creatorTopicLabels(profile) {
  return (profile?.topics || [])
    .map((id) => topicLabelById(id) || id)
    .filter(Boolean);
}

function renderCreatorLinkedCardsHtml() {
  if (creatorRelatedBlogs.length === 0) {
    return `<p class="saved-empty">No linked blogs recorded for this blog yet.</p>`;
  }
  return `<div class="creator-related-list">
    ${creatorRelatedBlogs
      .map((peer) => {
        const peerFollowing = state.followedFeedIds.includes(peer.id);
        const peerAccent = safeAccentHex(
          state.theme === 'dark' ? peer.accentDark : peer.accentLight
        );
        return `
          <div class="creator-related-card">
            <div class="creator-related-top">
              <span class="blog-dot" style="background: ${peerAccent};" aria-hidden="true">${esc(
                (peer.title || '?').trim()[0] || '?'
              )}</span>
              <div class="creator-related-text">
                <div class="discovery-item-title" dir="auto">${esc(peer.title || 'Untitled Blog')}</div>
                <div class="discovery-item-domain">${esc(peer.domain || '')}</div>
              </div>
            </div>
            ${peer.bio ? `<p class="discovery-item-bio">${esc(peer.bio)}</p>` : ''}
            <div class="creator-related-actions">
              <button
                type="button"
                class="btn-secondary ${peerFollowing ? 'is-following' : ''}"
                data-action="follow-blog"
                data-blog-id="${esc(peer.id)}"
                aria-pressed="${peerFollowing ? 'true' : 'false'}"
              >
                ${icon(peerFollowing ? 'following' : 'follow', { size: 14 })}
                <span>${peerFollowing ? 'Following' : 'Follow'}</span>
              </button>
              <button
                type="button"
                class="btn-secondary"
                data-action="open-creator-profile"
                data-blog-id="${esc(peer.id)}"
              >
                View profile
              </button>
            </div>
          </div>
        `;
      })
      .join('')}
  </div>`;
}

function renderCreatorLatestTabHtml(profile) {
  const lead = creatorArchive[0] || null;
  if (creatorArchiveLoading && !lead) {
    return `<p class="saved-empty" role="status">Loading posts…</p>`;
  }
  if (creatorArchiveError && !lead) {
    return `<div class="creator-empty-block">
      <p class="saved-empty" role="alert">${esc(creatorArchiveError)}</p>
      <button type="button" class="btn-secondary" data-action="retry-creator-profile">Try again</button>
    </div>`;
  }
  if (!lead) {
    return `<div class="creator-empty-block">
      <p class="saved-empty">No posts indexed from this blog yet.</p>
      ${
        safeHttpUrl(profile.siteUrl)
          ? `<a class="btn-secondary" href="${esc(safeHttpUrl(profile.siteUrl))}" target="_blank" rel="noopener noreferrer">Visit site ${icon('external', { size: 14 })}</a>`
          : ''
      }
    </div>`;
  }
  const leadMins = Number(lead.estimatedReadMinutes) || 1;
  const coverUrl = lead.heroImage
    ? proxiedMediaUrl(lead.heroImage.proxiedUrl || lead.heroImage.url)
    : '';
  const rest = creatorArchive.slice(1, 7);
  const relatedChips = creatorRelatedBlogs.slice(0, 4);
  return `
    <section class="creator-featured-card" aria-label="Latest post">
      ${
        coverUrl
          ? `<div class="creator-featured-cover"><img class="creator-featured-cover-img" src="${esc(coverUrl)}" alt="" loading="lazy" decoding="async" /></div>`
          : ''
      }
      <div class="creator-featured-body">
        <span class="creator-section-title">Latest post</span>
        <h3 class="creator-featured-title" dir="auto">${esc(lead.title || 'Untitled')}</h3>
        ${
          lead.hookExcerpt
            ? `<p class="creator-featured-excerpt">${esc(trimHeroExcerpt(lead.hookExcerpt, 220))}</p>`
            : ''
        }
        <span class="creator-featured-meta">${esc(formatAge(lead.publishedAt))} · ${leadMins} min read</span>
        <div class="creator-featured-actions">
          <button
            type="button"
            class="btn-primary"
            data-action="read-creator-latest"
            data-article-id="${esc(lead.id)}"
          >
            ${icon('arrowRight', { size: 15 })}
            <span>Read latest</span>
          </button>
          <button
            type="button"
            class="btn-secondary"
            data-action="set-creator-tab"
            data-value="archive"
          >
            Browse all posts
          </button>
        </div>
      </div>
    </section>
    ${
      rest.length
        ? `<section class="creator-recent" aria-label="Recent posts">
            <div class="creator-section-head">
              <h3 class="creator-section-title">Recent posts</h3>
              <span class="creator-archive-count">${creatorArchive.length} loaded</span>
            </div>
            <div class="creator-archive-list">
              ${rest
                .map((article) => {
                  const mins = Number(article.estimatedReadMinutes) || 1;
                  return `
                    <button
                      type="button"
                      class="creator-archive-item"
                      data-action="open-creator-article"
                      data-article-id="${esc(article.id)}"
                    >
                      <span class="creator-archive-title" dir="auto">${esc(article.title || 'Untitled')}</span>
                      <span class="creator-archive-meta">${esc(formatAge(article.publishedAt))} · ${mins} min read</span>
                    </button>`;
                })
                .join('')}
            </div>
          </section>`
        : ''
    }
    ${
      relatedChips.length
        ? `<section class="creator-linked-compact" aria-label="Linked by this blog">
            <div class="creator-section-head">
              <h3 class="creator-section-title">Linked by this blog</h3>
              <button type="button" class="btn-link" data-action="set-creator-tab" data-value="related">See all</button>
            </div>
            <div class="creator-linked-chips">
              ${relatedChips
                .map(
                  (peer) => `<button
                    type="button"
                    class="creator-linked-chip"
                    data-action="open-creator-profile"
                    data-blog-id="${esc(peer.id)}"
                  >${esc(peer.title || 'Untitled Blog')}</button>`
                )
                .join('')}
            </div>
          </section>`
        : ''
    }
  `;
}

function renderCreatorArchiveTabHtml() {
  return `<section class="creator-archive" aria-label="Archive">
    <div class="creator-section-head">
      <h3 class="creator-section-title">All posts</h3>
      <span class="creator-archive-count">${
        creatorArchive.length
          ? `${creatorArchive.length} ${creatorArchive.length === 1 ? 'post' : 'posts'} loaded`
          : ''
      }</span>
    </div>
    <div id="creator-archive-list">${renderCreatorArchiveItemsHtml()}</div>
    <div id="creator-archive-more">${renderCreatorArchiveMoreHtml()}</div>
  </section>`;
}

function renderCreatorAboutTabHtml(profile) {
  const isFollowing = state.followedFeedIds.includes(profile.id);
  const isMuted = state.mutedFeedIds.includes(profile.id);
  const topicLabels = creatorTopicLabels(profile);
  const siteUrl = safeHttpUrl(profile.siteUrl);
  const loadedCount = creatorArchive.length;
  const postCountLabel =
    loadedCount === 0
      ? 'No indexed posts yet'
      : creatorArchiveCursor
      ? `${loadedCount}+ posts indexed`
      : `${loadedCount} ${loadedCount === 1 ? 'post' : 'posts'} indexed`;
  const updatedLabel = profile.lastFetchedAt
    ? formatRelativeTime(profile.lastFetchedAt)
    : 'Not synced yet';
  return `
    <section class="creator-about-card" aria-label="About this blog">
      <span class="creator-section-title">About this blog</span>
      <p class="creator-bio">${
        profile.bio ? esc(profile.bio) : 'No bio has been added for this blog yet.'
      }</p>
      <dl class="creator-about-facts">
        <div><dt>Domain</dt><dd>${esc(profile.domain || '—')}</dd></div>
        ${profile.author ? `<div><dt>Author</dt><dd>${esc(profile.author)}</dd></div>` : ''}
        <div><dt>Updated</dt><dd>${esc(updatedLabel)}</dd></div>
        <div><dt>Posts</dt><dd>${esc(postCountLabel)}</dd></div>
      </dl>
      ${
        topicLabels.length
          ? `<div class="creator-topics" aria-label="Topics">${topicLabels
              .map((label) => `<span class="creator-topic">${esc(label)}</span>`)
              .join('')}</div>`
          : ''
      }
      ${
        siteUrl
          ? `<a class="creator-about-site" href="${esc(siteUrl)}" target="_blank" rel="noopener noreferrer" data-action="creator-visit-site">Visit ${esc(profile.domain || 'site')} ${icon('external', { size: 13 })}</a>`
          : ''
      }
    </section>
    <section class="creator-relationship-card" aria-label="Reading relationship">
      <span class="creator-section-title">Reading relationship</span>
      <p class="creator-about-note">${
        isFollowing
          ? `You follow this blog. New posts can appear in Following and in your ranked stream.`
          : `You are not following this blog yet. Follow it to keep up with new posts from this blog.`
      }${isMuted ? ' This blog is muted, so its posts stay out of your stream until you unmute it.' : ''}</p>
      <div class="creator-related-actions">
        <button
          type="button"
          class="btn-primary ${isFollowing ? 'is-following' : ''}"
          data-action="follow-blog"
          data-blog-id="${esc(profile.id)}"
          aria-pressed="${isFollowing ? 'true' : 'false'}"
        >
          ${icon(isFollowing ? 'following' : 'follow', { size: 15 })}
          <span>${isFollowing ? 'Following' : 'Follow'}</span>
        </button>
        <button
          type="button"
          class="btn-secondary ${isMuted ? 'is-muted' : ''}"
          data-action="mute-blog"
          data-blog-id="${esc(profile.id)}"
          aria-pressed="${isMuted ? 'true' : 'false'}"
        >
          ${icon('mute', { size: 15 })}
          <span>${isMuted ? 'Unmute' : 'Mute'}</span>
        </button>
      </div>
    </section>`;
}

function renderCreatorRelatedTabHtml() {
  return `<section class="creator-related" aria-label="Linked by this blog">
    <div class="creator-section-head">
      <h3 class="creator-section-title">Linked by this blog</h3>
      <span class="creator-archive-count">${creatorRelatedBlogs.length || ''}</span>
    </div>
    <p class="creator-about-note">From this blog’s saved blogroll links.</p>
    ${renderCreatorLinkedCardsHtml()}
  </section>`;
}

function renderCreatorTabPanelHtml(profile) {
  if (creatorTab === 'archive') return renderCreatorArchiveTabHtml();
  if (creatorTab === 'about') return renderCreatorAboutTabHtml(profile);
  if (creatorTab === 'related') return renderCreatorRelatedTabHtml();
  return renderCreatorLatestTabHtml(profile);
}

function renderCreatorProfileSheetHtml() {
  const profile = creatorProfile;
  if (!profile) {
    return `
      <div class="sheet-backdrop" data-action="close-backdrop">
        <section class="sheet-panel creator-profile-panel" role="dialog" aria-modal="true" aria-labelledby="creator-profile-title">
          <header class="sheet-header">
            <div class="creator-profile-heading">
              <span class="creator-profile-eyebrow">Blog profile</span>
              <h2 id="creator-profile-title" class="sheet-title">${creatorProfileError ? 'Blog profile' : 'Loading…'}</h2>
            </div>
            <button type="button" class="sheet-close-btn" data-action="close-creator" aria-label="Close blog profile">
              ${icon('close', { size: 18 })}
            </button>
          </header>
          <div class="sheet-body creator-profile-body">
            <p class="saved-empty" role="${creatorProfileError ? 'alert' : 'status'}">${esc(
              creatorProfileError || 'Loading blog profile…'
            )}</p>
            ${
              creatorProfileError
                ? `<div><button type="button" class="btn-secondary" data-action="retry-creator-profile">Try again</button></div>`
                : ''
            }
          </div>
        </section>
      </div>
    `;
  }
  const accent = safeAccentHex(state.theme === 'dark' ? profile.accentDark : profile.accentLight);
  const letter = esc((profile.title || '?').trim()[0] || '?');
  const siteUrl = safeHttpUrl(profile.siteUrl);
  const isFollowing = state.followedFeedIds.includes(profile.id);
  const isMuted = state.mutedFeedIds.includes(profile.id);
  const topicLabels = creatorTopicLabels(profile);
  const tabs = [
    ['latest', 'Latest'],
    ['archive', 'Archive'],
    ['about', 'About'],
    ['related', 'Related']
  ];
  return `
    <div class="sheet-backdrop is-creator-profile" data-action="close-backdrop">
      <section class="sheet-panel creator-profile-panel" role="dialog" aria-modal="true" aria-labelledby="creator-profile-title">
        <header class="sheet-header creator-profile-header">
          <div class="creator-profile-heading">
            <span class="creator-profile-eyebrow">Blog profile</span>
            <h2 id="creator-profile-title" class="sheet-title" dir="auto">${esc(profile.title)}</h2>
          </div>
          <button type="button" class="sheet-close-btn" data-action="close-creator" aria-label="Close blog profile">
            ${icon('close', { size: 18 })}
          </button>
        </header>
        <div class="sheet-body creator-profile-body">
          <section class="creator-masthead" aria-label="${esc(profile.title)} publication">
            <div class="creator-cover" style="--creator-accent: ${accent};" aria-hidden="true"></div>
            <div class="creator-masthead-inner">
              <span class="blog-monogram creator-avatar" style="background: ${accent};" aria-hidden="true">${letter}</span>
              <div class="creator-identity">
                <h3 class="creator-name" dir="auto">${esc(profile.title)}</h3>
                <p class="creator-domain">${esc(profile.domain || '')}${profile.author ? ` · ${esc(profile.author)}` : ''}</p>
              </div>
            </div>
            <div class="creator-masthead-body">
              ${profile.bio ? `<p class="creator-bio">${esc(profile.bio)}</p>` : ''}
              ${
                topicLabels.length
                  ? `<div class="creator-topics" aria-label="Topics">${topicLabels
                      .map((label) => `<span class="creator-topic">${esc(label)}</span>`)
                      .join('')}</div>`
                  : ''
              }
              <div class="creator-actions">
                <button
                  type="button"
                  class="btn-primary ${isFollowing ? 'is-following' : ''}"
                  data-action="follow-blog"
                  data-blog-id="${esc(profile.id)}"
                  aria-pressed="${isFollowing ? 'true' : 'false'}"
                >
                  ${icon(isFollowing ? 'following' : 'follow', { size: 15 })}
                  <span>${isFollowing ? 'Following' : 'Follow'}</span>
                </button>
                <button
                  type="button"
                  class="btn-secondary"
                  data-action="read-creator-latest"
                  data-article-id="${esc(creatorArchive[0]?.id || '')}"
                  ${creatorArchive[0] ? '' : 'disabled'}
                >
                  Read latest
                </button>
                <button
                  type="button"
                  class="btn-secondary"
                  data-action="enter-blog-stream"
                  data-blog-id="${esc(profile.id)}"
                >
                  Read stream
                </button>
                ${
                  siteUrl
                    ? `<a class="btn-secondary" href="${esc(siteUrl)}" target="_blank" rel="noopener noreferrer" data-action="creator-visit-site">
                         Visit site ${icon('external', { size: 14 })}
                       </a>`
                    : ''
                }
                <button
                  type="button"
                  class="btn-secondary creator-mute-btn ${isMuted ? 'is-muted' : ''}"
                  data-action="mute-blog"
                  data-blog-id="${esc(profile.id)}"
                  aria-pressed="${isMuted ? 'true' : 'false'}"
                >
                  ${icon('mute', { size: 15 })}
                  <span>${isMuted ? 'Unmute' : 'Mute'}</span>
                </button>
              </div>
            </div>
          </section>
          ${creatorProfileError ? `<p class="creator-inline-error" role="alert">${esc(creatorProfileError)}</p>` : ''}
          <div class="creator-tabs" role="group" aria-label="Blog profile sections">
            ${tabs
              .map(
                ([id, label]) => `<button
                  type="button"
                  class="creator-tab-btn"
                  data-action="set-creator-tab"
                  data-value="${id}"
                  aria-pressed="${creatorTab === id ? 'true' : 'false'}"
                >${label}</button>`
              )
              .join('')}
          </div>
          <div id="creator-tab-panel" class="creator-tab-panel">
            ${renderCreatorTabPanelHtml(profile)}
          </div>
        </div>
      </section>
    </div>
  `;
}

async function loadMoreBlogData(feedId) {
  if (!feedId) return;
  const token = ++moreBlogToken;
  moreBlogLoading = true;
  moreBlogError = '';
  if (moreBlogId === feedId) renderSheet();
  const [detailRes, articlesRes] = await Promise.allSettled([
    getFeed(feedId),
    getFeedArticles(feedId, null, 6)
  ]);
  if (token !== moreBlogToken || moreBlogId !== feedId) return;
  if (detailRes.status === 'fulfilled' && detailRes.value) {
    const feed = detailRes.value.feed;
    if (feed) {
      registerBlog(feed);
      moreBlogProfile = feed;
    }
    if (Array.isArray(detailRes.value.relatedBlogs)) {
      detailRes.value.relatedBlogs.forEach(registerBlog);
      moreBlogRelated = detailRes.value.relatedBlogs;
    }
  } else {
    moreBlogError =
      Number(detailRes.reason?.status || 0) === 404
        ? 'This blog is not in the directory.'
        : 'Could not load this blog right now.';
  }
  if (articlesRes.status === 'fulfilled' && articlesRes.value) {
    const items = Array.isArray(articlesRes.value.items) ? articlesRes.value.items : [];
    items.forEach(registerArticle);
    moreBlogArticles = items;
  } else if (!moreBlogProfile) {
    moreBlogArticles = [];
  }
  moreBlogLoading = false;
  if (moreBlogId === feedId) {
    renderSheet();
    if (document.activeElement === document.body) focusInsideModal(sheetMount);
  }
}

function openMoreBlogSheet(blogId, { replaceHistory = false } = {}) {
  if (!blogId || !isAuthenticatedStreamActive()) return;
  if (!moreBlogId) captureFocusForModal();
  if (readerState) closeReaderState();
  if (searchOpen) {
    searchOpen = false;
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
    searchRequestToken += 1;
    searchLoading = false;
    searchLoadingMore = false;
  }
  if (moreSheetArticleId) moreSheetArticleId = null;
  if (creatorFeedId) clearCreatorProfileState();
  if (savedShelfOpen) savedShelfOpen = false;
  if (browseOpen || packId || discoveryDeckOpen) clearDiscoveryPageState();
  if (accountOpen) accountOpen = false;
  if (tuneDrawerOpen || settingsOpen) closeTuneDrawerState();
  if (profileOpen) closeProfileState();
  if (publicProfileUsername) closePublicProfileState();
  pushOrReplaceUiLayer('more-blog', null, { replace: replaceHistory });
  try {
    const st = history.state && typeof history.state === 'object' ? history.state : {};
    history.replaceState({ ...st, riffleLayer: 'more-blog', moreBlogId: blogId }, '', location.href);
  } catch {}
  moreBlogId = blogId;
  moreBlogProfile = blogById.get(blogId) || null;
  moreBlogArticles = Array.isArray(deck)
    ? deck.filter((card) => card && card.feedId === blogId).slice(0, 5)
    : [];
  moreBlogRelated = blogRelatedBlogs
    .filter((peer) => peer && peer.id && peer.id !== blogId)
    .slice(0, 6);
  moreBlogLoading = true;
  moreBlogError = '';
  renderSheet();
  syncBackgroundInert();
  focusInsideModal(sheetMount);
  loadMoreBlogData(blogId);
}

function renderMoreBlogSheetHtml() {
  const profile = moreBlogProfile || (moreBlogId ? blogById.get(moreBlogId) : null);
  if (!profile) {
    return `
      <div class="sheet-backdrop is-more-blog" data-action="close-backdrop">
        <section class="sheet-panel more-blog-panel" role="dialog" aria-modal="true" aria-labelledby="more-blog-title">
          <header class="sheet-header more-blog-header">
            <div class="creator-profile-heading">
              <span class="creator-profile-eyebrow">More from this blog</span>
              <h2 id="more-blog-title" class="sheet-title">${moreBlogError ? 'Blog' : 'Loading…'}</h2>
            </div>
            <button type="button" class="sheet-close-btn" data-action="close-more-blog" aria-label="Close more from blog">
              ${icon('close', { size: 18 })}
            </button>
          </header>
          <div class="sheet-body more-blog-body">
            <p class="saved-empty" role="${moreBlogError ? 'alert' : 'status'}">${esc(
              moreBlogError || 'Loading blog…'
            )}</p>
            ${
              moreBlogError
                ? `<button type="button" class="btn-secondary" data-action="retry-more-blog" data-blog-id="${esc(moreBlogId || '')}">Try again</button>`
                : ''
            }
          </div>
        </section>
      </div>
    `;
  }
  const accent = safeAccentHex(state.theme === 'dark' ? profile.accentDark : profile.accentLight);
  const letter = esc((profile.title || '?').trim()[0] || '?');
  const siteUrl = safeHttpUrl(profile.siteUrl);
  const isFollowing = state.followedFeedIds.includes(profile.id);
  const isMuted = state.mutedFeedIds.includes(profile.id);
  const topicLabels = creatorTopicLabels(profile);
  const picks = moreBlogArticles.slice(0, 5);
  const related = moreBlogRelated.slice(0, 8);
  return `
    <div class="sheet-backdrop is-more-blog" data-action="close-backdrop">
      <section class="sheet-panel more-blog-panel" role="dialog" aria-modal="true" aria-labelledby="more-blog-title">
        <header class="sheet-header more-blog-header">
          <div class="creator-profile-heading">
            <span class="creator-profile-eyebrow">More from this blog</span>
            <h2 id="more-blog-title" class="sheet-title" dir="auto">${esc(profile.title || 'Blog')}</h2>
          </div>
          <button type="button" class="sheet-close-btn" data-action="close-more-blog" aria-label="Close more from blog">
            ${icon('close', { size: 18 })}
          </button>
        </header>
        <div class="sheet-body more-blog-body">
          <section class="more-blog-summary" aria-label="${esc(profile.title || 'Blog')}">
            <div class="more-blog-identity">
              <span class="blog-monogram creator-avatar" style="background: ${accent};" aria-hidden="true">${letter}</span>
              <div class="creator-identity">
                <h3 class="creator-name" dir="auto">${esc(profile.title || 'Untitled Blog')}</h3>
                <p class="creator-domain">${esc(profile.domain || '')}${profile.author ? ` · ${esc(profile.author)}` : ''}</p>
              </div>
            </div>
            ${profile.bio ? `<p class="creator-bio">${esc(profile.bio)}</p>` : ''}
            ${
              topicLabels.length
                ? `<div class="creator-topics" aria-label="Topics">${topicLabels
                    .map((label) => `<span class="creator-topic">${esc(label)}</span>`)
                    .join('')}</div>`
                : ''
            }
            <div class="creator-actions more-blog-actions">
              <button
                type="button"
                class="btn-primary ${isFollowing ? 'is-following' : ''}"
                data-action="follow-blog"
                data-blog-id="${esc(profile.id)}"
                aria-pressed="${isFollowing ? 'true' : 'false'}"
              >
                ${icon(isFollowing ? 'following' : 'follow', { size: 15 })}
                <span>${isFollowing ? 'Following' : 'Follow'}</span>
              </button>
              <button
                type="button"
                class="btn-secondary ${isMuted ? 'is-muted' : ''}"
                data-action="mute-blog"
                data-blog-id="${esc(profile.id)}"
                aria-pressed="${isMuted ? 'true' : 'false'}"
              >
                ${icon('mute', { size: 15 })}
                <span>${isMuted ? 'Unmute' : 'Mute'}</span>
              </button>
              ${
                siteUrl
                  ? `<a class="btn-secondary" href="${esc(siteUrl)}" target="_blank" rel="noopener noreferrer">
                       Visit site ${icon('external', { size: 14 })}
                     </a>`
                  : ''
              }
              <button
                type="button"
                class="btn-secondary"
                data-action="more-blog-browse"
                data-blog-id="${esc(profile.id)}"
              >
                Browse all posts
              </button>
            </div>
            ${moreBlogError ? `<p class="creator-inline-error" role="alert">${esc(moreBlogError)}</p>` : ''}
          </section>
          <section class="more-blog-posts" aria-label="Recent posts">
            <div class="creator-section-head">
              <h3 class="creator-section-title">Recent posts</h3>
              <span class="creator-archive-count">${moreBlogLoading ? 'Loading…' : picks.length ? `${picks.length} loaded` : ''}</span>
            </div>
            ${
              moreBlogLoading && picks.length === 0
                ? `<p class="saved-empty" role="status">Loading posts…</p>`
                : picks.length
                ? `<div class="creator-archive-list">
                    ${picks
                      .map((article) => {
                        const mins = Number(article.estimatedReadMinutes) || 1;
                        return `<button
                          type="button"
                          class="creator-archive-item"
                          data-action="more-blog-article"
                          data-article-id="${esc(article.id)}"
                        >
                          <span class="creator-archive-title" dir="auto">${esc(article.title || 'Untitled')}</span>
                          <span class="creator-archive-meta">${esc(formatAge(article.publishedAt))} · ${mins} min read</span>
                        </button>`;
                      })
                      .join('')}
                  </div>`
                : `<p class="saved-empty">No indexed posts from this blog yet.</p>`
            }
          </section>
          <section class="more-blog-linked" aria-label="Linked by this blog">
            <div class="creator-section-head">
              <h3 class="creator-section-title">Linked by this blog</h3>
            </div>
            ${
              related.length
                ? `<div class="more-blog-linked-chips">
                    ${related
                      .map(
                        (peer) => `<button
                          type="button"
                          class="creator-linked-chip"
                          data-action="open-creator-profile"
                          data-blog-id="${esc(peer.id)}"
                        >${esc(peer.title || 'Untitled Blog')}</button>`
                      )
                      .join('')}
                  </div>`
                : `<p class="saved-empty">No linked blogs recorded yet.</p>`
            }
          </section>
        </div>
      </section>
    </div>
  `;
}

async function openSummaryArticle(articleId, { feedId = null } = {}) {
  if (!articleId) return;
  let article = articleById.get(articleId) || null;
  if (!article || !article.readerHtml) {
    try {
      const full = await getArticle(articleId);
      if (full && typeof full === 'object') {
        if (!full.feedId && feedId) full.feedId = feedId;
        registerArticle(full);
        article = articleById.get(articleId) || full;
      }
    } catch {
      showToast('Could not open article');
      return;
    }
  }
  if (!article) {
    showToast('Could not open article');
    return;
  }
  if (feedId && !article.feedId) article.feedId = feedId;
  if (moreBlogId) clearMoreBlogState();
  if (browseOpen || packId || discoveryDeckOpen) clearDiscoveryPageState();
  renderSheet();
  openReaderFor(article, null);
}

function isNetworkSearchFailure(reason) {
  const offlineSignal =
    (typeof navigator !== 'undefined' && navigator.onLine === false) || isOffline;
  return offlineSignal && !Number(reason?.status || 0);
}

function errorMessageForAction(err, fallback) {
  if (err?.payload?.error) return err.payload.error;
  if (err?.status) return fallback;
  if (isOffline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return 'You appear to be offline. Reconnect and try again.';
  }
  return 'Could not reach the server. Try again in a moment.';
}

function localSearchTokens(q) {
  return String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
}

function dedupeArticleResults(items, existing = []) {
  const seenIds = new Set(
    existing.map((item) => item?.id).filter(Boolean)
  );
  const seenUrls = new Set(
    existing
      .map((item) => String(item?.canonicalUrl || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const output = [];
  for (const item of items || []) {
    if (!item || !item.id) continue;
    const url = String(item.canonicalUrl || '').trim().toLowerCase();
    if (seenIds.has(item.id) || (url && seenUrls.has(url))) continue;
    seenIds.add(item.id);
    if (url) seenUrls.add(url);
    output.push(item);
  }
  return output;
}

function localCachedArticleResults(q, tokens) {
  if (!tokens.length) return [];
  const seen = new Set();
  const candidates = [];
  const add = (item) => {
    if (item && item.id && !seen.has(item.id)) {
      seen.add(item.id);
      candidates.push(item);
    }
  };
  deck.forEach(add);
  savedItemsList.forEach(add);
  likedItemsList.forEach(add);
  articleById.forEach(add);
  return candidates
    .filter((article) => {
      const blog = resolveBlogForArticle(article);
      const haystack = [
        article.title,
        article.hookExcerpt,
        article.author,
        blog?.title,
        blog?.domain,
        article.feedTitle,
        ...(Array.isArray(article.topics) ? article.topics : [])
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    })
    .slice(0, 20)
    .map((article) => ({ ...article, blog: resolveBlogForArticle(article) }));
}

function localCachedFeedResults(q, tokens) {
  if (!tokens.length) return [];
  return Array.from(blogById.values())
    .filter((blog) => {
      const haystack = [
        blog.title,
        blog.domain,
        blog.bio,
        ...(Array.isArray(blog.topics) ? blog.topics : [])
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    })
    .slice(0, 12);
}

function renderSearchResultsHtml() {
  const q = searchQuery.trim();
  if (!q) {
    return `<p class="search-state">Search articles and blogs by title, topic, or writer.</p>`;
  }
  if (searchLoading) {
    return `<p class="search-state" role="status">Searching…</p>`;
  }
  const hasArticles = searchResults.length > 0;
  const hasBlogs = searchBlogResults.length > 0;
  const errorParts = [searchError, searchBlogsError].filter(Boolean);
  let html = '';
  if (searchOffline && (hasArticles || hasBlogs)) {
    html += `<p class="search-state" role="status">Showing cached results while offline.</p>`;
  }
  if (hasBlogs) {
    html += `
      <section class="search-section" aria-label="Blog results">
        <h3 class="search-section-title">Blogs <span class="search-section-count">${searchBlogResults.length}${
          searchBlogsHasMore ? '+' : ''
        }</span></h3>
        <div class="search-section-list">
          ${searchBlogResults
            .map((blog) => {
              const count = Number(blog.articleCount) || 0;
              return `
                <button
                  type="button"
                  class="list-row search-result-row"
                  data-action="open-creator-profile"
                  data-blog-id="${esc(blog.id)}"
                >
                  <span class="search-result-body">
                    <span class="list-row-title" dir="auto">${esc(blog.title || 'Untitled Blog')}</span>
                    <span class="list-row-sub" dir="auto">${esc(blog.domain || '')}${count ? ` · ${count} ${count === 1 ? 'post' : 'posts'}` : ''}</span>
                  </span>
                  ${icon('chevRight', { size: 16 })}
                </button>
              `;
            })
            .join('')}
        </div>
        ${
          searchBlogsHasMore
            ? `<div class="search-more search-more-inline">
                 <button
                   type="button"
                   class="btn-secondary"
                   data-action="load-more-search-blogs"
                   ${searchBlogsLoadingMore ? 'disabled' : ''}
                 >
                   ${searchBlogsLoadingMore ? 'Loading…' : 'Load more blogs'}
                 </button>
               </div>`
            : ''
        }
      </section>
    `;
  }
  if (searchBlogsError) {
    html += `<p class="search-state" role="alert">${esc(searchBlogsError)}</p>`;
  }
  if (hasArticles) {
    html += `
      <section class="search-section" aria-label="Article results">
        <h3 class="search-section-title">Articles <span class="search-section-count">${searchResults.length}${
          searchHasMore ? '+' : ''
        }</span></h3>
        <div class="search-section-list">
          ${searchResults
            .map((item) => {
              const blog = item?.blog || resolveBlogForArticle(item);
              const mins = Number(item?.estimatedReadMinutes) || 1;
              return `
                <button
                  type="button"
                  class="list-row search-result-row"
                  data-action="open-search-result"
                  data-article-id="${esc(item.id)}"
                >
                  <span class="search-result-body">
                    <span class="list-row-title" dir="auto">${esc(item.title || 'Untitled')}</span>
                    <span class="list-row-sub" dir="auto">${esc(blog?.title || item.feedTitle || '')} · ${mins} min read</span>
                  </span>
                  ${icon('chevRight', { size: 16 })}
                </button>
              `;
            })
            .join('')}
        </div>
      </section>
    `;
  }
  if (searchError) {
    html += `<p class="search-state" role="alert">${esc(searchError)}</p>`;
  }
  if (hasArticles && searchHasMore) {
    html += `
      <div class="search-more">
        <button
          type="button"
          class="btn-secondary"
          data-action="load-more-search"
          ${searchLoadingMore ? 'disabled' : ''}
        >
          ${searchLoadingMore ? 'Loading…' : 'Load more articles'}
        </button>
      </div>
    `;
  }
  if (!hasArticles && !hasBlogs && errorParts.length === 0) {
    html = searchOffline
      ? `<p class="search-state">Offline — no cached articles or blogs matched “${esc(q)}”. Reconnect to search your feeds.</p>`
      : `<p class="search-state">No articles or blogs matched “${esc(q)}”.</p>`;
  }
  return html || `<p class="search-state" role="alert">Search is unavailable right now. Please try again.</p>`;
}

function patchSearchResults() {
  const container = document.getElementById('search-results');
  if (!container) return;
  container.innerHTML = renderSearchResultsHtml();
}

async function runSearch(query, { append = false } = {}) {
  const q = String(query || '').trim();
  if (append) {
    if (searchLoadingMore || !searchHasMore) return;
    const token = searchRequestToken;
    const appendToken = ++searchArticleAppendToken;
    searchLoadingMore = true;
    searchError = '';
    patchSearchResults();
    const offset = searchArticleOffset;
    try {
      const data = await searchArticles(q, { limit: 20, offset });
      if (token !== searchRequestToken || appendToken !== searchArticleAppendToken || !searchOpen) return;
      const results = Array.isArray(data) ? data : data?.results || [];
      results.forEach((item) => {
        if (item && item.id) registerArticle(item);
      });
      searchArticleOffset += results.length;
      searchResults = [...searchResults, ...dedupeArticleResults(results, searchResults)];
      searchHasMore = Boolean(data?.hasMore);
    } catch {
      if (token !== searchRequestToken || appendToken !== searchArticleAppendToken || !searchOpen) return;
      searchError = 'Could not load more results right now. Please try again.';
    } finally {
      if (token === searchRequestToken && appendToken === searchArticleAppendToken && searchOpen) {
        searchLoadingMore = false;
        patchSearchResults();
      }
    }
    return;
  }
  const token = ++searchRequestToken;
  if (!q) {
    searchLoading = false;
    searchLoadingMore = false;
    searchHasMore = false;
    searchArticleOffset = 0;
    searchBlogsHasMore = false;
    searchBlogsLoadingMore = false;
    searchError = '';
    searchBlogsError = '';
    searchResults = [];
    searchBlogResults = [];
    patchSearchResults();
    return;
  }
  searchLoading = true;
  searchLoadingMore = false;
  searchHasMore = false;
  searchBlogsHasMore = false;
  searchBlogsLoadingMore = false;
  searchOffline = false;
  searchError = '';
  searchBlogsError = '';
  patchSearchResults();
  const [articlesRes, blogsRes] = await Promise.allSettled([
    searchArticles(q, { limit: 20, offset: 0 }),
    searchFeeds(q, 12, 0)
  ]);
  if (token !== searchRequestToken || !searchOpen) return;
  const tokens = localSearchTokens(q);
  let offlineFallback = false;
  let articles = null;
  let blogs = null;
  if (articlesRes.status === 'fulfilled') {
    const data = articlesRes.value;
    const results = Array.isArray(data) ? data : data?.results || [];
    results.forEach((item) => {
      if (item && item.id) registerArticle(item);
    });
    searchArticleOffset = results.length;
    articles = dedupeArticleResults(results);
    searchHasMore = Boolean(data?.hasMore);
  } else if (isNetworkSearchFailure(articlesRes.reason)) {
    articles = dedupeArticleResults(localCachedArticleResults(q, tokens));
    offlineFallback = true;
    searchArticleOffset = 0;
  }
  if (blogsRes.status === 'fulfilled') {
    const data = blogsRes.value;
    const feeds = Array.isArray(data) ? data : data?.feeds || [];
    feeds.forEach((feed) => {
      if (feed && feed.id) registerBlog(feed);
    });
    blogs = feeds.filter((feed) => feed && feed.id);
    searchBlogsHasMore = Boolean(data?.hasMore);
  } else if (isNetworkSearchFailure(blogsRes.reason)) {
    blogs = localCachedFeedResults(q, tokens);
    offlineFallback = true;
    searchBlogsHasMore = false;
  }
  searchOffline = offlineFallback;
  searchResults = articles || [];
  searchBlogResults = blogs || [];
  if (articles === null && blogs === null) {
    searchError = 'Search is unavailable right now. Please try again.';
  } else {
    if (articles === null) searchError = 'Article search is unavailable right now.';
    if (blogs === null) searchBlogsError = 'Blog search is unavailable right now.';
  }
  searchLoading = false;
  if (token === searchRequestToken && searchOpen) patchSearchResults();
}

async function loadMoreSearchBlogs() {
  if (searchBlogsLoadingMore || !searchBlogsHasMore) return;
  const q = searchQuery.trim();
  if (!q) return;
  const token = searchRequestToken;
  const appendToken = ++searchBlogAppendToken;
  searchBlogsLoadingMore = true;
  searchBlogsError = '';
  patchSearchResults();
  const offset = searchBlogResults.length;
  try {
    const data = await searchFeeds(q, 12, offset);
    if (token !== searchRequestToken || appendToken !== searchBlogAppendToken || !searchOpen) return;
    const feeds = Array.isArray(data) ? data : data?.feeds || [];
    feeds.forEach((feed) => {
      if (feed && feed.id) registerBlog(feed);
    });
    const seen = new Set(searchBlogResults.map((blog) => blog.id));
    searchBlogResults = [
      ...searchBlogResults,
      ...feeds.filter((feed) => feed && feed.id && !seen.has(feed.id))
    ];
    searchBlogsHasMore = Boolean(data?.hasMore);
  } catch {
    if (token !== searchRequestToken || appendToken !== searchBlogAppendToken || !searchOpen) return;
    searchBlogsError = 'Could not load more blogs right now. Please try again.';
  } finally {
    if (token === searchRequestToken && appendToken === searchBlogAppendToken && searchOpen) {
      searchBlogsLoadingMore = false;
      patchSearchResults();
    }
  }
}

function scheduleSearch() {
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = null;
  const q = searchQuery.trim();
  searchRequestToken += 1;
  searchLoading = Boolean(q);
  searchLoadingMore = false;
  searchHasMore = false;
  searchArticleOffset = 0;
  searchBlogsHasMore = false;
  searchBlogsLoadingMore = false;
  searchOffline = false;
  searchError = '';
  searchBlogsError = '';
  if (!q) {
    searchResults = [];
    searchBlogResults = [];
    patchSearchResults();
    return;
  }
  patchSearchResults();
  const token = searchRequestToken;
  searchDebounceTimer = setTimeout(() => {
    if (!searchOpen || token !== searchRequestToken) return;
    runSearch(q);
  }, 250);
}

function syncSearchViewportHeight() {
  const panel = document.querySelector('.search-panel');
  if (!panel || !window.visualViewport) return;
  const available = Math.max(220, Math.floor(window.visualViewport.height - 96));
  panel.style.maxHeight = `${Math.min(760, available)}px`;
}

function openSearchSheet(initialQuery = '') {
  if (!isAuthenticatedStreamActive()) return;
  captureFocusForModal();
  if (moreSheetArticleId) moreSheetArticleId = null;
  if (creatorFeedId) clearCreatorProfileState();
  if (moreBlogId) clearMoreBlogState();
  if (savedShelfOpen) savedShelfOpen = false;
  if (tuneDrawerOpen || settingsOpen) closeTuneDrawerState();
  if (profileOpen) closeProfileState();
  if (publicProfileUsername) closePublicProfileState();
  if (browseOpen || packId || discoveryDeckOpen) clearDiscoveryPageState();
  if (accountOpen) accountOpen = false;
  pushOrReplaceUiLayer('search');
  searchOpen = true;
  searchQuery = String(initialQuery || '');
  searchResults = [];
  searchArticleOffset = 0;
  searchBlogResults = [];
  searchBlogsError = '';
  searchLoading = false;
  searchLoadingMore = false;
  searchHasMore = false;
  searchBlogsHasMore = false;
  searchBlogsLoadingMore = false;
  searchOffline = false;
  searchError = '';
  searchRequestToken += 1;
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = null;
  renderSheet();
  syncBackgroundInert();
  focusInsideModal(sheetMount);
  if (searchQuery.trim()) scheduleSearch();
  requestAnimationFrame(() => {
    syncSearchViewportHeight();
    const input = document.getElementById('search-input');
    if (input instanceof HTMLInputElement) input.focus({ preventScroll: true });
  });
}

function openSearchResult(articleId) {
  const article = articleById.get(articleId);
  if (!article) return;
  const returnToSearchQuery = searchQuery.trim();
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = null;
  searchRequestToken += 1;
  searchOpen = false;
  searchLoading = false;
  renderSheet();
  openReaderFor(article, null, { returnToSearchQuery });
}

function isClientActionError(err) {
  return Boolean(err?.status && err.status >= 400 && err.status < 500);
}

function nextActionToken(key) {
  const token = (actionTokens.get(key) || 0) + 1;
  actionTokens.set(key, token);
  return token;
}

function isLatestAction(key, token) {
  return actionTokens.get(key) === token;
}

function patchReaderActionUi(articleId) {
  if (!readerState || readerState.articleId !== articleId) return;
  const liked = state.likedIds.includes(articleId);
  const saved = state.savedIds.includes(articleId);
  readerMount
    .querySelectorAll(
      `.reader-action-item[data-action="toggle-like"][data-article-id="${CSS.escape(articleId)}"]`
    )
    .forEach((btn) => {
      const label = btn.querySelector('span');
      if (label) label.textContent = liked ? 'Liked' : 'Like';
      const svg = btn.querySelector('svg');
      if (svg) svg.outerHTML = icon(liked ? 'heartFilled' : 'heart', { size: 17 });
    });
  const saveBtn = document.getElementById('reader-save-btn');
  if (saveBtn && saveBtn.getAttribute('data-article-id') === articleId) {
    saveBtn.classList.toggle('is-saved', saved);
    saveBtn.setAttribute('aria-pressed', saved ? 'true' : 'false');
    saveBtn.setAttribute('aria-label', saved ? 'Remove from Saved' : 'Save article');
    saveBtn.innerHTML = icon(saved ? 'bookmarkFilled' : 'bookmark', { size: 17 });
  }
}

function toggleLike(articleId, { withBurst = false } = {}) {
  const article = articleById.get(articleId);
  if (!article) return;
  const exists = state.likedIds.includes(articleId);
  const previousLiked = [...state.likedIds];
  const token = nextActionToken(`like:${articleId}`);
  const nextLiked = exists
    ? state.likedIds.filter((id) => id !== articleId)
    : [articleId, ...state.likedIds];

  persistTastePatch({ likedIds: nextLiked });
  postEvent({
    articleId: article.id,
    feedId: article.feedId,
    signal: exists ? 'unlike' : 'like'
  }).catch((err) => {
    if (!isClientActionError(err) || !isLatestAction(`like:${articleId}`, token)) return;
    persistTastePatch({ likedIds: previousLiked }, { localOnly: true });
    renderStream();
    patchReaderActionUi(articleId);
    if (profileOpen || (savedShelfOpen && savedView === 'liked')) renderSheet();
    showToast('Could not update Like. Try again.');
  });

  if (withBurst && !exists) {
    const stage = document.getElementById('card-stage');
    if (stage) {
      const burst = document.createElement('div');
      burst.className = 'heart-burst';
      burst.innerHTML = icon('heartFilled', { size: 74 });
      stage.appendChild(burst);
      setTimeout(() => burst.remove(), 700);
    }
  } else if (exists) {
    showToast('Removed Like', {
      undoLabel: 'Undo',
      onUndo: () => toggleLike(articleId)
    });
  } else {
    showToast('Liked post');
  }
  const nowLiked = state.likedIds.includes(articleId);
  readerMount
    .querySelectorAll(
      `.reader-action-item[data-action="toggle-like"][data-article-id="${CSS.escape(articleId)}"]`
    )
    .forEach((btn) => {
      const label = btn.querySelector('span');
      if (label) label.textContent = nowLiked ? 'Liked' : 'Like';
      const svg = btn.querySelector('svg');
      if (svg) svg.outerHTML = icon(nowLiked ? 'heartFilled' : 'heart', { size: 17 });
    });
  if (profileOpen) {
    if (exists) {
      likedItemsList = likedItemsList.filter((item) => (item.id || item.articleId) !== articleId);
    } else {
      refreshLikedShelf();
    }
    renderSheet();
  } else if (savedShelfOpen && savedView === 'liked') {
    if (exists) {
      likedItemsList = likedItemsList.filter((item) => (item.id || item.articleId) !== articleId);
      patchSavedResultsAndCount();
    } else {
      refreshLikedShelf();
    }
  }
  updateDockStates();
}

function triggerDoubleTapLike() {
  const card = currentCard();
  if (!card) return;
  const already = state.likedIds.includes(card.id);
  if (already) {
    const stage = document.getElementById('card-stage');
    if (stage) {
      const burst = document.createElement('div');
      burst.className = 'heart-burst';
      burst.innerHTML = icon('heartFilled', { size: 74 });
      stage.appendChild(burst);
      setTimeout(() => burst.remove(), 700);
    }
    return;
  }
  toggleLike(card.id, { withBurst: true });
}

function toggleSave(articleId) {
  const article = articleById.get(articleId);
  const exists = state.savedIds.includes(articleId);
  const nextSaved = exists
    ? state.savedIds.filter((id) => id !== articleId)
    : [articleId, ...state.savedIds];

  const previousSaved = [...state.savedIds];
  const token = nextActionToken(`save:${articleId}`);
  persistTastePatch({ savedIds: nextSaved });
  if (article) {
    postEvent({
      articleId: article.id,
      feedId: article.feedId,
      signal: exists ? 'unsave' : 'save'
    }).catch((err) => {
      if (!isClientActionError(err) || !isLatestAction(`save:${articleId}`, token)) return;
      persistTastePatch({ savedIds: previousSaved }, { localOnly: true });
      renderStream();
      patchReaderActionUi(articleId);
      if (profileOpen || savedShelfOpen) renderSheet();
      showToast('Could not update Saved. Try again.');
    });
  }

  if (exists) {
    showToast('Removed from Saved', {
      undoLabel: 'Undo',
      onUndo: () => {
        toggleSave(articleId);
      }
    });
  } else {
    showToast('Saved to your shelf');
  }
  updateDockStates();

  if (readerState && readerState.articleId === articleId) {
    const saveBtn = document.getElementById('reader-save-btn');
    if (saveBtn) {
      const nowSaved = !exists;
      saveBtn.classList.toggle('is-saved', nowSaved);
      saveBtn.setAttribute('aria-pressed', nowSaved ? 'true' : 'false');
      saveBtn.setAttribute('aria-label', nowSaved ? 'Remove from Saved' : 'Save article');
      saveBtn.innerHTML = icon(nowSaved ? 'bookmarkFilled' : 'bookmark', { size: 17 });
    }
  }
  if (profileOpen) {
    const focusBefore = captureFocusDescriptor();
    if (exists) {
      savedItemsList = savedItemsList.filter((item) => (item.articleId || item.id) !== articleId);
    } else if (article && !savedItemsList.some((item) => (item.id || item.articleId) === articleId)) {
      savedItemsList = [article, ...savedItemsList];
    }
    renderSheet();
    if (focusBefore && focusBefore.rootId === 'overlay-sheet' && !restoreFocusDescriptor(focusBefore)) {
      const fallback = sheetMount.querySelector('.sheet-panel button:not([disabled]), .sheet-panel [href]');
      if (fallback instanceof HTMLElement) fallback.focus({ preventScroll: true });
    }
  } else if (savedShelfOpen) {
    if (exists) {
      const focusBefore = captureFocusDescriptor();
      savedItemsList = savedItemsList.filter((item) => (item.articleId || item.id) !== articleId);
      renderSheet();
      if (focusBefore && focusBefore.rootId === 'overlay-sheet' && !restoreFocusDescriptor(focusBefore)) {
        const fallback = sheetMount.querySelector('.sheet-panel button:not([disabled]), .sheet-panel [href]');
        if (fallback instanceof HTMLElement) fallback.focus({ preventScroll: true });
      }
    } else if (article) {
      if (!savedItemsList.some((item) => (item.id || item.articleId) === articleId)) {
        savedItemsList = [article, ...savedItemsList];
      }
      renderSheet();
    } else {
      refreshSavedShelf();
    }
  }
}

async function toggleFollowBlog(feedId, { quiet = false } = {}) {
  if (!feedId) return;
  const blog = blogById.get(feedId);
  const exists = state.followedFeedIds.includes(feedId);
  const nextFollowed = exists
    ? state.followedFeedIds.filter((id) => id !== feedId)
    : [...state.followedFeedIds, feedId];

  const wasPickerVisible = isStarterFollowVisible();
  if (wasPickerVisible) followingPickerOpen = true;
  const focusDesc = captureFocusDescriptor();

  const previousFollowed = [...state.followedFeedIds];
  const token = nextActionToken(`follow:${feedId}`);
  persistTastePatch({ followedFeedIds: nextFollowed }, { localOnly: true });
  invalidateStreamCaches(['following']);

  if (!quiet) {
    if (exists) {
      showToast(`Unfollowed ${blog?.title || 'blog'}`, {
        undoLabel: 'Undo',
        onUndo: () => {
          toggleFollowBlog(feedId).catch(() => {});
        }
      });
    } else {
      showToast(`Following ${blog?.title || 'blog'}`, {
        undoLabel: 'Undo',
        onUndo: () => {
          toggleFollowBlog(feedId).catch(() => {});
        }
      });
    }
  }

  if (wasPickerVisible) {
    // Keep the starter picker open while following multiple blogs; update in place.
    const count = state.followedFeedIds.length;
    document.querySelectorAll('[data-starter-follow-count]').forEach((el) => {
      el.textContent = `${count} ${count === 1 ? 'blog' : 'blogs'} followed`;
    });
    document.querySelectorAll('.starter-follow-card .discovery-card-sub').forEach((el) => {
      el.textContent = starterFollowSubcopy(count);
    });
    document.querySelectorAll('.starter-follow-card [data-action="follow-blog"]').forEach((btn) => {
      const id = btn.getAttribute('data-blog-id');
      const nowFollowing = state.followedFeedIds.includes(id);
      btn.classList.toggle('is-following', nowFollowing);
      btn.setAttribute('aria-pressed', nowFollowing ? 'true' : 'false');
      const label = btn.querySelector('span');
      if (label) label.textContent = nowFollowing ? 'Following' : 'Follow';
      const svg = btn.querySelector('svg');
      if (svg) svg.outerHTML = icon(nowFollowing ? 'following' : 'follow', { size: 14 });
    });
    const finishBtn = document.querySelector(
      '.starter-follow-card [data-action="finish-following-setup"]'
    );
    if (finishBtn) finishBtn.disabled = count === 0;
    if (isTuneSurfaceOpen()) renderSheet();
    try {
      await postEvent({
        articleId: null,
        feedId,
        signal: exists ? 'unfollow-blog' : 'follow-blog'
      });
    } catch (err) {
      if (isClientActionError(err) && isLatestAction(`follow:${feedId}`, token)) {
        persistTastePatch({ followedFeedIds: previousFollowed }, { localOnly: true });
        invalidateStreamCaches(['following']);
        if (isTuneSurfaceOpen()) renderSheet();
        renderStream();
        showToast('Could not update Follow. Try again.');
      }
      // Offline queue handles retry
    }
    return;
  }

  if (streamMode === 'following' || scopedBlogId) {
    renderStream();
    restoreFocusDescriptor(focusDesc);
  }
  // Update inline follow buttons in sheets/footers without losing focus.
  document.querySelectorAll(`[data-action="follow-blog"][data-blog-id="${CSS.escape(feedId)}"]`).forEach((btn) => {
    const nowFollowing = !exists;
    btn.classList.toggle('is-following', nowFollowing);
    btn.setAttribute('aria-pressed', nowFollowing ? 'true' : 'false');
    const isReaderAction = btn.classList.contains('reader-action-item');
    const label = btn.querySelector('span');
    if (label) {
      label.textContent = isReaderAction
        ? nowFollowing
          ? 'Following blog'
          : 'Follow blog'
        : nowFollowing
        ? 'Following'
        : 'Follow';
    }
    const svg = btn.querySelector('svg');
    if (svg) {
      svg.outerHTML = icon(nowFollowing ? 'following' : 'follow', {
        size: isReaderAction ? 17 : 14
      });
    }
  });
  if (isTuneSurfaceOpen()) renderSheet();
  if (creatorFeedId) renderSheet();
  if (packId) patchPackFollowUi();

  try {
    await postEvent({
      articleId: null,
      feedId,
      signal: exists ? 'unfollow-blog' : 'follow-blog'
    });
    if (streamMode === 'following' && !scopedBlogId && !isStarterFollowVisible()) {
      const card = currentCard();
      await loadActiveDeck({
        restorePostId: card?.id || null,
        restoreSlide: slideIndex
      });
    }
  } catch (err) {
    if (isClientActionError(err) && isLatestAction(`follow:${feedId}`, token)) {
      persistTastePatch({ followedFeedIds: previousFollowed }, { localOnly: true });
      invalidateStreamCaches(['following']);
      renderStream();
      if (isTuneSurfaceOpen() || creatorFeedId || packId) renderSheet();
      showToast('Could not update Follow. Try again.');
    }
    // Offline queue handles retry
  }
}

function lessLikeThis(article) {
  if (!article) return;
  const removedId = article.id;
  dismissedSessionIds.add(removedId);
  postEvent({ articleId: removedId, feedId: article.feedId, signal: 'less-like-this' }).catch(() => {});

  const prevIdx = postIndex;
  const removedArticle = article;
  deck = deck.filter((c) => c.id !== removedId);
  if (postIndex >= deck.length && !hasBlogrollCard()) {
    postIndex = Math.max(0, deck.length - 1);
  }
  slideIndex = 0;
  saveCurrentStreamToCache();
  renderStream();

  showToast('Showing fewer like this', {
    undoLabel: 'Undo',
    onUndo: () => {
      dismissedSessionIds.delete(removedId);
      postEvent({ articleId: removedId, feedId: article.feedId, signal: 'undo-less' }).catch(() => {});
      // Reinsert the removed card into the current deck without restoring a stale snapshot.
      if (removedArticle && !deck.some((c) => c && c.id === removedId)) {
        const insertAt = Math.max(0, Math.min(prevIdx, deck.length));
        deck = [...deck.slice(0, insertAt), removedArticle, ...deck.slice(insertAt)];
      }
      postIndex = Math.min(prevIdx, Math.max(0, deck.length - 1));
      slideIndex = 0;
      saveCurrentStreamToCache();
      renderStream();
    }
  });
}

async function toggleMuteBlog(feedId) {
  if (!feedId) return;
  const blog = blogById.get(feedId);
  const exists = state.mutedFeedIds.includes(feedId);
  const prevMuted = [...state.mutedFeedIds];
  const prevFollowed = [...state.followedFeedIds];
  const wasFollowing = prevFollowed.includes(feedId);
  const nextMuted = exists
    ? prevMuted.filter((id) => id !== feedId)
    : [...prevMuted, feedId];
  const nextFollowed = !exists
    ? prevFollowed.filter((id) => id !== feedId)
    : prevFollowed;

  persistTastePatch({ mutedFeedIds: nextMuted, followedFeedIds: nextFollowed });
  invalidateStreamCaches();

  const signalPromise = (async () => {
    try {
      await postEvent({
        articleId: null,
        feedId,
        signal: exists ? 'unmute-blog' : 'mute-blog'
      });
      if (!exists && wasFollowing) {
        // Backend mute-blog also drops the follow; emit explicitly for clarity.
        await postEvent({ articleId: null, feedId, signal: 'unfollow-blog' });
      }
    } catch {}
  })();

  if (!exists && readerState && articleById.get(readerState.articleId)?.feedId === feedId) {
    readerState = null;
    renderReader();
  }
  if (!exists && scopedBlogId === feedId) {
    if (moreBlogId === feedId) {
      // Keep the scoped blog stream open while its More sheet is showing;
      // muting hides it from ranked streams and can be undone in place.
      renderStream();
    } else {
      await exitBlogStream();
    }
  } else if (!exists) {
    deck = deck.filter((c) => c.feedId !== feedId);
    postIndex = Math.min(postIndex, Math.max(0, deck.length - 1));
    slideIndex = 0;
    saveCurrentStreamToCache();
    renderStream();
  } else {
    // Unmuted: sync the server signal, then refresh the active deck if visible.
    await signalPromise;
    if (state.onboardingComplete) {
      if (isStarterFollowVisible()) {
        renderStream();
      } else {
        const card = currentCard();
        await loadActiveDeck({
          restorePostId: card?.id || null,
          restoreSlide: slideIndex
        });
      }
    }
  }

  if (isTuneSurfaceOpen()) renderSheet();
  if (creatorFeedId) renderSheet();
  if (moreBlogId) renderSheet();
  syncBackgroundInert();

  if (!exists) {
    showToast(`Muted ${blog?.title || 'blog'}`, {
      undoLabel: 'Undo',
      onUndo: async () => {
        const followedBeforeUndo = state.followedFeedIds.includes(feedId);
        const shouldFollow = prevFollowed.includes(feedId);
        // Restore only this feed's membership so newer changes to other feeds survive.
        const restoredMuted = prevMuted.includes(feedId)
          ? Array.from(new Set([...state.mutedFeedIds, feedId]))
          : state.mutedFeedIds.filter((id) => id !== feedId);
        const restoredFollowed = shouldFollow
          ? Array.from(new Set([...state.followedFeedIds, feedId]))
          : state.followedFeedIds.filter((id) => id !== feedId);
        persistTastePatch(
          { mutedFeedIds: restoredMuted, followedFeedIds: restoredFollowed },
          { localOnly: true }
        );
        invalidateStreamCaches();
        try {
          await putTaste({ mutedFeedIds: restoredMuted, followedFeedIds: restoredFollowed });
        } catch {}
        try {
          await postEvent({ articleId: null, feedId, signal: 'unmute-blog' });
          if (shouldFollow && !followedBeforeUndo) {
            await postEvent({ articleId: null, feedId, signal: 'follow-blog' });
          } else if (!shouldFollow && followedBeforeUndo) {
            await postEvent({ articleId: null, feedId, signal: 'unfollow-blog' });
          }
        } catch {}
        if (isTuneSurfaceOpen() || creatorFeedId) renderSheet();
        syncBackgroundInert();
        if (!state.onboardingComplete) {
          renderOnboarding();
          return;
        }
        if (isStarterFollowVisible()) {
          renderStream();
          return;
        }
        const restoreCard = currentCard();
        await loadActiveDeck({
          restorePostId: restoreCard?.id || null,
          restoreSlide: slideIndex
        });
        if (isTuneSurfaceOpen() || creatorFeedId) renderSheet();
      }
    });
  } else {
    showToast(`Unmuted ${blog?.title || 'blog'}`);
  }
}

function updateDockStates() {
  const card = currentCard();
  if (!card) return;
  const dock = document.querySelector('.card-dock');
  if (!dock) return;
  const isLiked = state.likedIds.includes(card.id);
  const isSaved = state.savedIds.includes(card.id);
  const likeBtn = dock.querySelector('[data-action="toggle-like"]');
  const saveBtn = dock.querySelector('[data-action="toggle-save"]');
  if (likeBtn) {
    likeBtn.classList.toggle('is-liked', isLiked);
    likeBtn.setAttribute('aria-pressed', isLiked ? 'true' : 'false');
    const lbl = likeBtn.querySelector('span');
    if (lbl) lbl.textContent = isLiked ? 'Liked' : 'Like';
    const svg = likeBtn.querySelector('svg');
    if (svg) svg.outerHTML = icon(isLiked ? 'heartFilled' : 'heart', { size: 17 });
  }
  if (saveBtn) {
    saveBtn.classList.toggle('is-saved', isSaved);
    saveBtn.setAttribute('aria-pressed', isSaved ? 'true' : 'false');
    const lbl = saveBtn.querySelector('span');
    if (lbl) lbl.textContent = isSaved ? 'Saved' : 'Save';
    const svg = saveBtn.querySelector('svg');
    if (svg) svg.outerHTML = icon(isSaved ? 'bookmarkFilled' : 'bookmark', { size: 17 });
  }
}

/* ============================================================
   SYNC STATUS & MANUAL REFRESH POLLING
   ============================================================ */
function stopStatusPolling() {
  statusPollToken += 1;
  if (statusPollTimer) {
    clearTimeout(statusPollTimer);
    statusPollTimer = null;
  }
}

function isStatusSyncing(statusObj) {
  return Boolean(
    statusObj &&
      (statusObj.status === 'syncing' ||
        statusObj.syncing === true ||
        statusObj.activeJob)
  );
}

function getCachedCardCount() {
  const raw = syncStatus?.cachedArticleCount ?? syncStatus?.cachedDeckCount;
  if (raw !== undefined && raw !== null && Number.isFinite(Number(raw))) return Number(raw);
  return deck.length;
}

function getLocalCachedPostCount() {
  const prefix = 'riffle_cache_deck_v1:';
  const countFromRaw = (raw) => {
    if (!raw) return 0;
    try {
      const data = JSON.parse(raw);
      if (Array.isArray(data)) return data.length;
      for (const field of ['cards', 'articles', 'items']) {
        if (Array.isArray(data?.[field])) return data[field].length;
      }
    } catch {}
    return 0;
  };
  try {
    let max = 0;
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix)) {
        max = Math.max(max, countFromRaw(localStorage.getItem(key)));
      }
    }
    if (max > 0) return max;
  } catch {}
  return Array.isArray(deck) ? deck.length : 0;
}

function formatSyncSummary() {
  const active = syncStatus?.activeJob;
  if (refreshInProgress || isStatusSyncing(syncStatus)) {
    const elapsed = refreshStartedAt
      ? `${((performance.now() - refreshStartedAt) / 1000).toFixed(1)}s`
      : '';
    if (
      active &&
      Number.isFinite(active.totalCount) &&
      active.totalCount > 0 &&
      Number.isFinite(active.completedCount)
    ) {
      return `Refreshing feeds… ${active.completedCount}/${active.totalCount}${elapsed ? ` (${elapsed})` : ''}`;
    }
    return `Refreshing feeds…${elapsed ? ` (${elapsed})` : ''}`;
  }

  if (syncStatus?.status === 'offline' || syncStatus?.offline || isOffline) {
    const cached = getLocalCachedPostCount();
    if (cached > 0) {
      return `Offline — ${countLabel(cached, 'post')} available in this stream`;
    }
    return 'Offline — no stream cached yet';
  }

  const count = getCachedCardCount();
  const lastAt = syncStatus?.lastCompletedAt || syncStatus?.lastRefreshedAt;
  const timeText = lastAt ? `Last sync ${formatRelativeTime(lastAt)}` : 'Ready';
  const degraded = Number(syncStatus?.degradedFeedCount || 0);
  const degradedNote =
    degraded > 0
      ? ` · ${degraded} ${degraded === 1 ? 'feed needs' : 'feeds need'} attention`
      : '';
  return `${countLabel(count, 'article')} synced · ${timeText}${degradedNote}`;
}

function patchSyncStatusBox() {
  patchTopSyncPill();
  patchStreamHealthCard();
  const syncing = refreshInProgress || isStatusSyncing(syncStatus);
  const offline = Boolean(syncStatus?.offline || syncStatus?.status === 'offline' || isOffline);
  document.querySelectorAll('[data-sync-status-box]').forEach((box) => {
    const dot = box.querySelector('.status-dot');
    const textEl = box.querySelector('[data-sync-text]');
    const btn = box.querySelector('[data-action="refresh-feeds"]');
    const cachedEl = box.querySelector('[data-sync-cached]');
    if (dot) {
      dot.classList.toggle('is-syncing', syncing);
      dot.classList.toggle('is-offline', !syncing && offline);
    }
    if (textEl) {
      textEl.textContent = formatSyncSummary();
    }
    if (cachedEl) {
      cachedEl.textContent = healthCachedCountLabel(getLocalCachedPostCount());
    }
    if (btn) {
      btn.disabled = syncing;
      btn.textContent = syncing ? 'Syncing…' : 'Refresh feeds now';
    }
  });
}

async function pollStatusLoop() {
  stopStatusPolling();
  if (!isAuthenticatedStreamActive()) return;
  if (!refreshInProgress && !isStatusSyncing(syncStatus) && !pendingRefreshDeckReload) return;
  const token = statusPollToken;

  try {
    const data = await getStatus();
    if (token !== statusPollToken || !isAuthenticatedStreamActive()) return;
    if (data && typeof data === 'object') {
      syncStatus = { ...syncStatus, ...data };
      isOffline = Boolean(data.offline || data.status === 'offline');
    }
    const offlineNow = Boolean(data?.offline || data?.status === 'offline');
    const stillSyncing = isStatusSyncing(syncStatus);
    if (stillSyncing) pollObservedSyncing = true;
    patchSyncStatusBox();

    if (stillSyncing) {
      if (isAuthenticatedStreamActive()) statusPollTimer = setTimeout(pollStatusLoop, 800);
      return;
    }

    if (offlineNow) {
      const wasRefreshing = refreshInProgress;
      refreshInProgress = false;
      refreshStartedAt = 0;
      pollObservedSyncing = false;
      pendingRefreshDeckReload = false;
      patchSyncStatusBox();
      if (wasRefreshing) showToast('Could not reach server to refresh feeds');
      return;
    }

    const wasRefreshing = refreshInProgress || pollObservedSyncing || pendingRefreshDeckReload;
    const elapsedSec = refreshStartedAt
      ? ((performance.now() - refreshStartedAt) / 1000).toFixed(1)
      : null;
    refreshInProgress = false;
    refreshStartedAt = 0;
    pollObservedSyncing = false;
    pendingRefreshDeckReload = false;
    patchSyncStatusBox();
    if (wasRefreshing) {
      invalidateStreamCaches();
      const card = currentCard();
      await loadActiveDeck({
        restorePostId: card?.id || null,
        restoreSlide: slideIndex
      });
      showToast(elapsedSec ? `Feeds refreshed (${elapsedSec}s)` : 'Feeds refreshed');
      if (isTuneSurfaceOpen()) renderSheet();
    }
  } catch (err) {
    if (err?.status === 401 || err?.status === 403) {
      stopStatusPolling();
      return;
    }
    if (token !== statusPollToken) return;
    if (refreshInProgress) {
      refreshInProgress = false;
      refreshStartedAt = 0;
      patchSyncStatusBox();
    }
  }
}

async function startManualRefresh() {
  if (refreshInProgress) return;
  if (isOffline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    isOffline = true;
    patchSyncStatusBox();
    showToast('You’re offline — reconnect to refresh feeds');
    return;
  }
  refreshInProgress = true;
  refreshStartedAt = performance.now();
  pollObservedSyncing = false;
  pendingRefreshDeckReload = false;
  patchSyncStatusBox();

  try {
    const res = await triggerRefresh();
    const nextStatus = extractStatusObject(res);
    if (nextStatus) {
      syncStatus = { ...syncStatus, ...nextStatus };
    }
    if (isStatusSyncing(syncStatus)) pollObservedSyncing = true;
    patchSyncStatusBox();
    stopStatusPolling();
    if (isAuthenticatedStreamActive()) statusPollTimer = setTimeout(pollStatusLoop, 600);
  } catch (err) {
    refreshInProgress = false;
    refreshStartedAt = 0;
    patchSyncStatusBox();
    if (err?.status === 401 || err?.status === 403) {
      stopStatusPolling();
      return;
    }
    showToast('Could not reach server to refresh feeds');
  }
}

function patchHighlightShelfUi() {
  if (profileOpen) {
    renderSheet();
    return;
  }
  if (savedShelfOpen && savedView === 'highlights') patchSavedResultsAndCount();
}

function patchSavedResultsAndCount() {
  const slot = document.getElementById('saved-page-results');
  if (slot) slot.innerHTML = renderSavedResultsHtml();
  const countEl = sheetMount.querySelector('.saved-page-count');
  if (countEl) {
    countEl.textContent = savedViewCountLabel(savedView, savedViewEntriesCount(savedView));
  }
}

function filteredSavedArticles() {
  const q = savedQuery.trim().toLowerCase();
  return savedItemsList.filter((a) => {
    const mins = Number(a.estimatedReadMinutes || 3);
    if (savedFilter === 'quick' && mins >= 5) return false;
    if (savedFilter === 'deep' && mins < 5) return false;
    if (!q) return true;
    const b = resolveBlogForArticle(a);
    const haystack = [a.title, a.hookExcerpt, b?.title, b?.domain, a.feedTitle, a.feedDomain]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

const SAVED_VIEW_LABELS = {
  articles: 'Saved',
  highlights: 'Highlights',
  liked: 'Liked',
  continue: 'Continue',
  history: 'History'
};

function savedViewRoute(view) {
  if (view === 'highlights') return '/saved/highlights';
  if (view === 'liked') return '/saved/liked';
  if (view === 'continue') return '/saved/continue';
  if (view === 'history') return '/saved/history';
  return '/saved';
}

function savedViewFromPath(path) {
  if (path === '/saved/highlights') return 'highlights';
  if (path === '/saved/liked') return 'liked';
  if (path === '/saved/continue') return 'continue';
  if (path === '/saved/history') return 'history';
  return 'articles';
}

function continueEntriesRaw() {
  const positions = loadReaderPositions();
  return Object.entries(positions)
    .map(([articleId, entry]) => ({
      articleId,
      ratio: Math.max(0, Math.min(1, Number(entry?.ratio) || 0)),
      updatedAt: Number(entry?.updatedAt) || 0,
      title: String(entry?.title || ''),
      canonicalUrl: String(entry?.canonicalUrl || ''),
      feedTitle: String(entry?.feedTitle || ''),
      feedDomain: String(entry?.feedDomain || '')
    }))
    .filter(
      (entry) => entry.articleId && entry.ratio > 0.02 && entry.ratio < 0.98
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function savedViewEntriesCount(view) {
  if (view === 'highlights') return filteredSavedHighlights().length;
  if (view === 'liked') return filteredLikedArticles().length;
  if (view === 'continue') return filteredContinueEntries().length;
  if (view === 'history') return filteredHistoryItems().length;
  return filteredSavedArticles().length;
}

function savedViewCountLabel(view, count) {
  if (view === 'highlights') return `${count} ${count === 1 ? 'highlight' : 'highlights'}`;
  if (view === 'liked') return `${count} liked`;
  if (view === 'continue') return `${count} in progress`;
  if (view === 'history') return `${count} viewed`;
  return `${count} ${count === 1 ? 'article' : 'articles'}`;
}

function filteredLikedArticles() {
  const q = savedQuery.trim().toLowerCase();
  return likedItemsList.filter((a) => {
    if (!q) return true;
    const b = resolveBlogForArticle(a);
    return [a.title, a.hookExcerpt, b?.title, b?.domain].filter(Boolean).join(' ').toLowerCase().includes(q);
  });
}

function filteredContinueEntries() {
  const q = savedQuery.trim().toLowerCase();
  return continueEntriesRaw().filter((entry) => {
    if (!q) return true;
    const article = articleById.get(entry.articleId);
    const b = article ? resolveBlogForArticle(article) : null;
    return [entry.articleId, article?.title, b?.title, b?.domain]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(q);
  });
}

function renderSavedArticleCard({
  blogTitle,
  metaText,
  title,
  hook = '',
  progressHtml = '',
  actionsHtml,
  className = ''
}) {
  const trimmedHook = String(hook || '').replace(/\s+/g, ' ').trim();
  const excerpt = trimmedHook
    ? trimmedHook.length > 190
      ? `${trimmedHook.slice(0, 190).trim()}…`
      : trimmedHook
    : '';
  return `
    <article class="saved-card${className ? ` ${className}` : ''}">
      <div class="saved-card-top">
        <span class="saved-card-blog">${esc(blogTitle)}</span>
        <span class="saved-card-meta">${esc(metaText)}</span>
      </div>
      <h3 class="saved-card-title" dir="auto">${esc(title || 'Untitled')}</h3>
      ${excerpt ? `<p class="saved-card-excerpt" dir="auto">${esc(excerpt)}</p>` : ''}
      ${progressHtml}
      <div class="saved-card-actions">${actionsHtml}</div>
    </article>
  `;
}

function renderLikedPageItemsHtml() {
  if (likedLoading && likedItemsList.length === 0) {
    return `<p class="saved-empty" role="status">Loading liked articles…</p>`;
  }
  if (likedError) return `<p class="saved-empty" role="alert">${esc(likedError)}</p>`;
  const items = filteredLikedArticles();
  if (items.length === 0) {
    return `<p class="saved-empty">${
      savedQuery.trim()
        ? `No liked articles match “${esc(savedQuery.trim())}”.`
        : 'No liked articles yet. Tap Like on any card or in the reader to keep it here.'
    }</p>`;
  }
  return `<div class="saved-grid">${items
    .map((a) => {
      const b = resolveBlogForArticle(a);
      const artId = a.id || a.articleId;
      const safeUrl = safeHttpUrl(a.canonicalUrl);
      const mins = Number(a.estimatedReadMinutes) || 1;
      const actionsHtml = `
        <button type="button" class="btn-primary saved-open-btn" data-action="open-article-from-saved" data-article-id="${esc(artId)}">
          Open
        </button>
        ${
          safeUrl
            ? `<a class="btn-secondary" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">Original</a>`
            : ''
        }
        <button type="button" class="btn-secondary" data-action="toggle-like" data-article-id="${esc(artId)}" aria-label="Remove ${esc(a.title || 'article')} from liked" aria-pressed="true">
          ${icon('heartFilled', { size: 14 })}
          <span>Liked</span>
        </button>
      `;
      return renderSavedArticleCard({
        blogTitle: b?.title || a.feedTitle || 'Liked article',
        metaText: `${mins} min read`,
        title: a.title || 'Untitled',
        hook: a.hookExcerpt,
        actionsHtml
      });
    })
    .join('')}</div>`;
}

function renderContinuePageItemsHtml() {
  const entries = filteredContinueEntries();
  if (continueLoading && entries.length === 0) {
    return `<p class="saved-empty" role="status">Loading reading positions…</p>`;
  }
  if (entries.length === 0) {
    return `<p class="saved-empty">${
      savedQuery.trim()
        ? `No reading positions match “${esc(savedQuery.trim())}”.`
        : 'Nothing in progress yet. Open an article in Full Reader and your place will appear here. Reading positions stay on this device.'
    }</p>`;
  }
  return `<p class="saved-note">Reading positions are saved on this device.</p><div class="saved-grid">${entries
    .map((entry) => {
      const article = articleById.get(entry.articleId);
      const b = article ? resolveBlogForArticle(article) : null;
      const pct = Math.round(entry.ratio * 100);
      const updated = entry.updatedAt ? formatRelativeTime(new Date(entry.updatedAt).toISOString()) : '';
      const safeUrl = safeHttpUrl(article?.canonicalUrl || entry.canonicalUrl);
      const actionsHtml = `
        <button type="button" class="btn-primary saved-open-btn" data-action="open-continue-article" data-article-id="${esc(entry.articleId)}">
          Continue
        </button>
        ${
          safeUrl
            ? `<a class="btn-secondary" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">Original</a>`
            : ''
        }
      `;
      const progressHtml = `
        <div class="continue-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="Reading progress">
          <span class="continue-progress-fill" style="width: ${pct}%"></span>
        </div>
      `;
      return renderSavedArticleCard({
        blogTitle: b?.title || entry.feedTitle || article?.feedTitle || 'Reading position',
        metaText: `${pct}% read${updated ? ` · ${updated}` : ''}`,
        title: article?.title || entry.title || 'Saved reading position',
        progressHtml,
        actionsHtml,
        className: 'continue-card'
      });
    })
    .join('')}</div>`;
}

async function refreshLikedShelf() {
  const token = ++likedShelfToken;
  likedLoading = true;
  likedError = '';
  renderSheetForShelfRefresh({
    profile: profileOpen,
    saved: savedShelfOpen && savedView === 'liked'
  });
  try {
    const data = await getLiked();
    if (token !== likedShelfToken) return;
    const items = Array.isArray(data) ? data : data?.items || [];
    items.forEach((item) => registerArticle(item));
    likedItemsList = items;
  } catch (err) {
    if (token !== likedShelfToken) return;
    const fallback = state.likedIds.map((id) => articleById.get(id)).filter(Boolean);
    likedItemsList = fallback;
    likedError = fallback.length > 0
      ? ''
      : err?.status && err.status < 500
      ? 'Could not load liked articles. Try again.'
      : 'Liked articles are unavailable. Reconnect and try again.';
  } finally {
    if (token === likedShelfToken) {
      likedLoading = false;
      if (profileOpen || (savedShelfOpen && savedView === 'liked')) {
        renderSheetForShelfRefresh({
          profile: profileOpen,
          saved: savedShelfOpen && savedView === 'liked'
        });
        if (document.activeElement === document.body) focusInsideModal(sheetMount);
      }
    }
  }
}

async function refreshContinueShelf() {
  const token = ++continueShelfToken;
  const entries = continueEntriesRaw();
  const queue = entries.filter((entry) => !articleById.has(entry.articleId));
  continueLoading = queue.length > 0;
  renderSheetForShelfRefresh({
    profile: profileOpen,
    saved: savedShelfOpen && savedView === 'continue'
  });
  if (queue.length > 0) {
    const worker = async () => {
      while (queue.length > 0 && token === continueShelfToken) {
        const entry = queue.shift();
        try {
          const full = await getArticle(entry.articleId);
          if (full && token === continueShelfToken) registerArticle(full);
        } catch {}
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(6, queue.length) }, () => worker())
    );
  }
  if (token !== continueShelfToken) return;
  continueLoading = false;
  if (profileOpen || (savedShelfOpen && savedView === 'continue')) {
    renderSheetForShelfRefresh({
      profile: profileOpen,
      saved: savedShelfOpen && savedView === 'continue'
    });
    if (document.activeElement === document.body) focusInsideModal(sheetMount);
  }
}

function renderSavedPageItemsHtml() {
  if (savedLoading && savedItemsList.length === 0) {
    return `<p class="saved-empty">Loading saved articles…</p>`;
  }
  if (savedError && savedItemsList.length === 0) {
    return `<p class="saved-empty" role="alert">${esc(savedError)}</p>`;
  }
  const items = filteredSavedArticles();
  if (items.length === 0) {
    return `<p class="saved-empty">${
      savedQuery.trim()
        ? `No saved articles match “${esc(savedQuery.trim())}”.`
        : savedFilter !== 'all'
        ? `No ${savedFilter === 'quick' ? 'quick' : 'deep'} saved articles yet.`
        : 'No saved articles yet. Tap Save on any card to keep it here.'
    }</p>`;
  }
  return `<div class="saved-grid">${items
    .map((a) => {
      const b = resolveBlogForArticle(a);
      const artId = a.id || a.articleId;
      const safeUrl = safeHttpUrl(a.canonicalUrl);
      const mins = Number(a.estimatedReadMinutes) || 1;
      const savedAt = Date.parse(a.savedAt || '');
      const savedLabel = Number.isFinite(savedAt) ? formatAge(new Date(savedAt).toISOString()) : '';
      const actionsHtml = `
        <button
          type="button"
          class="btn-primary saved-open-btn"
          data-action="open-article-from-saved"
          data-article-id="${esc(artId)}"
        >
          Open
        </button>
        ${
          safeUrl
            ? `<a class="btn-secondary" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">Original</a>`
            : ''
        }
        <button
          type="button"
          class="btn-secondary"
          data-action="toggle-save"
          data-article-id="${esc(artId)}"
          aria-label="Remove ${esc(a.title || 'article')} from saved"
        >
          Remove
        </button>
      `;
      return renderSavedArticleCard({
        blogTitle: b?.title || a.feedTitle || 'Saved article',
        metaText: `${mins} min read${savedLabel ? ` · ${savedLabel}` : ''}`,
        title: a.title || 'Untitled',
        hook: a.hookExcerpt,
        actionsHtml
      });
    })
    .join('')}</div>`;
}

function normalizeHighlightText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function filteredSavedHighlights() {
  const q = savedQuery.trim().toLowerCase();
  return savedHighlights.filter((h) => {
    if (!q) return true;
    const haystack = [h.quote, h.articleTitle, h.feedTitle, h.feedDomain, h.note]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

function renderHighlightsPageItemsHtml() {
  if (savedHighlightsLoading && savedHighlights.length === 0) {
    return `<p class="saved-empty" role="status">Loading highlights…</p>`;
  }
  if (savedHighlightsError) {
    return `<p class="saved-empty" role="alert">${esc(savedHighlightsError)}</p>`;
  }
  const items = filteredSavedHighlights();
  if (items.length === 0) {
    return `<p class="saved-empty">${
      savedQuery.trim()
        ? `No highlights match “${esc(savedQuery.trim())}”.`
        : 'No highlights yet. Select a passage while reading to keep it here.'
    }</p>`;
  }
  return `<div class="saved-grid">${items
    .map((h) => {
      const quote = normalizeHighlightText(h.quote);
      const source = h.feedTitle || h.feedDomain || 'Saved article';
      const created = h.createdAt ? formatRelativeTime(h.createdAt) : '';
      return `
        <article class="saved-card highlight-card">
          <div class="saved-card-top">
            <span class="saved-card-blog">${esc(source)}</span>
            <span class="saved-card-meta">${created ? `Highlighted ${esc(created)}` : 'Highlight'}</span>
          </div>
          <blockquote class="highlight-card-quote">“${esc(quote.length > 320 ? `${quote.slice(0, 320).trim()}…` : quote)}”</blockquote>
          ${h.articleTitle ? `<p class="highlight-card-source">From <strong>${esc(h.articleTitle)}</strong></p>` : ''}
          ${h.note ? `<p class="highlight-card-note">Note: ${esc(normalizeHighlightText(h.note))}</p>` : ''}
          <div class="saved-card-actions">
            <button
              type="button"
              class="btn-primary saved-open-btn"
              data-action="open-highlight-article"
              data-article-id="${esc(h.articleId)}"
            >
              Open article
            </button>
            <button
              type="button"
              class="btn-secondary"
              data-action="delete-highlight"
              data-highlight-id="${esc(h.id)}"
              aria-label="Remove highlight from ${esc(h.articleTitle || 'article')}"
            >
              Remove
            </button>
          </div>
        </article>
      `;
    })
    .join('')}</div>`;
}

async function refreshHighlightsShelf() {
  const token = ++highlightsShelfToken;
  savedHighlightsLoading = true;
  savedHighlightsError = '';
  const pending = loadPendingHighlights().map(pendingToHighlight);
  try {
    const items = await getHighlights();
    if (token !== highlightsShelfToken) return;
    const serverItems = Array.isArray(items) ? items : [];
    const pendingKeys = new Set(
      pending.map((item) => `${item.articleId}\u0000${normalizeHighlightText(item.quote)}`)
    );
    savedHighlights = [
      ...pending,
      ...serverItems.filter(
        (item) =>
          !pendingKeys.has(`${item.articleId}\u0000${normalizeHighlightText(item.quote)}`)
      )
    ];
  } catch {
    if (token !== highlightsShelfToken) return;
    if (pending.length > 0) {
      savedHighlights = pending;
      savedHighlightsError = '';
    } else {
      savedHighlightsError = 'Could not load highlights. Try again when online.';
    }
  } finally {
    if (token === highlightsShelfToken) {
      savedHighlightsLoading = false;
      if (profileOpen || (savedShelfOpen && savedView === 'highlights')) {
        renderSheetForShelfRefresh({
          profile: profileOpen,
          saved: savedShelfOpen && savedView === 'highlights'
        });
        if (document.activeElement === document.body) focusInsideModal(sheetMount);
      }
    }
  }
}

function filteredHistoryItems() {
  const q = savedQuery.trim().toLowerCase();
  return historyItemsList.filter((a) => {
    if (!q) return true;
    const b = resolveBlogForArticle(a);
    return [a.title, a.hookExcerpt, b?.title, b?.domain, a.feedTitle, a.feedDomain]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(q);
  });
}

function renderHistoryPageItemsHtml() {
  if (historyLoading && historyItemsList.length === 0) {
    return `<p class="saved-empty" role="status">Loading history…</p>`;
  }
  if (historyError) return `<p class="saved-empty" role="alert">${esc(historyError)}</p>`;
  const items = filteredHistoryItems();
  if (items.length === 0) {
    return `<p class="saved-empty">${
      savedQuery.trim()
        ? `No history matches “${esc(savedQuery.trim())}”.`
        : 'Nothing viewed yet. Open a card or Full Reader and it will appear here.'
    }</p>`;
  }
  return `<div class="saved-grid">${items
    .map((a) => {
      const b = resolveBlogForArticle(a);
      const artId = a.id || a.articleId;
      const mins = Number(a.estimatedReadMinutes) || 1;
      const stamp = a.openedAt || a.viewedAt;
      const rel = stamp ? formatRelativeTime(stamp) : '';
      const mode = a.openedAt ? 'Opened' : 'Viewed';
      const actionsHtml = `
        <button
          type="button"
          class="btn-primary saved-open-btn"
          data-action="open-article-from-saved"
          data-article-id="${esc(artId)}"
        >
          Open
        </button>
      `;
      return renderSavedArticleCard({
        blogTitle: b?.title || a.feedTitle || 'Article',
        metaText: `${mode}${rel ? ` ${rel}` : ''} · ${mins} min read`,
        title: a.title || 'Untitled',
        hook: a.hookExcerpt,
        actionsHtml,
        className: 'history-card'
      });
    })
    .join('')}</div>`;
}

async function refreshHistoryShelf() {
  const token = ++historyShelfToken;
  historyLoading = true;
  historyError = '';
  renderSheetForShelfRefresh({
    profile: profileOpen,
    saved: savedShelfOpen && savedView === 'history'
  });
  try {
    const data = await getHistory(50, 0);
    if (token !== historyShelfToken) return;
    const items = Array.isArray(data?.items) ? data.items : [];
    items.forEach((item) => registerArticle(item));
    historyItemsList = items;
  } catch {
    if (token !== historyShelfToken) return;
    historyError = 'Could not load history. Try again when online.';
  } finally {
    if (token === historyShelfToken) {
      historyLoading = false;
      if (profileOpen || (savedShelfOpen && savedView === 'history')) {
        renderSheetForShelfRefresh({
          profile: profileOpen,
          saved: savedShelfOpen && savedView === 'history'
        });
        if (document.activeElement === document.body) focusInsideModal(sheetMount);
      }
    }
  }
}

function renderSavedResultsHtml() {
  if (savedView === 'highlights') return renderHighlightsPageItemsHtml();
  if (savedView === 'liked') return renderLikedPageItemsHtml();
  if (savedView === 'continue') return renderContinuePageItemsHtml();
  if (savedView === 'history') return renderHistoryPageItemsHtml();
  return renderSavedPageItemsHtml();
}

function openSavedPage(view = 'articles', { replaceHistory = false } = {}) {
  captureFocusForModal();
  if (creatorFeedId) clearCreatorProfileState();
  if (moreBlogId) clearMoreBlogState();
  if (tuneDrawerOpen || settingsOpen) closeTuneDrawerState();
  if (profileOpen) closeProfileState();
  if (publicProfileUsername) closePublicProfileState();
  if (searchOpen) searchOpen = false;
  if (browseOpen || packId || discoveryDeckOpen) clearDiscoveryPageState();
  if (accountOpen) accountOpen = false;
  const nextView = ['articles', 'highlights', 'liked', 'continue', 'history'].includes(view)
    ? view
    : 'articles';
  pushOrReplaceUiLayer('saved', savedViewRoute(nextView), {
    replace: replaceHistory
  });
  savedShelfOpen = true;
  savedQuery = '';
  savedView = nextView;
  renderSheet();
  syncBackgroundInert();
  focusInsideModal(sheetMount);
  if (nextView === 'highlights') refreshHighlightsShelf();
  else if (nextView === 'liked') refreshLikedShelf();
  else if (nextView === 'continue') refreshContinueShelf();
  else if (nextView === 'history') refreshHistoryShelf();
  else refreshSavedShelf();
}

function safeDecodeRouteSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return '';
  }
}

async function installRouteRestoreAfterBoot() {
  if (!state.onboardingComplete) return;
  const path = location.pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(location.search);
  const articleMatch = path.match(/^\/articles\/([^/]+)$/);
  const packRouteMatch = !articleMatch ? path.match(/^\/browse\/packs\/([^/]+)$/) : null;
  const deckRoute = !articleMatch && !packRouteMatch && path === '/browse/deck';
  const browseRoute = !articleMatch && !packRouteMatch && !deckRoute && path === '/browse';
  const feedMatch =
    !articleMatch && !packRouteMatch && !deckRoute && !browseRoute
      ? path.match(/^\/feeds\/([^/]+)$/)
      : null;
  const publicProfileMatch =
    !articleMatch && !feedMatch && !packRouteMatch && !deckRoute && !browseRoute
      ? path.match(/^\/u\/([^/]+)$/)
      : null;
  const settingsRoute =
    !articleMatch &&
    !feedMatch &&
    !packRouteMatch &&
    !deckRoute &&
    !browseRoute &&
    !publicProfileMatch &&
    path === '/settings';
  const profileRoute =
    !articleMatch &&
    !feedMatch &&
    !packRouteMatch &&
    !deckRoute &&
    !browseRoute &&
    !publicProfileMatch &&
    path === '/profile';
  const savedRoute =
    !articleMatch &&
    !feedMatch &&
    !packRouteMatch &&
    !deckRoute &&
    !browseRoute &&
    !publicProfileMatch &&
    !settingsRoute &&
    !profileRoute &&
    ['/saved', '/saved/highlights', '/saved/liked', '/saved/continue', '/saved/history'].includes(path);
  if (
    !articleMatch &&
    !feedMatch &&
    !packRouteMatch &&
    !deckRoute &&
    !browseRoute &&
    !savedRoute &&
    !settingsRoute &&
    !profileRoute &&
    !publicProfileMatch
  ) {
    return;
  }

  // Turn the deep-linked entry into the base stream entry, then push the target
  // layer so closing/back returns to the stream instead of leaving the app.
  try {
    history.replaceState({ riffleLayer: 'base' }, '', '/');
  } catch {}

  if (browseRoute) {
    openBrowseHub();
    return;
  }
  if (packRouteMatch) {
    const packIdValue = safeDecodeRouteSegment(packRouteMatch[1]);
    if (!packIdValue) {
      showToast('Pack not found');
      return;
    }
    try {
      history.pushState({ riffleLayer: 'browse' }, '', '/browse');
    } catch {}
    await openPackPage(packIdValue, { from: 'browse' });
    return;
  }
  if (deckRoute) {
    try {
      history.pushState({ riffleLayer: 'browse' }, '', '/browse');
    } catch {}
    openDiscoveryDeckPage({ from: 'browse' });
    return;
  }

  if (articleMatch) {
    const articleId = safeDecodeRouteSegment(articleMatch[1]);
    if (!articleId) {
      showToast('Article not found');
      return;
    }
    let article = articleById.get(articleId);
    if (!article || !article.readerHtml) {
      try {
        const full = await getArticle(articleId);
        if (full) {
          registerArticle(full);
          article = articleById.get(articleId);
        }
      } catch {}
    }
    if (article) {
      openReaderFor(article, null);
      return;
    }
    showToast('Article not found');
    return;
  }
  if (feedMatch) {
    const feedId = safeDecodeRouteSegment(feedMatch[1]);
    if (!feedId) return;
    if (params.get('stream') === '1') {
      await enterBlogStream(feedId);
    } else {
      await openCreatorProfile(feedId);
    }
    return;
  }
  if (settingsRoute) {
    openSettingsPage('reading');
    return;
  }
  if (profileRoute) {
    openProfilePage();
    return;
  }
  if (publicProfileMatch) {
    const username = safeDecodeRouteSegment(publicProfileMatch[1]);
    if (username) {
      openPublicProfile(username);
      return;
    }
    showToast('Reader not found');
    return;
  }
  openSavedPage(savedViewFromPath(path));
}

async function refreshSavedShelf() {
  const token = ++savedShelfToken;
  savedLoading = true;
  savedError = '';
  renderSheetForShelfRefresh({ profile: profileOpen, saved: savedShelfOpen });
  try {
    const data = await getSaved(savedFilter);
    if (token !== savedShelfToken) return;
    const items = Array.isArray(data) ? data : data?.items || data?.articles || [];
    savedItemsList = items.map((item) => {
      if (item.snapshot) {
        const flat = {
          id: item.articleId || item.id,
          feedId: item.feedId || item.snapshot.feedId,
          feedTitle: item.snapshot.feedTitle,
          feedDomain: item.snapshot.feedDomain,
          title: item.snapshot.title,
          canonicalUrl: item.snapshot.canonicalUrl,
          estimatedReadMinutes: item.snapshot.estimatedReadMinutes,
          hookExcerpt: item.snapshot.hookExcerpt,
          heroImage: item.snapshot.heroImage,
          readerHtml: item.snapshot.readerHtml,
          slides: item.snapshot.slides,
          blocks: item.snapshot.blocks,
          savedAt: item.savedAt || item.snapshot.savedAt
        };
        registerArticle(flat);
        return flat;
      }
      registerArticle(item);
      return item;
    });
  } catch (err) {
    if (token !== savedShelfToken) return;
    savedItemsList = state.savedIds.map((id) => articleById.get(id)).filter(Boolean);
    if (savedItemsList.length === 0) {
      savedError =
        err?.status && err.status < 500
          ? 'Could not load saved articles. Try again.'
          : 'Saved articles are unavailable. Reconnect and try again.';
    }
  } finally {
    if (token === savedShelfToken) {
      savedLoading = false;
      if (profileOpen || savedShelfOpen) {
        renderSheetForShelfRefresh({ profile: profileOpen, saved: savedShelfOpen });
        if (document.activeElement === document.body) focusInsideModal(sheetMount);
      }
    }
  }
}

/* ============================================================
   RENDERERS (TARGETED MOUNTS)
   ============================================================ */
function readCachedAuthUser() {
  try {
    const raw = localStorage.getItem(AUTH_USER_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && parsed.id ? parsed : null;
  } catch {
    return null;
  }
}

function cacheAuthUser(user) {
  try {
    if (user) localStorage.setItem(AUTH_USER_CACHE_KEY, JSON.stringify(user));
    else localStorage.removeItem(AUTH_USER_CACHE_KEY);
  } catch {}
}

function applyAuthenticatedUser(user) {
  if (!user || typeof user !== 'object') return;
  authState.user = { ...(authState.user || {}), ...user };
  cacheAuthUser(authState.user);
  writeLastUserId(authState.user.id);
}

function renderAuthScreen(mode = 'login') {
  authView = mode === 'setup' ? 'setup' : 'login';
  const isSetup = authView === 'setup';
  readerState = null;
  savedShelfOpen = false;
  clearDiscoveryPageState();
  clearMoreBlogState();
  clearCreatorProfileState();
  tuneDrawerOpen = false;
  moreSheetArticleId = null;
  searchOpen = false;
  browseOpen = false;
  accountOpen = false;
  settingsOpen = false;
  closeProfileState();
  closePublicProfileState();
  readerMount.innerHTML = '';
  sheetMount.innerHTML = '';
  streamMount.hidden = true;
  streamMount.innerHTML = '';
  onboardingMount.hidden = false;
  onboardingMount.innerHTML = `
    <main id="main-content" class="onboarding-shell auth-shell">
      <section class="onboarding-card auth-card" aria-labelledby="auth-title">
        <div class="brand-wordmark">Riffle</div>
        <div>
          <h1 id="auth-title" class="onboarding-title">${
            isSetup ? 'Set up Riffle' : 'Welcome back'
          }</h1>
          <p class="onboarding-sub">${
            isSetup
              ? 'Create the first admin account for this self-hosted instance.'
              : 'Sign in to your reading stream.'
          }</p>
        </div>
        <form id="auth-form" class="auth-form" data-auth-mode="${authView}" novalidate>
          <label class="auth-field">
            <span>Username</span>
            <input
              id="auth-username"
              name="username"
              type="text"
              autocomplete="username"
              required
              minlength="2"
              maxlength="32"
              pattern="[A-Za-z0-9_.-]+"
            />
          </label>
          ${
            isSetup
              ? `<label class="auth-field">
                   <span>Display name (optional)</span>
                   <input id="auth-display-name" name="displayName" type="text" autocomplete="name" maxlength="80" />
                 </label>`
              : ''
          }
          <label class="auth-field">
            <span>Password</span>
            <input
              id="auth-password"
              name="password"
              type="password"
              autocomplete="${isSetup ? 'new-password' : 'current-password'}"
              required
              minlength="8"
              maxlength="128"
            />
          </label>
          ${
            isSetup
              ? `<label class="auth-field">
                   <span>Confirm password</span>
                   <input id="auth-confirm" name="confirm" type="password" autocomplete="new-password" required minlength="8" maxlength="128" />
                 </label>`
              : ''
          }
          ${
            isSetup && authState.setupTokenRequired
              ? `<label class="auth-field">
                   <span>Setup token</span>
                   <input id="auth-setup-token" name="setupToken" type="password" autocomplete="off" maxlength="256" />
                 </label>`
              : ''
          }
          <p id="auth-error" class="auth-error" role="alert" ${authError ? '' : 'hidden'}>${esc(authError)}</p>
          <button type="submit" class="btn-primary auth-submit" ${authBusy ? 'disabled' : ''}>
            ${isSetup ? 'Create admin account' : 'Sign in'}
          </button>
        </form>
        <p class="auth-footnote">Self-hosted instance. Your reading profile stays on this server.</p>
      </section>
    </main>
  `;
  syncBackgroundInert();
  requestAnimationFrame(() => {
    const input = document.getElementById('auth-username');
    if (input instanceof HTMLInputElement) input.focus({ preventScroll: true });
  });
}

function showAuthError(message) {
  authError = message || '';
  const el = document.getElementById('auth-error');
  if (el) {
    el.textContent = authError;
    el.hidden = !authError;
  }
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  if (authBusy) return;
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || form.id !== 'auth-form') return;
  const mode = form.getAttribute('data-auth-mode') === 'setup' ? 'setup' : 'login';
  const username = document.getElementById('auth-username')?.value?.trim() || '';
  const password = document.getElementById('auth-password')?.value || '';
  const displayName = document.getElementById('auth-display-name')?.value?.trim() || '';
  const confirm = document.getElementById('auth-confirm')?.value || '';
  const setupToken = document.getElementById('auth-setup-token')?.value?.trim() || '';
  if (!username || !password) {
    showAuthError('Enter your username and password.');
    return;
  }
  if (mode === 'setup') {
    if (password.length < 8) {
      showAuthError('Password must be at least 8 characters.');
      return;
    }
    if (password !== confirm) {
      showAuthError('Passwords do not match.');
      return;
    }
  }
  authBusy = true;
  authError = '';
  showAuthError('');
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn instanceof HTMLButtonElement) submitBtn.disabled = true;
  try {
    const previousUserId =
      readLastUserId() || String(readCachedAuthUser()?.id || authState.user?.id || '');
    const result =
      mode === 'setup'
        ? await setupAccount({ username, displayName, password, setupToken })
        : await loginAccount({ username, password });
    const nextUser = result?.user || null;
    const nextUserId = nextUser?.id ? String(nextUser.id) : '';
    const sameUser = Boolean(previousUserId && nextUserId && previousUserId === nextUserId);
    if (!sameUser) {
      await clearSessionLocalState();
      clearInMemorySessionState();
    }
    if (nextUserId) writeLastUserId(nextUserId);
    if (nextUser) cacheAuthUser(nextUser);
    window.location.reload();
  } catch (err) {
    authBusy = false;
    if (submitBtn instanceof HTMLButtonElement) submitBtn.disabled = false;
    showAuthError(err?.payload?.error || 'Could not sign in. Please try again.');
  }
}

async function initializeAuth() {
  try {
    const status = await getAuthStatus();
    authState.checked = true;
    authState.needsSetup = Boolean(status?.needsSetup);
    authState.setupTokenRequired = Boolean(status?.setupTokenRequired);
    authState.user = status?.authenticated ? status.user : null;
    if (authState.needsSetup) {
      // A fresh instance has no accounts; drop any stale local data from an
      // earlier account so it cannot replay into the newly created admin.
      await clearSessionLocalState();
      clearInMemorySessionState();
      authView = 'setup';
      renderAuthScreen('setup');
      return false;
    }
    if (!authState.user) {
      cacheAuthUser(null);
      authView = 'login';
      renderAuthScreen('login');
      return false;
    }
    const storedIdentity =
      readLastUserId() || String(readCachedAuthUser()?.id || '');
    const nextIdentity = String(authState.user.id || '');
    if (storedIdentity && nextIdentity && storedIdentity !== nextIdentity) {
      // Never let one account's local taste, offline queue, highlights or cached
      // deck replay into another account on the same browser.
      await clearSessionLocalState();
      clearInMemorySessionState();
      authState.user = status.user;
    }
    authView = null;
    authError = '';
    cacheAuthUser(authState.user);
    writeLastUserId(authState.user?.id);
    return true;
  } catch (err) {
    const cached = readCachedAuthUser();
    if (cached && !err?.status) {
      // Server unreachable: allow cached offline reading for the last signed-in user.
      authState.checked = true;
      authState.user = cached;
      authState.needsSetup = false;
      authView = null;
      isOffline = true;
      writeLastUserId(cached.id);
      return true;
    }
    authState.checked = true;
    authState.needsSetup = false;
    authState.user = null;
    authError = err?.status ? 'Session check failed. Please sign in.' : 'Cannot reach Riffle server.';
    renderAuthScreen('login');
    return false;
  }
}

function renderBootFailure(err) {
  stopFirstBootPolling();
  readerMount.innerHTML = '';
  sheetMount.innerHTML = '';
  streamMount.hidden = true;
  streamMount.innerHTML = '';
  onboardingMount.hidden = false;
  const detail = err?.status
    ? `The server returned an error (${err.status}).`
    : 'The server could not be reached right now.';
  onboardingMount.innerHTML = `
    <main id="main-content" class="onboarding-shell auth-shell">
      <section class="onboarding-card auth-card" aria-labelledby="boot-error-title">
        <div class="brand-wordmark">Riffle</div>
        <div>
          <h1 id="boot-error-title" class="onboarding-title">Could not load Riffle</h1>
          <p class="onboarding-sub">${esc(detail)} Your reading data is safe.</p>
        </div>
        <button type="button" class="btn-primary" data-action="reload-app">Try again</button>
      </section>
    </main>
  `;
}

function renderOnboarding() {
  if (authView || !authState.user) {
    renderAuthScreen(authView || 'login');
    return;
  }
  if (state.onboardingComplete) {
    onboardingMount.hidden = true;
    onboardingMount.innerHTML = '';
    streamMount.hidden = false;
    return;
  }
  streamMount.hidden = true;
  streamMount.innerHTML = '';
  onboardingMount.hidden = false;

  const topicCount = state.selectedTopics.length;
  const importedCount = state.importedFeeds.length;
  const canStart = topicCount >= 3 || importedCount > 0;
  const pickedLabels = topics
    .filter((topic) => state.selectedTopics.includes(topic.id))
    .map((topic) => topic.label);

  onboardingMount.innerHTML = `
    <main id="main-content" class="onboarding-shell">
      <section class="onboarding-card onboarding-taste-card" aria-labelledby="onboarding-title">
        <div class="onboarding-topline">
          <div class="brand-wordmark">Riffle</div>
          <span class="onboarding-step">First-run · Taste picks</span>
        </div>
        <div>
          <h1 id="onboarding-title" class="onboarding-title">What are you curious about right now?</h1>
          <p class="onboarding-sub">Pick 3 or more topics to shape your stream. You can change them any time in Settings.</p>
        </div>

        <div class="onboarding-picks" aria-live="polite">
          <span class="onboarding-picks-label">${topicCount > 0 ? `${topicCount} picked` : 'No topics picked yet'}</span>
          <span class="onboarding-picks-list">${
            pickedLabels.length > 0
              ? pickedLabels.map((label) => esc(label)).join(' · ')
              : 'Choose from the grid below.'
          }</span>
        </div>

        <div class="topic-grid onboarding-topic-grid" role="group" aria-label="Interest topics">
          ${topics
            .map((t) => {
              const active = state.selectedTopics.includes(t.id);
              return `
                <button
                  type="button"
                  class="topic-chip"
                  data-action="toggle-topic"
                  data-topic-id="${esc(t.id)}"
                  aria-pressed="${active ? 'true' : 'false'}"
                >
                  ${icon(t.id, { size: 16 })}
                  <span>${esc(t.label)}</span>
                </button>
              `;
            })
            .join('')}
        </div>

        <div class="onboarding-footer">
          <div class="onboarding-opml-row">
            <span>${importedCount > 0 ? `${importedCount} OPML ${importedCount === 1 ? 'feed' : 'feeds'} ready` : 'Already have RSS feeds?'}</span>
            <button type="button" class="btn-link" data-action="import-opml">Import OPML</button>
          </div>
          <button
            type="button"
            class="btn-primary onboarding-start-btn"
            data-action="finish-onboarding"
            ${canStart ? '' : 'disabled'}
          >
            ${canStart ? `Start Reading (${importedCount > 0 && topicCount < 3 ? `${importedCount} feeds` : topicCount}) →` : `Pick ${3 - topicCount} more to start`}
          </button>
          <button type="button" class="btn-link onboarding-skip-btn" data-action="finish-onboarding" data-skip="true">
            Skip for now
          </button>
        </div>
      </section>
    </main>
  `;
}

const HERO_META_OPENER_RE = /^\s*(?:(?:hi|hello|hey)\s+(?:everyone|folks|friends|all|there)\b|sorry\s+(?:i\s+haven['’]?t\s+posted|for\s+the\s+(?:long\s+)?(?:delay|silence|absence))|it['’]?s\s+been\s+(?:a\s+while|a\s+long\s+time|months)\s+since|welcome\s+back\b|(?:quick|brief)\s+(?:housekeeping|update|announcement|note)\b|(?:author['’]?s?|editor['’]?s?)\s+note\b\s*(?:[:—–-]|\s+-)?|note\s+from\s+(?:the\s+)?author\b\s*(?:[:—–-])?|(?:update|updated|disclosure|correction)\s*[:—–-]|in\s+this\s+(?:post|article|essay)\s+i(?:'ll|\s+will|\s+want\s+to)\s+(?:discuss|talk|share|cover)|before\s+we\s+(?:begin|start|dive\s+in)|(?:cross[- ]?posted|originally\s+published)\s+(?:from|at|on)\b|(?:subscribe|support\s+me)\s+(?:to|on)\s+(?:my\s+)?(?:newsletter|patreon|substack))/i;

function getHeroExcerptMax(card = null) {
  if (typeof window === 'undefined') return 500;
  const vw = window.innerWidth || 420;
  const vh = window.innerHeight || 800;
  const hasCover = Boolean(
    card &&
      card.heroImage &&
      !failedImageIds.has(card.id) &&
      proxiedMediaUrl(card.heroImage?.proxiedUrl || card.heroImage?.url)
  );
  const hasCode = Boolean(
    card?.heroArchetype === 'code-card' && card?.codePreviewSnippet?.code
  );
  let max;
  if (hasCover) {
    max = vw >= 1100 ? 500 : vw >= 600 ? 420 : 340;
  } else {
    max = vw >= 1100 ? 740 : vw >= 600 ? 600 : 480;
  }
  if (hasCode) max = Math.round(max * 0.7);
  if (vh <= 920) {
    max = Math.round(max * Math.max(0.48, Math.min(1, (vh - 340) / 620)));
  }
  if (hasCover && vh <= 820) max = Math.round(max * 0.9);
  if (vw < 600 && vh <= 720) max = Math.round(max * 0.82);
  return Math.max(120, max);
}

function trimHeroExcerpt(raw, maxLength = 360) {
  const max = Math.max(80, Math.round(Number(maxLength) || 360));
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;

  const windowText = text.slice(0, max + 1);
  const sentenceRe = /[.!?]["'”’)\]]*(?=\s|$)/g;
  const minEnd = Math.max(48, Math.floor(max * 0.55));
  let end = -1;
  let match;
  while ((match = sentenceRe.exec(windowText))) {
    const pos = match.index + match[0].length;
    if (pos >= minEnd && pos <= max) end = pos;
  }
  if (end > 0) return text.slice(0, end).trim();

  let cut = text.slice(0, max + 1);
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > 0) {
    cut = cut.slice(0, lastSpace);
  } else {
    const lastHyphen = Math.max(cut.lastIndexOf('-'), cut.lastIndexOf('–'), cut.lastIndexOf('—'));
    if (lastHyphen > 0) cut = cut.slice(0, lastHyphen);
    else cut = text.slice(0, max);
  }
  cut = cut.replace(/[\s,;:–—-]+$/g, '').replace(/…+$/g, '').trim();
  return cut ? `${cut}…` : '';
}

function heroExcerptFor(card) {
  if (!card) return [];
  const maxTotal = getHeroExcerptMax(card);
  const title = String(card.title || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const blocks = Array.isArray(card.blocks) ? card.blocks : [];
  const paragraphs = [];
  for (const block of blocks) {
    if (paragraphs.length >= 2) break;
    if (!block || (block.type !== 'paragraph' && block.type !== 'blockquote')) continue;
    const raw = String(block.text || '').replace(/\s+/g, ' ').trim();
    if (!raw) continue;
    if (raw.toLowerCase() === title) continue;
    if (HERO_META_OPENER_RE.test(raw)) continue;
    if (raw.split(' ').length < 4) continue;
    if (paragraphs.includes(raw)) continue;
    paragraphs.push(raw);
  }

  const hook = String(card.hookExcerpt || card.summary || '').replace(/\s+/g, ' ').trim();
  if (paragraphs.length === 0) {
    if (!hook || HERO_META_OPENER_RE.test(hook)) return [];
    return [trimHeroExcerpt(hook, Math.min(maxTotal, 560))].filter(Boolean);
  }

  const firstBudget = Math.max(80, Math.min(360, Math.round(maxTotal * 0.58)));
  const first = trimHeroExcerpt(paragraphs[0], firstBudget);
  const result = [first].filter(Boolean);
  if (paragraphs[1]) {
    const secondBudget = maxTotal - first.length;
    if (secondBudget >= 80) {
      const second = trimHeroExcerpt(paragraphs[1], secondBudget);
      if (second) result.push(second);
    }
  }
  return result;
}

function renderHeroExcerptHtml(card, maxParagraphs = 2) {
  const paragraphs = heroExcerptFor(card).slice(0, Math.max(1, maxParagraphs));
  if (paragraphs.length === 0) return '';
  return `
    <div class="hero-excerpt">
      ${paragraphs.map((p) => `<p class="hero-excerpt-p">${esc(p)}</p>`).join('')}
    </div>
  `;
}

function heroArchetypeFor(card) {
  const raw = card?.heroArchetype;
  if (['photo-hero', 'photo-essay', 'code-card', 'typographic-poster'].includes(raw)) return raw;
  if (card?.codePreviewSnippet?.code && !card?.heroImage) return 'code-card';
  if (card?.heroImage) return 'photo-hero';
  return 'typographic-poster';
}

function cardImageBlocks(card) {
  const blocks = Array.isArray(card?.blocks) ? card.blocks : [];
  return blocks.filter(
    (block) => block && block.type === 'image' && proxiedMediaUrl(block.proxiedUrl || block.url)
  );
}

function heroCoverImageUrl(card, archetype) {
  if (!card || failedImageIds.has(card.id)) return '';
  const heroUrl = proxiedMediaUrl(card.heroImage?.proxiedUrl || card.heroImage?.url);
  if (heroUrl) return heroUrl;
  if (archetype === 'photo-essay') {
    const firstImage = cardImageBlocks(card)[0];
    if (firstImage) return proxiedMediaUrl(firstImage.proxiedUrl || firstImage.url);
  }
  return '';
}

function heroCodePreviewFor(card, archetype = card?.heroArchetype) {
  if (!(archetype === 'code-card') || !card.codePreviewSnippet?.code) return '';
  const vw = typeof window !== 'undefined' ? window.innerWidth || 420 : 420;
  const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
  const contentWidth = Math.max(240, Math.min(vw - (vw < 600 ? 36 : vw < 1100 ? 48 : 56), 704));
  const charsPerLine = Math.max(28, Math.floor(contentWidth / 7.6));
  const maxLines = vh <= 700 ? 3 : vh <= 820 ? 4 : vh <= 920 ? 5 : 6;
  const rawLines = String(card.codePreviewSnippet.code).split('\n');
  const clipped = rawLines.map((line) => {
    const units = Array.from(line);
    return units.length > charsPerLine
      ? `${units.slice(0, charsPerLine - 1).join('')}…`
      : line;
  });
  if (clipped.length > maxLines) {
    return [...clipped.slice(0, maxLines - 1), '…'].join('\n');
  }
  return clipped.join('\n');
}

function renderHeroSlide(card, blog) {
  const archetype = heroArchetypeFor(card);
  const isPoster = archetype === 'typographic-poster';
  const isCode = archetype === 'code-card';
  const isPhotoEssay = archetype === 'photo-essay';
  const accent = safeAccentHex(state.theme === 'dark' ? blog.accentDark : blog.accentLight);
  const isTech = blog.typographyStyle === 'technical';
  const blocks = Array.isArray(card.blocks) ? card.blocks : [];
  const imageBlocks = cardImageBlocks(card);
  const heroImgUrl = heroCoverImageUrl(card, archetype);
  const heroAlt =
    card.heroImage?.alt || imageBlocks[0]?.caption || imageBlocks[0]?.alt || card.title;
  const author = String(card.author || blog.author || '').trim();
  const topicText = topicLabelFor(card, blog);
  const mins = Number(card.estimatedReadMinutes) || 1;
  const kickerText = topicText || 'Independent blog';

  const galleryCue =
    imageBlocks.length > 0
      ? `Gallery · ${countLabel(imageBlocks.length, 'frame')} · swipe to flip`
      : 'Gallery · swipe to flip';
  const galleryHtml =
    isPhotoEssay && heroImgUrl
      ? `
        <div class="hero-gallery-bar">
          <span class="hero-gallery-cue">${esc(galleryCue)} <span aria-hidden="true">→</span></span>
        </div>
      `
      : '';

  const coverHtml = heroImgUrl
    ? `
      <div class="hero-cover-frame is-loading" data-hero-loading="true" aria-busy="true">
        <img
          src="${esc(heroImgUrl)}"
          alt="${esc(heroAlt)}"
          data-hero-card-id="${esc(card.id)}"
          loading="eager"
          decoding="async"
          referrerpolicy="no-referrer"
        />
        ${galleryHtml}
      </div>
    `
    : '';

  const posterQuoteBlock = isPoster
    ? blocks.find(
        (block) =>
          block?.type === 'blockquote' && String(block.text || '').trim().length >= 20
      )
    : null;
  const posterQuote = posterQuoteBlock ? trimHeroExcerpt(posterQuoteBlock.text, 200) : '';

  const codeSnippet = isCode ? heroCodePreviewFor(card, archetype) : '';
  const rawCodeLines = String(card.codePreviewSnippet?.code || '')
    .split('\n')
    .filter((line) => line.length > 0);
  const codeHtml = codeSnippet
    ? `
        <div class="code-preview-box hero-code-frame">
          <div class="code-preview-head">
            <span class="code-preview-lang">${esc(card.codePreviewSnippet?.language || 'code')}</span>
            <span class="code-preview-meta">${esc(
              countLabel(Math.max(1, rawCodeLines.length), 'line')
            )}</span>
          </div>
          <pre>${esc(codeSnippet)}</pre>
        </div>
      `
    : '';

  const metaLabels = [];
  if (author) metaLabels.push(author);
  metaLabels.push(`${mins} min read`);
  if (card.publishedAt) metaLabels.push(formatAge(card.publishedAt));
  if (card.isEvergreen) metaLabels.push('Evergreen');
  const showCardMeta = state.readerPrefs?.showCardMeta !== false;
  const metaHtml =
    showCardMeta && metaLabels.length
      ? `
        <div class="hero-meta-chips">
          ${metaLabels.map((label) => `<span class="hero-meta-chip">${esc(label)}</span>`).join('')}
        </div>
      `
      : '';

  return `
    <div class="hero-layout is-f-card is-archetype-${archetype}" data-archetype="${archetype}">
      ${
        isPoster
          ? `<div class="hero-poster-ornament" aria-hidden="true"><span class="hero-poster-mark">“</span><span class="hero-poster-rule"></span></div>`
          : ''
      }
      <div class="hero-body">
        ${coverHtml}
        <div class="hero-text-stack">
          <div class="hero-kicker">${esc(kickerText)}</div>
          <h1 class="hero-headline ${isTech ? 'is-technical' : 'is-editorial'}" dir="auto">
            <button type="button" class="hero-headline-btn" data-action="open-reader">
              ${esc(card.title)}
            </button>
          </h1>
          <div class="hero-accent-rule" style="background: ${accent};" aria-hidden="true"></div>
          ${
            isPoster && posterQuote
              ? `<blockquote class="hero-poster-quote" dir="auto">${esc(posterQuote)}</blockquote>`
              : ''
          }
          ${isCode ? codeHtml : ''}
          ${renderHeroExcerptHtml(card, isCode ? 1 : 2)}
          ${metaHtml}
        </div>
      </div>
    </div>
  `;
}

function renderSlideBlocks(blocks, isTechnical) {
  return blocks
    .map((block) => {
      if (block.type === 'heading') {
        return `<h2 class="slide-heading" dir="auto">${esc(block.text)}</h2>`;
      }
      if (block.type === 'paragraph') {
        return `<p class="slide-paragraph ${isTechnical ? 'is-technical' : ''}" dir="auto">${esc(block.text)}</p>`;
      }
      if (block.type === 'blockquote') {
        return `<blockquote class="slide-blockquote" dir="auto">${esc(block.text)}</blockquote>`;
      }
      if (block.type === 'code') {
        return `
          <div class="code-preview-box">
            <div class="code-preview-lang">${esc(block.language || 'code')}</div>
            <pre>${esc(block.code)}</pre>
          </div>
        `;
      }
      if (block.type === 'list') {
        const tag = block.ordered ? 'ol' : 'ul';
        const startNum = Number(block.start);
        const startAttr =
          tag === 'ol' && Number.isInteger(startNum) && startNum > 1
            ? ` start="${Math.min(999999, startNum)}"`
            : '';
        const itemsHtml = (block.items || []).map((item) => `<li>${esc(item)}</li>`).join('');
        return `<${tag}${startAttr} class="slide-list ${isTechnical ? 'is-technical' : ''}">${itemsHtml}</${tag}>`;
      }
      if (block.type === 'image') {
        const imgSrc = proxiedMediaUrl(block.proxiedUrl || block.url);
        if (!imgSrc) return '';
        const compactHeight = Number(block.compactHeight);
        const imgStyle =
          Number.isFinite(compactHeight) && compactHeight > 0
            ? ` style="height: ${Math.max(60, Math.min(220, Math.round(compactHeight)))}px"`
            : '';
        return `
          <figure class="slide-figure">
            <img
              src="${esc(imgSrc)}"
              alt="${esc(block.alt || block.caption || '')}"
              loading="lazy"
              decoding="async"
              referrerpolicy="no-referrer"${imgStyle}
            />
            ${block.caption ? `<figcaption>${esc(block.caption)}</figcaption>` : ''}
          </figure>
        `;
      }
      return '';
    })
    .join('');
}

function renderCarouselSlide(card, blog, slide, slideNum) {
  const isTechnical = blog.typographyStyle === 'technical';
  const isFollowing = state.followedFeedIds.includes(blog.id);

  if (slide.kind === 'reader-handoff') {
    return `
      <div class="carousel-slide is-handoff-slide">
        <div class="carousel-content">
          <div class="carousel-inner">
            <div class="handoff-box">
              <div class="slide-eyebrow">Continue reading · ~${Number(slide.remainingMinutes) || 4} min left</div>
              <h2 class="handoff-title">Continue reading &ldquo;${esc(card.title)}&rdquo;</h2>
              <p class="handoff-copy">
                You've skimmed the opening highlights. Open Full Reader to pick up right where you left off (~${Number(slide.remainingMinutes) || 4} min left).
              </p>
              <button
                type="button"
                class="btn-primary"
                data-action="open-reader"
                data-resume-anchor="true"
              >
                Continue in Full Reader →
              </button>
              ${
                scopedBlogId
                  ? `<button type="button" class="btn-secondary" data-action="next-post">
                       Next from ${esc(blog.title)} ${icon('arrowDown', { size: 15 })}
                     </button>`
                  : `<button type="button" class="btn-secondary" data-action="enter-blog-stream" data-blog-id="${esc(blog.id)}">
                       More from ${esc(blog.title)} ›
                     </button>`
              }
              ${
                !scopedBlogId
                  ? `<p class="swipe-end-hint">Swipe past the end for more from ${esc(blog.title)}</p>`
                  : ''
              }
            </div>
          </div>
        </div>
      </div>
    `;
  }

  if (slide.kind === 'outtro') {
    const nextIdx =
      postIndex + 1 < deck.length ? postIndex + 1 : !scopedBlogId && deck.length > 1 ? 0 : -1;
    const nextCard = nextIdx >= 0 ? deck[nextIdx] : null;
    const nextBlog = nextCard ? resolveBlogForArticle(nextCard) : null;
    const mins = Number(card.estimatedReadMinutes) || 1;
    return `
      <div class="carousel-slide is-outtro-slide">
        <div class="carousel-content">
          <div class="carousel-inner">
            <div class="outtro-box">
              <div class="slide-eyebrow">Finished · ${mins} min read</div>
              <h2 class="outtro-title">Enjoyed this blog?</h2>
              ${blog.bio ? `<p class="outtro-copy">${esc(blog.bio)}</p>` : ''}
              ${
                !scopedBlogId
                  ? `<div class="outtro-actions">
                       <button type="button" class="btn-secondary outtro-more-btn" data-action="enter-blog-stream" data-blog-id="${esc(blog.id)}">
                         More from ${esc(blog.title)} ›
                       </button>
                     </div>`
                  : ''
              }
              ${
                nextCard
                  ? `<button type="button" class="up-next-card" data-action="next-post">
                       <span class="up-next-label">Up Next · ${String(nextIdx + 1).padStart(2, '0')}</span>
                       <span class="up-next-title">${esc(nextCard.title)}</span>
                       <span class="up-next-meta">${esc(nextBlog?.title || '')} · ${Number(nextCard.estimatedReadMinutes) || 1} min read</span>
                     </button>`
                  : ''
              }
              <p class="swipe-end-hint">Swipe up to read next ↑</p>
              <p class="outtro-note">${scopedBlogId ? `More posts are in ${esc(blog.title)}.` : 'More posts are in your stream.'}</p>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  const isPageOne = slideNum === 1 && !isTechnical;
  const slideBlocks = Array.isArray(slide.blocks) ? slide.blocks : [];
  const isQuoteSlide =
    slideBlocks.length > 0 && slideBlocks.every((block) => block && block.type === 'blockquote');
  const isCodeSlide =
    slideBlocks.length > 0 && slideBlocks.every((block) => block && block.type === 'code');
  const slideKind = isQuoteSlide ? 'quote' : isCodeSlide ? 'code' : 'content';

  return `
    <div
      class="carousel-slide ${isPageOne ? 'is-page-one' : ''} ${isQuoteSlide ? 'is-quote-slide' : ''} ${isCodeSlide ? 'is-code-slide' : ''}"
      data-page="${slideNum}"
      data-slide-kind="${slideKind}"
    >
      <div class="carousel-content">
        <div class="carousel-inner">
          ${renderSlideBlocks(slideBlocks, isTechnical)}
        </div>
      </div>
    </div>
  `;
}

function starterFollowSubcopy(count) {
  return count === 0
    ? 'Follow a few blogs to fill this stream. You can change this anytime.'
    : `You’re following ${count} ${count === 1 ? 'blog' : 'blogs'}. Follow a few more, then tap Start reading when you’re ready.`;
}

function renderStarterFollowCard() {
  const suggestions =
    starterBlogs.length > 0
      ? starterBlogs
      : Array.from(blogById.values()).slice(0, 8);

  return `
    <article id="card-stage" class="post-card starter-follow-card" aria-label="Follow starter blogs">
      <div class="discovery-card-header">
        <div class="slide-eyebrow">Following · <span data-starter-follow-count>${state.followedFeedIds.length} ${
          state.followedFeedIds.length === 1 ? 'blog' : 'blogs'
        } followed</span></div>
        <h1 class="discovery-card-title">Follow blogs you want to read</h1>
        <p class="discovery-card-sub">
          ${starterFollowSubcopy(state.followedFeedIds.length)}
        </p>
      </div>

      <div class="starter-follow-list">
        ${
          suggestions.length === 0
            ? `<p class="discovery-card-sub" style="padding-top: 12px;">Browse For You and tap Follow on any blog you enjoy.</p>`
            : suggestions
                .map((b) => {
                  const accent = safeAccentHex(state.theme === 'dark' ? b.accentDark : b.accentLight);
                  const isFollowing = state.followedFeedIds.includes(b.id);
                  const letter = esc((b.title || '?').trim()[0] || '?');
                  return `
                    <div class="starter-follow-item">
                      <div class="discovery-item-top">
                        <div class="discovery-item-identity">
                          <span class="blog-dot" style="background: ${accent};" aria-hidden="true">${letter}</span>
                          <div style="min-width: 0; flex: 1;">
                            <div class="discovery-item-title">${esc(b.title)}</div>
                            <div class="discovery-item-domain">${esc(b.domain || '')}</div>
                          </div>
                        </div>
                        <button
                          type="button"
                          class="follow-pill-btn ${isFollowing ? 'is-following' : ''}"
                          data-action="follow-blog"
                          data-blog-id="${esc(b.id)}"
                          aria-pressed="${isFollowing ? 'true' : 'false'}"
                        >
                          ${icon(isFollowing ? 'following' : 'follow', { size: 14 })}
                          <span>${isFollowing ? 'Following' : 'Follow'}</span>
                        </button>
                      </div>
                      ${b.bio ? `<p class="discovery-item-bio">${esc(b.bio)}</p>` : ''}
                    </div>
                  `;
                })
                .join('')
        }
      </div>

      <div class="discovery-card-footer">
        <button type="button" class="btn-secondary" data-action="switch-stream-mode" data-mode="for-you">
          Browse For You
        </button>
        <button type="button" class="btn-secondary" data-action="open-browse">
          All blogs
        </button>
        <button
          type="button"
          class="btn-primary"
          data-action="finish-following-setup"
          ${state.followedFeedIds.length === 0 ? 'disabled' : ''}
        >
          Start reading →
        </button>
      </div>
    </article>
  `;
}

function renderBlogrollDiscoveryCard(scopedBlog) {
  const peers = blogRelatedBlogs;
  const prevCtx = blogHistoryStack[blogHistoryStack.length - 1];
  const returnLabel = prevCtx?.scopedBlogId
    ? blogById.get(prevCtx.scopedBlogId)?.title || 'Previous Blog'
    : (prevCtx?.mode || streamMode) === 'following'
    ? 'Following'
    : 'For You';
  const animClass =
    pendingAnim === 'post-next' ? 'anim-post-next' : pendingAnim === 'post-prev' ? 'anim-post-prev' : '';
  pendingAnim = null;

  return `
    <article id="card-stage" class="post-card blogroll-card ${animClass}" aria-label="Blogs linked by ${esc(scopedBlog.title)}">
      <div class="discovery-card-header">
        <div class="slide-eyebrow">${icon('compass', { size: 13 })} Blogroll Discovery</div>
        <h1 class="discovery-card-title">Blogs Linked by ${esc(scopedBlog.title)}</h1>
        <p class="discovery-card-sub">
          ${
            peers.length > 0
              ? `Independent sites linked from ${esc(scopedBlog.title)}’s posts and blogroll.`
              : `You’ve reached the end of ${esc(scopedBlog.title)}’s current archive.`
          }
        </p>
      </div>

      <div class="blogroll-list">
        ${
          peers.length === 0
            ? `<p class="discovery-card-sub" style="padding-top: 12px;">No linked blogs indexed from ${esc(scopedBlog.title)} yet.</p>`
            : peers
                .map((peer) => {
                  const accent = safeAccentHex(state.theme === 'dark' ? peer.accentDark : peer.accentLight);
                  const isFollowing = state.followedFeedIds.includes(peer.id);
                  const letter = esc((peer.title || '?').trim()[0] || '?');
                  return `
                    <div class="blogroll-item">
                      <div class="discovery-item-top">
                        <div class="discovery-item-identity">
                          <span class="blog-dot" style="background: ${accent};" aria-hidden="true">${letter}</span>
                          <div style="min-width: 0; flex: 1;">
                            <div class="discovery-item-title">${esc(peer.title)}</div>
                            <div class="discovery-item-domain">${esc(peer.domain || '')}</div>
                          </div>
                        </div>
                      </div>
                      ${peer.bio ? `<p class="discovery-item-bio">${esc(peer.bio)}</p>` : ''}
                      <div class="blogroll-item-actions">
                        <button
                          type="button"
                          class="btn-secondary ${isFollowing ? 'is-following' : ''}"
                          data-action="follow-blog"
                          data-blog-id="${esc(peer.id)}"
                          aria-pressed="${isFollowing ? 'true' : 'false'}"
                        >
                          ${icon(isFollowing ? 'following' : 'follow', { size: 14 })}
                          <span>${isFollowing ? 'Following' : 'Follow'}</span>
                        </button>
                        <button
                          type="button"
                          class="btn-primary"
                          data-action="enter-blog-stream"
                          data-blog-id="${esc(peer.id)}"
                        >
                          Read Stream →
                        </button>
                      </div>
                    </div>
                  `;
                })
                .join('')
        }
      </div>

      <div class="discovery-card-footer">
        <button type="button" class="btn-secondary" data-action="exit-blog-stream">
          ← Back to ${esc(returnLabel)}
        </button>
        <button type="button" class="btn-primary" data-action="next-post">
          Back to Top ↑
        </button>
      </div>
    </article>
  `;
}

function activeTopicsLabel() {
  const selected = Array.isArray(state.selectedTopics) ? state.selectedTopics : [];
  if (selected.length === 0) return 'No topics';
  const allIds = (topics || []).map((topic) => topic.id);
  if (allIds.length > 0 && allIds.every((id) => selected.includes(id))) return 'All topics';
  if (selected.length === 1) {
    const label = (topics || []).find((topic) => topic.id === selected[0])?.label;
    if (label) return label;
  }
  return `${selected.length} topics`;
}

function searchShortcutLabel() {
  const platform =
    typeof navigator !== 'undefined'
      ? `${navigator.platform || ''} ${navigator.userAgent || ''}`
      : '';
  return /Mac|iPhone|iPad|iPod/i.test(platform) ? '⌘K' : 'Ctrl K';
}

function accountMonogramLetter() {
  const user = authState?.user || {};
  const name = String(user.displayName || user.username || '').trim();
  return (name[0] || '?').toUpperCase();
}

function followingTopicPillText() {
  const count = Array.isArray(state.followedFeedIds) ? state.followedFeedIds.length : 0;
  if (count <= 0) return '';
  return `Following · ${countLabel(count, 'blog')}`;
}

function renderTopChromeHtml(scopedBlog) {
  if (scopedBlog) {
    const isFollowing = state.followedFeedIds.includes(scopedBlog.id);
    const countLabel = isOnBlogrollCard()
      ? 'Blogroll'
      : deck.length > 0
      ? `${postIndex + 1} of ${deck.length}`
      : 'Empty';
    const prevCtx = blogHistoryStack[blogHistoryStack.length - 1];
    const isNestedBlog = Boolean(prevCtx?.scopedBlogId);
    const destLabel = (prevCtx?.mode || streamMode) === 'following' ? 'Following' : 'For You';
    const backLabel = isNestedBlog ? 'Back to previous blog' : `Back to ${destLabel}`;
    const backText = isNestedBlog ? 'Back' : `Back to ${destLabel}`;

    return `
      <header class="top-chrome is-scoped">
        <button type="button" class="chrome-pill chrome-back-btn" data-action="exit-blog-stream" aria-label="${esc(backLabel)}">
          ${icon('back', { size: 16 })}
          <span class="chrome-back-full">${esc(backText)}</span>
          <span class="chrome-back-short">Back</span>
        </button>
        <button
          type="button"
          class="chrome-scope-meta"
          data-action="open-creator-profile"
          data-blog-id="${esc(scopedBlog.id)}"
        >
          <span class="chrome-scope-title">${esc(scopedBlog.title)}</span>
          <span class="chrome-scope-count">· ${esc(countLabel)}</span>
          <span class="sr-only">Open blog profile</span>
        </button>
        <div class="chrome-scoped-actions">
          <button
            type="button"
            class="chrome-icon-btn"
            data-action="open-saved"
            aria-label="Saved shelf"
          >
            ${icon('bookmark', { size: 18 })}
          </button>
          <button
            type="button"
            class="chrome-icon-btn tune-pill"
            data-action="open-tune"
            aria-label="Tune stream"
          >
            ${icon('tune', { size: 18 })}
          </button>
          <button
            type="button"
            class="chrome-pill chrome-follow-btn ${isFollowing ? 'is-following' : ''}"
            data-action="follow-blog"
            data-blog-id="${esc(scopedBlog.id)}"
            aria-pressed="${isFollowing ? 'true' : 'false'}"
          >
            ${icon(isFollowing ? 'following' : 'follow', { size: 14 })}
            <span>${isFollowing ? 'Following' : 'Follow'}</span>
          </button>
        </div>
      </header>
    `;
  }

  const isForYouActive = streamMode === 'for-you';
  const isFollowingActive = streamMode === 'following';
  const syncing = refreshInProgress || isStatusSyncing(syncStatus);
  const offline = Boolean(syncStatus?.offline || syncStatus?.status === 'offline' || isOffline);
  const followingPill = followingTopicPillText();
  const topicPillLabel = streamMode === 'following' && followingPill ? followingPill : activeTopicsLabel();
  const topicPillAria =
    streamMode === 'following' && followingPill
      ? `Following: ${countLabel(state.followedFeedIds.length, 'blog')}. Open topics`
      : `Topics: ${activeTopicsLabel()}`;

  return `
    <header class="top-chrome">
      <div class="top-brand">
        <span class="brand-orb" aria-hidden="true"></span>
        <span class="brand-name">Riffle</span>
      </div>
      <nav class="stream-mode-tabs" aria-label="Streams">
        <button
          type="button"
          class="stream-mode-tab ${isForYouActive ? 'is-active' : ''}"
          data-action="switch-stream-mode"
          data-mode="for-you"
          aria-pressed="${isForYouActive ? 'true' : 'false'}"
        >
          For You
        </button>
        <button
          type="button"
          class="stream-mode-tab ${isFollowingActive ? 'is-active' : ''}"
          data-action="switch-stream-mode"
          data-mode="following"
          aria-pressed="${isFollowingActive ? 'true' : 'false'}"
        >
          Following
        </button>
      </nav>
      <div class="top-sync-pill" role="status" aria-live="polite">
        <span class="status-dot ${syncing ? 'is-syncing' : offline ? 'is-offline' : ''}"></span>
        <span data-top-sync-text>${esc(formatTopSyncText())}</span>
      </div>
      <button
        type="button"
        class="chrome-pill topic-pill"
        data-action="open-topics"
        aria-haspopup="dialog"
        aria-label="${esc(topicPillAria)}"
      >
        <span>${esc(topicPillLabel)}</span>
        <span class="topic-caret" aria-hidden="true">▾</span>
      </button>
      <button type="button" class="chrome-pill search-trigger" data-action="open-search">
        ${icon('search', { size: 15 })}
        <span class="search-trigger-label">Search...</span>
        <kbd class="search-kbd" aria-hidden="true">${searchShortcutLabel()}</kbd>
        <span class="sr-only">Search articles, blogs, and topics</span>
      </button>
      <div class="top-chrome-actions">
        <button type="button" class="chrome-pill browse-pill" data-action="open-browse" aria-label="Browse all blogs">
          ${icon('compass', { size: 15 })}
          <span class="pill-label">Browse</span>
        </button>
        <button type="button" class="chrome-pill saved-pill" data-action="open-saved" aria-label="Saved shelf">
          ${icon('bookmark', { size: 15 })}
          <span class="pill-label">Saved</span>
        </button>
        <button type="button" class="chrome-pill tune-pill" data-action="open-tune" aria-label="Tune stream">
          ${icon('tune', { size: 15 })}
          <span class="pill-label">Tune</span>
        </button>
        <button type="button" class="chrome-pill account-pill" data-action="open-account" aria-label="Account menu">
          <span class="account-monogram" aria-hidden="true">${esc(accountMonogramLetter())}</span>
          <span class="pill-label">Account</span>
        </button>
      </div>
    </header>
  `;
}

function renderStreamTopicsRowHtml(scopedBlog) {
  if (scopedBlog || !state.onboardingComplete || isStarterFollowVisible()) return '';
  if (!Array.isArray(topics) || topics.length === 0) return '';
  return `
    <nav class="stream-topics-row" aria-label="Your topics" data-no-drag="true">
      ${topics
        .map((topic) => {
          const active = state.selectedTopics.includes(topic.id);
          return `
        <button
          type="button"
          class="topic-chip stream-topic-chip"
          data-action="toggle-topic"
          data-topic-id="${esc(topic.id)}"
          aria-pressed="${active ? 'true' : 'false'}"
        >
          ${icon(topic.id, { size: 14 })}
          <span>${esc(topic.label)}</span>
        </button>`;
        })
        .join('')}
    </nav>
  `;
}

const preloadedImages = new Map();
let upcomingPreloadTimer = null;

function scheduleUpcomingPreload() {
  if (typeof window === 'undefined' || typeof Image === 'undefined') return;
  clearTimeout(upcomingPreloadTimer);
  upcomingPreloadTimer = setTimeout(preloadUpcomingCards, 100);
}

function preloadUpcomingCards() {
  upcomingPreloadTimer = null;
  if (!deck.length || isStarterFollowVisible() || isOnBlogrollCard()) return;
  const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (connection?.saveData || /(?:^|-)2g$/.test(String(connection?.effectiveType || ''))) {
    return;
  }
  const entries = [];
  const seenCards = new Set();
  const seenUrls = new Set();
  for (let offset = 1; offset <= 5 && entries.length < 5; offset += 1) {
    const card = deck[(postIndex + offset) % deck.length];
    if (!card || seenCards.has(card.id) || failedImageIds.has(card.id)) continue;
    seenCards.add(card.id);
    let url = card.heroImage
      ? proxiedMediaUrl(card.heroImage.proxiedUrl || card.heroImage.url)
      : '';
    if (!url) {
      const imageBlock = (Array.isArray(card.blocks) ? card.blocks : []).find(
        (block) => block?.type === 'image' && (block.proxiedUrl || block.url)
      );
      if (imageBlock) {
        url = proxiedMediaUrl(imageBlock.proxiedUrl || imageBlock.url);
      }
    }
    if (url && !url.startsWith('data:') && !seenUrls.has(url)) {
      seenUrls.add(url);
      entries.push({ url, cardId: card.id });
    }
  }
  for (const { url, cardId } of entries) {
    if (preloadedImages.has(url)) continue;
    const img = new Image();
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    try {
      img.fetchPriority = 'low';
    } catch {}
    img.addEventListener('error', () => {
      if (cardId) failedImageIds.add(cardId);
      preloadedImages.delete(url);
    });
    img.src = url;
    preloadedImages.set(url, img);
  }
  while (preloadedImages.size > 24) {
    const oldest = preloadedImages.keys().next().value;
    preloadedImages.delete(oldest);
  }
}

function renderRiverPanel() {
  if (!deck.length) return '';
  const start = Math.max(0, Math.min(postIndex, deck.length - 1));
  const items = [];
  for (let idx = start; idx < Math.min(deck.length, start + 4); idx += 1) {
    const item = deck[idx];
    if (!item) continue;
    const itemBlog = resolveBlogForArticle(item);
    const isCurrent = idx === postIndex;
    items.push(`
      <button
        type="button"
        class="river-item ${isCurrent ? 'is-current' : ''}"
        data-action="jump-post"
        data-post-index="${idx}"
        ${isCurrent ? 'aria-current="true"' : ''}
      >
        <span class="river-node" aria-hidden="true"></span>
        <span class="river-item-body">
          <span class="river-item-kicker">${isCurrent ? 'Now Reading' : 'Up Next'}</span>
          <span class="river-item-blog">${esc(itemBlog?.title || '')}</span>
          <span class="river-item-title">${esc(item.title || '')}</span>
          <span class="river-item-meta">${Number(item.estimatedReadMinutes) || 1} min read</span>
        </span>
      </button>
    `);
  }
  return `
    <aside class="river-panel" aria-label="The River">
      <div class="river-header">
        <span class="river-title">The River</span>
        <span class="river-hint">Click to jump</span>
      </div>
      <div class="river-timeline">
        ${items.join('')}
      </div>
    </aside>
  `;
}

function healthCachedCountLabel(count) {
  const noun = countLabel(count, 'post');
  const offlineSupported =
    typeof window !== 'undefined' && window.isSecureContext && 'serviceWorker' in navigator;
  return offlineSupported ? `${noun} cached offline` : `${noun} in this stream`;
}

function streamHealthPresentation() {
  const syncing = Boolean(refreshInProgress || isStatusSyncing(syncStatus));
  const offline = Boolean(syncStatus?.offline || syncStatus?.status === 'offline' || isOffline);
  const active = syncStatus?.activeJob || null;
  const activeTotal = Number(active?.totalCount);
  const total = active && Number.isFinite(activeTotal) && activeTotal > 0 ? Math.floor(activeTotal) : 0;
  const rawCompleted = Number(active?.completedCount);
  const completed =
    total > 0
      ? Math.max(0, Math.min(total, Number.isFinite(rawCompleted) ? Math.floor(rawCompleted) : 0))
      : 0;
  const lastAt = syncStatus?.lastCompletedAt || syncStatus?.lastRefreshedAt || null;
  const degraded = Math.max(0, Number(syncStatus?.degradedFeedCount || 0) || 0);
  const cachedPosts = getLocalCachedPostCount();

  let state = 'idle';
  let title = 'Synced';
  let status = lastAt ? `Last sync ${formatRelativeTime(lastAt)}` : 'Ready to read';
  if (syncing) {
    state = 'syncing';
    title = 'Refreshing feeds';
    status = total > 0 ? `${completed} of ${total} feeds checked` : 'Checking your feeds…';
  } else if (offline) {
    state = 'offline';
    title = 'Offline';
    status = cachedPosts > 0 ? 'Showing your cached stream.' : 'No cached stream available yet.';
  }

  const degradedNote =
    !syncing && degraded > 0
      ? `${degraded} ${degraded === 1 ? 'feed needs' : 'feeds need'} attention`
      : '';

  return {
    state,
    syncing,
    offline,
    title,
    status,
    total,
    completed,
    progressPct: total > 0 ? Math.max(0, Math.min(100, Math.round((completed / total) * 100))) : 0,
    degradedNote,
    cachedPosts,
    buttonLabel: syncing ? 'Syncing…' : 'Refresh now'
  };
}

function renderStreamHealthHtml() {
  if (!deck.length) return '';
  const health = streamHealthPresentation();
  const dotClass = health.syncing ? 'is-syncing' : health.offline ? 'is-offline' : '';
  const progressAttrs =
    health.total > 0
      ? `aria-valuemin="0" aria-valuemax="${health.total}" aria-valuenow="${health.completed}"`
      : '';
  return `
    <aside class="stream-health-card is-${health.state}" data-stream-health aria-label="Stream health">
      <div class="stream-health-head">
        <span class="status-dot ${dotClass}" data-health-dot></span>
        <span class="stream-health-title" data-health-title>${esc(health.title)}</span>
      </div>
      <p class="stream-health-status" data-health-status>${esc(health.status)}</p>
      <div
        class="stream-health-progress ${health.total > 0 ? '' : 'is-indeterminate'}"
        data-health-progress
        role="progressbar"
        aria-label="Feed refresh progress"
        ${progressAttrs}
        ${health.syncing ? '' : 'hidden'}
      >
        <span
          class="stream-health-progress-fill"
          data-health-progress-fill
          style="${health.syncing && health.total > 0 ? `width: ${health.progressPct}%` : ''}"
        ></span>
      </div>
      <button
        type="button"
        class="stream-health-note"
        data-health-note
        data-action="open-settings"
        data-section="feeds"
        title="Open feed health in Settings"
        ${health.degradedNote ? '' : 'hidden'}
      >${esc(health.degradedNote)}</button>
      <div class="stream-health-footer">
        <span class="stream-health-cached" data-health-cached>${esc(healthCachedCountLabel(health.cachedPosts))}</span>
        <button
          type="button"
          class="btn-secondary stream-health-refresh"
          data-action="refresh-feeds"
          data-health-refresh
          ${health.syncing ? 'disabled' : ''}
        >${esc(health.buttonLabel)}</button>
      </div>
    </aside>
  `;
}

function renderRightRailHtml() {
  if (!deck.length) return '';
  return `
    <div class="desktop-rail-stack">
      ${renderRiverPanel()}
      ${renderStreamHealthHtml()}
    </div>
  `;
}

function patchStreamHealthCard() {
  const cardEl = document.querySelector('[data-stream-health]');
  if (!cardEl) return;
  const health = streamHealthPresentation();
  cardEl.classList.toggle('is-syncing', health.state === 'syncing');
  cardEl.classList.toggle('is-offline', health.state === 'offline');
  cardEl.classList.toggle('is-idle', health.state === 'idle');
  const dot = cardEl.querySelector('[data-health-dot]');
  if (dot) {
    dot.classList.toggle('is-syncing', health.syncing);
    dot.classList.toggle('is-offline', !health.syncing && health.offline);
  }
  const title = cardEl.querySelector('[data-health-title]');
  if (title) title.textContent = health.title;
  const status = cardEl.querySelector('[data-health-status]');
  if (status) status.textContent = health.status;
  const progress = cardEl.querySelector('[data-health-progress]');
  if (progress) {
    progress.hidden = !health.syncing;
    progress.classList.toggle('is-indeterminate', health.total <= 0);
    if (health.total > 0) {
      progress.setAttribute('aria-valuemin', '0');
      progress.setAttribute('aria-valuemax', String(health.total));
      progress.setAttribute('aria-valuenow', String(health.completed));
    } else {
      progress.removeAttribute('aria-valuemin');
      progress.removeAttribute('aria-valuemax');
      progress.removeAttribute('aria-valuenow');
    }
  }
  const fill = cardEl.querySelector('[data-health-progress-fill]');
  if (fill) fill.style.width = health.total > 0 ? `${health.progressPct}%` : '';
  const note = cardEl.querySelector('[data-health-note]');
  if (note) {
    note.textContent = health.degradedNote;
    note.hidden = !health.degradedNote;
  }
  const cached = cardEl.querySelector('[data-health-cached]');
  if (cached) cached.textContent = healthCachedCountLabel(health.cachedPosts);
  const btn = cardEl.querySelector('[data-health-refresh]');
  if (btn) {
    btn.disabled = health.syncing;
    btn.textContent = health.buttonLabel;
  }
}

function renderWhyPostNoteHtml(card) {
  const label = String(card?.reasonLabel || '').trim();
  if (!label) return '';
  return `
    <p class="why-post-note" aria-label="Why this post">
      <span class="why-post-icon" aria-hidden="true">${icon('sparkles', { size: 13 })}</span>
      <span class="why-post-text">${esc(label)}</span>
    </p>
  `;
}

function renderMobileGestureCueHtml() {
  return `
    <div class="mobile-gesture-row" aria-hidden="true">
      <span class="gesture-cue"><span class="gesture-symbol gesture-arrow">↑</span> Next post</span>
      <span class="gesture-cue"><span class="gesture-symbol">→</span> Tap to read</span>
      <span class="gesture-cue"><span class="gesture-symbol">♥</span> Like</span>
    </div>
  `;
}

function renderStream() {
  syncDocumentTitle();
  if (authView || !authState.user) {
    renderAuthScreen(authView || 'login');
    return;
  }
  if (!state.onboardingComplete) {
    stopFirstBootPolling();
    onboardingMount.hidden = true;
    renderOnboarding();
    return;
  }
  onboardingMount.hidden = true;
  onboardingMount.innerHTML = '';
  streamMount.hidden = false;

  const scopedBlog = scopedBlogId ? blogById.get(scopedBlogId) || { id: scopedBlogId, title: 'Blog' } : null;
  const topChromeHtml = `${renderTopChromeHtml(scopedBlog)}${renderStreamTopicsRowHtml(scopedBlog)}${renderInsecureNoticeHtml()}`;

  // First-Boot Live Sync Card or initial deck loading state
  if ((deckLoading || isStatusSyncing(syncStatus)) && deck.length === 0 && !isStarterFollowVisible()) {
    const active = syncStatus?.activeJob;
    const completed = Number(active?.completedCount ?? syncStatus?.completedCount ?? 0);
    const total = Number(active?.totalCount ?? syncStatus?.totalCount ?? 0);
    const isSyncingNow = isStatusSyncing(syncStatus);
    const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;

    streamMount.innerHTML = `
      <div class="stream-shell">
        ${topChromeHtml}
        <main id="main-content" class="stage-wrap" tabindex="-1">
          <div class="stage-card-column">
            <article id="first-boot-sync-card" class="post-card live-sync-card" aria-live="polite">
              <div class="brand-wordmark">Riffle</div>
              <h1 class="live-sync-title">${isSyncingNow ? 'Fetching your feeds…' : 'Preparing your stream…'}</h1>
              <div class="live-sync-progress-track">
                <div class="live-sync-progress-fill ${total > 0 ? '' : 'is-indeterminate'}" style="${total > 0 ? `width: ${pct}%` : ''}"></div>
              </div>
              <p class="hero-hook" data-first-boot-status>
                ${
                  isSyncingNow
                    ? total > 0
                      ? `Fetching initial feeds… ${completed} of ${total}`
                      : 'Fetching initial feeds from independent blogs…'
                    : 'Loading your stream…'
                }
              </p>
            </article>
          </div>
        </main>
      </div>
    `;
    if (isSyncingNow && !scopedBlogId) {
      ensureFirstBootSyncPolling();
    }
    return;
  }

  stopFirstBootPolling();

  // Starter follow card in Following mode when 0 blogs are followed
  if (isStarterFollowVisible()) {
    streamMount.innerHTML = `
      <div class="stream-shell">
        ${topChromeHtml}
        <main id="main-content" class="stage-wrap" tabindex="-1">
          <div class="stage-card-column">
            ${renderStarterFollowCard()}
          </div>
        </main>
      </div>
    `;
    return;
  }

  // Blogroll Discovery Hero Card at end of Blog Stream
  if (isOnBlogrollCard()) {
    streamMount.innerHTML = `
      <div class="stream-shell">
        ${topChromeHtml}
        <main id="main-content" class="stage-wrap" tabindex="-1">
          <div class="desktop-side-controls">
            <button type="button" class="stage-nav-btn" aria-label="Previous slide" disabled>
              ${icon('chevLeft', { size: 20 })}
            </button>
          </div>
          <div class="stage-card-column">
            <div class="next-card-peek" aria-hidden="true"></div>
            ${renderBlogrollDiscoveryCard(scopedBlog)}
          </div>
          <div class="desktop-side-controls">
            <button type="button" class="stage-nav-btn" aria-label="Next slide" disabled>
              ${icon('chevRight', { size: 20 })}
            </button>
            <div class="desktop-vert-pill" role="group" aria-label="Post navigation">
              <button
                type="button"
                class="stage-nav-btn"
                data-action="prev-post"
                aria-label="Previous post"
                ${postIndex === 0 ? 'disabled' : ''}
              >
                ${icon('arrowUp', { size: 18 })}
              </button>
              <button type="button" class="stage-nav-btn" data-action="next-post" aria-label="Wrap to newest post">
                ${icon('arrowDown', { size: 18 })}
              </button>
            </div>
          </div>
        </main>
      </div>
    `;
    return;
  }

  if (deckError && deck.length === 0) {
    streamMount.innerHTML = `
      <div class="stream-shell">
        ${topChromeHtml}
        <main id="main-content" class="stage-wrap" tabindex="-1">
          <div class="stage-card-column">
            <div class="post-card live-sync-card deck-error-card">
              <h1 class="live-sync-title">Couldn’t load your stream</h1>
              <p class="hero-hook">${esc(deckError)}</p>
              <div style="display: flex; gap: 8px; flex-wrap: wrap;">
                <button type="button" class="btn-primary" data-action="retry-deck">Try again</button>
                <button type="button" class="btn-secondary" data-action="open-tune">Open Tune</button>
              </div>
            </div>
          </div>
        </main>
      </div>
    `;
    return;
  }

  const card = currentCard();
  if (!card) {
    streamMount.innerHTML = `
      <div class="stream-shell">
        ${topChromeHtml}
        <main id="main-content" class="stage-wrap" tabindex="-1">
          <div class="stage-card-column">
            <div class="post-card live-sync-card">
              <h1 class="live-sync-title">${
                scopedBlogId
                  ? `No posts available from ${esc(scopedBlog?.title || 'this blog')}`
                  : streamMode === 'following'
                  ? 'No recent posts from blogs you follow yet'
                  : 'No posts left in your current stream'
              }</h1>
              <p class="hero-hook">${
                scopedBlogId
                  ? 'Return to your stream or refresh feeds in Tune.'
                  : streamMode === 'following'
                  ? 'Switch to For You to discover new writers, or refresh feeds in Tune.'
                  : 'Open Tune to unmute blogs, pick more topics, or refresh feeds.'
              }</p>
              <div style="display: flex; gap: 8px; flex-wrap: wrap;">
                ${
                  scopedBlogId
                    ? `<button type="button" class="btn-primary" data-action="exit-blog-stream">← Back to Stream</button>`
                    : streamMode === 'following'
                    ? `<button type="button" class="btn-primary" data-action="switch-stream-mode" data-mode="for-you">Browse For You</button>`
                    : ''
                }
                <button type="button" class="btn-secondary" data-action="open-tune">Open Tune Drawer</button>
              </div>
            </div>
          </div>
        </main>
      </div>
    `;
    return;
  }

  const blog = resolveBlogForArticle(card);
  const accent = safeAccentHex(state.theme === 'dark' ? blog.accentDark : blog.accentLight);
  const slides = getSlidesForCard(card, getCachedSlideLayout());
  const totalSlides = 1 + slides.length;
  if (slideIndex >= totalSlides) slideIndex = 0;

  const counterLabel = folioCounterLabel(slides, slideIndex);
  const isLiked = state.likedIds.includes(card.id);
  const isSaved = state.savedIds.includes(card.id);
  const initialLetter = esc((blog.title || '?').trim()[0] || '?');

  const useSegmentedSlider = totalSlides > 6;
  const segmentGap = totalSlides > 48 ? 1 : 2;
  const currentSlideLabel = slideAriaLabel(slides, slideIndex);
  const slideBars = useSegmentedSlider
    ? `<div
         class="slide-rail"
         data-slide-rail="true"
         data-no-drag="true"
         role="slider"
         tabindex="0"
         aria-label="Article progress"
         aria-valuemin="1"
         aria-valuemax="${totalSlides}"
         aria-valuenow="${slideIndex + 1}"
         aria-valuetext="${esc(currentSlideLabel)}"
       >
         <span class="slide-rail-segments" aria-hidden="true" style="gap: ${segmentGap}px">
           ${Array.from({ length: totalSlides }, (_, idx) => {
             const cls = idx < slideIndex ? 'is-done' : idx === slideIndex ? 'is-active' : '';
             return `<span class="slide-rail-segment ${cls}"></span>`;
           }).join('')}
         </span>
       </div>`
    : Array.from({ length: totalSlides }, (_, idx) => {
        const cls = idx < slideIndex ? 'is-done' : idx === slideIndex ? 'is-active' : '';
        const currentAttr = idx === slideIndex ? ' aria-current="step"' : '';
        return `<button type="button" class="slide-bar ${cls}" data-action="go-to-slide" data-slide-index="${idx}" aria-label="${esc(slideAriaLabel(slides, idx))}"${currentAttr}><span class="slide-bar-track" aria-hidden="true"></span></button>`;
      }).join('');

  const postAnimClass =
    pendingAnim === 'post-next' ? 'anim-post-next' : pendingAnim === 'post-prev' ? 'anim-post-prev' : '';
  pendingAnim = null;

  const allSlidesHtml = `
    <section class="slide-panel slide-panel-hero" data-slide-index="0">
      ${renderHeroSlide(card, blog)}
    </section>
    ${slides
      .map(
        (s, idx) => `
      <section class="slide-panel" data-slide-index="${idx + 1}">
        ${renderCarouselSlide(card, blog, s, idx + 1)}
      </section>
    `
      )
      .join('')}
  `;

  streamMount.innerHTML = `
    <div class="stream-shell">
      ${topChromeHtml}

      <main id="main-content" class="stage-wrap" tabindex="-1">
        <div class="stage-card-column">
          <div class="next-card-peek" aria-hidden="true"></div>
          <div class="card-shell">
            <article id="card-stage" class="post-card ${postAnimClass}" data-slide="${slideIndex}" data-archetype="${esc(heroArchetypeFor(card))}" aria-label="${esc(card.title)}" style="--header-compact: ${slideIndex === 0 ? '0' : '1'}">
              <div class="card-top">
                <div class="card-folio-row">
                  <span class="card-folio-source">${slideIndex === 0 ? '' : esc(blog.title)}</span>
                  <span class="card-folio-counter">${esc(counterLabel)}</span>
                </div>
                <div class="card-blog-row">
                  <button
                    type="button"
                    class="card-blog-identity"
                    data-action="open-creator-profile"
                    data-blog-id="${esc(blog.id)}"
                  >
                    <span class="blog-monogram" style="background: ${accent};" aria-hidden="true">${initialLetter}</span>
                    <span class="card-blog-text">
                      <span class="card-blog-title" dir="auto">${esc(blog.title)}</span>
                      <span class="card-blog-meta">${esc(blog.domain || blog.title)} · ${esc(formatAge(card.publishedAt))}</span>
                      <span class="sr-only">Open blog profile</span>
                    </span>
                  </button>
                  ${
                    scopedBlogId
                      ? `<button
                           type="button"
                           class="blog-more-pill"
                           data-action="open-more-blog"
                           data-blog-id="${esc(blog.id)}"
                           aria-label="More from ${esc(blog.title)}"
                         >
                           <span>More from blog</span>
                           <span aria-hidden="true">›</span>
                         </button>`
                      : `<button
                           type="button"
                           class="blog-more-pill"
                           data-action="open-creator-profile"
                           data-blog-id="${esc(blog.id)}"
                           aria-label="More from ${esc(blog.title)}"
                         >
                           <span>More from blog</span>
                           <span aria-hidden="true">›</span>
                         </button>`
                  }
                </div>
              </div>

              <div id="card-slides-track" class="slides-track" role="region" aria-label="Article slides" tabindex="0">
                ${allSlidesHtml}
              </div>

              <div class="card-progress-row" role="group" aria-label="Article pages">
                <div class="slide-bars ${useSegmentedSlider ? 'is-slider' : ''}">${slideBars}</div>
              </div>
            </article>

            ${renderWhyPostNoteHtml(card)}

            <footer class="card-dock" aria-label="Article actions">
              <button
                type="button"
                class="dock-btn dock-read-btn"
                data-action="open-reader"
              >
                ${icon('arrowRight', { size: 17 })}
                <span>Read</span>
              </button>
              <button
                type="button"
                class="dock-btn ${isLiked ? 'is-liked' : ''}"
                data-action="toggle-like"
                data-article-id="${esc(card.id)}"
                aria-pressed="${isLiked ? 'true' : 'false'}"
              >
                ${icon(isLiked ? 'heartFilled' : 'heart', { size: 17 })}
                <span>${isLiked ? 'Liked' : 'Like'}</span>
              </button>
              <button
                type="button"
                class="dock-btn ${isSaved ? 'is-saved' : ''}"
                data-action="toggle-save"
                data-article-id="${esc(card.id)}"
                aria-pressed="${isSaved ? 'true' : 'false'}"
              >
                ${icon(isSaved ? 'bookmarkFilled' : 'bookmark', { size: 17 })}
                <span>${isSaved ? 'Saved' : 'Save'}</span>
              </button>
              <button
                type="button"
                class="dock-btn"
                data-action="open-more-sheet"
                data-article-id="${esc(card.id)}"
                aria-haspopup="dialog"
              >
                ${moreDotsIcon(17)}
                <span>More</span>
              </button>
            </footer>
            ${renderMobileGestureCueHtml()}
          </div>
        </div>

        ${renderRightRailHtml()}
      </main>
    </div>
  `;

  attachCarouselTrackSync(card, slides);
  syncSlidePanelA11y(slideIndex);
  requestAnimationFrame(() => calibrateSlideLayout(card));
  scheduleUpcomingPreload();
}

function buildFallbackReaderHtml(article) {
  if (Array.isArray(article.blocks) && article.blocks.length > 0) {
    return article.blocks
      .map((b) => {
        if (b.isResumeAnchor) {
          return `<span data-resume-anchor="true"></span>` + renderSlideBlocks([b], false);
        }
        return renderSlideBlocks([b], false);
      })
      .join('');
  }
  return article.hookExcerpt ? `<p>${esc(article.hookExcerpt)}</p>` : '';
}

const READER_ALLOWED_TAGS = new Set([
  'p', 'div', 'section', 'article', 'main', 'header', 'footer', 'aside',
  'figure', 'figcaption', 'blockquote', 'pre', 'code',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'hr', 'br',
  'a', 'em', 'i', 'strong', 'b', 'u', 's', 'del', 'ins', 'mark',
  'small', 'sub', 'sup', 'q', 'cite', 'abbr', 'time', 'kbd', 'samp', 'var',
  'span', 'bdi', 'img', 'picture',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td'
]);
const READER_DROP_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button',
  'select', 'textarea', 'option', 'optgroup', 'base', 'meta', 'link', 'template',
  'noscript', 'svg', 'math', 'canvas', 'audio', 'video', 'source', 'track',
  'frame', 'frameset', 'applet', 'portal', 'dialog'
]);
const SAFE_LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/;
const SAFE_CODE_CLASS_RE = /^language-[A-Za-z0-9_+#.-]{1,40}$/;

function unwrapElement(el) {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  el.remove();
}

function sanitizeReaderRoot(root) {
  const elements = Array.from(root.querySelectorAll('*'));
  for (const el of elements) {
    if (!root.contains(el)) continue;
    const name = el.tagName.toLowerCase();
    if (READER_DROP_TAGS.has(name)) {
      el.remove();
      continue;
    }
    if (!READER_ALLOWED_TAGS.has(name)) {
      unwrapElement(el);
      continue;
    }
    const orig = {};
    for (const attr of Array.from(el.attributes)) orig[attr.name.toLowerCase()] = attr.value;
    for (const attr of Array.from(el.attributes)) el.removeAttribute(attr.name);

    const lang = typeof orig.lang === 'string' ? orig.lang.trim() : '';
    if (lang && SAFE_LANG_RE.test(lang) && lang.length <= 35) el.setAttribute('lang', lang);
    const dir = typeof orig.dir === 'string' ? orig.dir.trim().toLowerCase() : '';
    if (dir === 'ltr' || dir === 'rtl' || dir === 'auto') el.setAttribute('dir', dir);
    if (orig['data-resume-anchor'] === 'true') el.setAttribute('data-resume-anchor', 'true');
    if (
      (name === 'pre' || name === 'code') &&
      typeof orig.class === 'string' &&
      SAFE_CODE_CLASS_RE.test(orig.class.trim())
    ) {
      el.setAttribute('class', orig.class.trim());
    } else if (orig.class === 'reader-resume-banner') {
      el.setAttribute('class', 'reader-resume-banner');
    }

    if (name === 'a') {
      const href = safeHttpUrl(orig.href);
      if (!href) {
        unwrapElement(el);
        continue;
      }
      el.setAttribute('href', href);
      el.setAttribute('rel', 'noopener noreferrer');
      el.setAttribute('target', '_blank');
      if (typeof orig.title === 'string' && orig.title.trim()) {
        el.setAttribute('title', orig.title.trim().slice(0, 200));
      }
    } else if (name === 'img') {
      const src = safeMediaUrl(orig.src || orig['data-src'] || orig['data-lazy-src'] || '');
      if (!src) {
        el.remove();
        continue;
      }
      el.setAttribute('src', src);
      el.removeAttribute('data-src');
      el.removeAttribute('data-lazy-src');
      if (typeof orig.alt === 'string' && orig.alt.trim()) el.setAttribute('alt', orig.alt.slice(0, 300));
      if (typeof orig.title === 'string' && orig.title.trim()) el.setAttribute('title', orig.title.trim().slice(0, 200));
      for (const dim of ['width', 'height']) {
        const val = typeof orig[dim] === 'string' ? orig[dim].trim() : '';
        if (/^\d{1,5}$/.test(val)) el.setAttribute(dim, val);
      }
      if (orig.loading === 'lazy' || orig.loading === 'eager') el.setAttribute('loading', orig.loading);
    } else if (name === 'th' || name === 'td') {
      for (const span of ['colspan', 'rowspan']) {
        const val = typeof orig[span] === 'string' ? orig[span].trim() : '';
        if (/^\d{1,3}$/.test(val)) el.setAttribute(span, val);
      }
    } else if (name === 'ol') {
      const start = typeof orig.start === 'string' ? orig.start.trim() : '';
      if (/^\d{1,6}$/.test(start)) el.setAttribute('start', start);
    } else if (name === 'time') {
      const dt = typeof orig.datetime === 'string' ? orig.datetime.trim() : '';
      if (dt && !/[\r\n]/.test(dt)) el.setAttribute('datetime', dt.slice(0, 64));
    }
  }
}

function prepareReaderBody(rawHtml) {
  const html = String(rawHtml || '');
  if (typeof DOMParser === 'undefined') return { html: '', headings: [] };
  try {
    const doc = new DOMParser().parseFromString(`<div id="__reader_root">${html}</div>`, 'text/html');
    const root = doc.getElementById('__reader_root');
    if (!root) return { html: '', headings: [] };
    sanitizeReaderRoot(root);
    root.querySelectorAll('img').forEach((img) => {
      const rawSrc = img.getAttribute('src') || img.getAttribute('data-src') || '';
      const proxied = proxiedMediaUrl(rawSrc);
      if (!proxied) {
        img.remove();
        return;
      }
      img.setAttribute('src', proxied);
      img.removeAttribute('srcset');
      img.removeAttribute('sizes');
      if (!img.getAttribute('loading')) img.setAttribute('loading', 'lazy');
      if (!img.getAttribute('decoding')) img.setAttribute('decoding', 'async');
      if (!img.getAttribute('referrerpolicy')) img.setAttribute('referrerpolicy', 'no-referrer');
      if (!img.closest('a')) {
        img.setAttribute('data-action', 'open-reader-image');
        img.setAttribute('role', 'button');
        img.setAttribute('tabindex', '0');
        img.setAttribute('aria-label', `Open image${img.getAttribute('alt') ? `: ${img.getAttribute('alt')}` : ''}`);
      }
    });
    const nodes = Array.from(root.querySelectorAll('h2, h3'));
    const headings = [];
    nodes.forEach((node) => {
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) return;
      const id = `reader-heading-${headings.length + 1}`;
      node.setAttribute('id', id);
      node.setAttribute('tabindex', '-1');
      headings.push({ id, text, level: node.tagName.toLowerCase() === 'h3' ? 3 : 2 });
    });
    return { html: root.innerHTML, headings };
  } catch {
    return { html: '', headings: [] };
  }
}

function updateReaderScrollState() {
  const scroller = document.getElementById('reader-scroll');
  if (!scroller) return;
  const maxScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
  const ratio = Math.min(1, Math.max(0, scroller.scrollTop / maxScroll));
  const pct = Math.round(ratio * 100);
  const fill = document.getElementById('reader-progress-fill');
  if (fill) fill.style.width = `${pct}%`;
  const pctEl = document.getElementById('reader-percent');
  if (pctEl) pctEl.textContent = `${pct}%`;

  const buttons = Array.from(
    readerMount.querySelectorAll('.reader-contents [data-anchor-id], .reader-contents-mobile [data-anchor-id]')
  );
  if (buttons.length === 0) return;
  const scrollerTop = scroller.getBoundingClientRect().top;
  let activeId = buttons[0].getAttribute('data-anchor-id');
  buttons.forEach((btn) => {
    const id = btn.getAttribute('data-anchor-id');
    const target = id ? document.getElementById(id) : null;
    if (target && target.getBoundingClientRect().top - scrollerTop <= 150) activeId = id;
  });
  buttons.forEach((btn) => {
    const isActive = btn.getAttribute('data-anchor-id') === activeId;
    btn.classList.toggle('is-active', isActive);
    if (isActive) btn.setAttribute('aria-current', 'location');
    else btn.removeAttribute('aria-current');
  });
}

function openAdjacentArticleInReader(direction = 1) {
  if (!deck.length) return;
  const currentId = readerState?.articleId || currentCard()?.id;
  const curIdx = deck.findIndex((c) => c && c.id === currentId);
  const baseIdx = curIdx >= 0 ? curIdx : postIndex;
  const nextIdx = (baseIdx + direction + deck.length) % deck.length;
  const nextCard = deck[nextIdx];
  if (!nextCard || nextCard.id === currentId) return;
  postIndex = nextIdx;
  slideIndex = 0;
  heroEnteredAt = performance.now();
  heroDwellPausedAt = null;
  saveCurrentStreamToCache();
  renderStream();
  openReaderFor(nextCard, null);
}

function attachReaderEdgeGestures(article, blog, scroller) {
  if (!scroller) return;
  let start = null;
  const interactiveSelector = 'button, a, input, select, textarea, label';
  const atBoundaries = () => {
    const maxScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
    return {
      atTop: scroller.scrollTop <= 2,
      atBottom: scroller.scrollTop >= maxScroll - 2
    };
  };

  scroller.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.isPrimary === false) {
      start = null;
      return;
    }
    if (e.target?.closest?.(interactiveSelector)) {
      start = null;
      return;
    }
    if (String(window.getSelection?.() || '').trim()) {
      start = null;
      return;
    }
    const bounds = atBoundaries();
    start = {
      x: e.clientX,
      y: e.clientY,
      time: performance.now(),
      pointerId: e.pointerId,
      atTop: bounds.atTop,
      atBottom: bounds.atBottom
    };
  });

  const finish = (e) => {
    if (!start || e.pointerId !== start.pointerId) return;
    const s = start;
    start = null;
    if (readerState?.articleId !== article.id) return;
    if (performance.now() - s.time > 900) return;
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);
    if (String(window.getSelection?.() || '').trim()) return;
    if (s.atBottom && ax > 56 && ax > ay * 1.2 && dx < 0) {
      enterBlogStream(blog.id, { avoidArticleId: article.id });
      return;
    }
    if (s.atBottom && ay > 56 && ay > ax * 1.1 && dy < 0) {
      openAdjacentArticleInReader(1);
      return;
    }
    if (s.atTop && ay > 56 && ay > ax * 1.1 && dy > 0) {
      closeActiveModal();
    }
  };

  scroller.addEventListener('pointerup', finish);
  scroller.addEventListener('pointercancel', () => {
    start = null;
  });
}

function escapeHighlightRegex(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function currentReaderSelectionInfo() {
  if (!readerState) return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const articleEl = readerMount.querySelector('.reader-article');
  if (!articleEl || !articleEl.contains(range.commonAncestorContainer)) return null;
  const quote = normalizeHighlightText(sel.toString());
  if (quote.length < 8 || quote.length > 2000) return null;
  let block = range.commonAncestorContainer;
  if (block && block.nodeType !== 1) block = block.parentElement;
  const blockEl =
    block?.closest?.(
      '.reader-article p, .reader-article li, .reader-article blockquote, .reader-article figcaption, .reader-article h2, .reader-article h3'
    ) || articleEl;
  let prefix = '';
  let suffix = '';
  if (blockEl.contains(range.startContainer) && blockEl.contains(range.endContainer)) {
    try {
      const pre = document.createRange();
      pre.selectNodeContents(blockEl);
      pre.setEnd(range.startContainer, range.startOffset);
      prefix = normalizeHighlightText(pre.toString()).slice(-120);
    } catch {}
    try {
      const post = document.createRange();
      post.selectNodeContents(blockEl);
      post.setStart(range.endContainer, range.endOffset);
      suffix = normalizeHighlightText(post.toString()).slice(0, 120);
    } catch {}
  }
  let blockId = '';
  const article = articleById.get(readerState.articleId);
  const blocks = Array.isArray(article?.blocks) ? article.blocks : [];
  if (blocks.length > 0) {
    const selectedBlockText = blockEl === articleEl ? '' : normalizeHighlightText(blockEl.textContent || '');
    const match =
      blocks.find(
        (b) =>
          b?.blockId &&
          selectedBlockText &&
          normalizeHighlightText(b.text || '') === selectedBlockText
      ) ||
      blocks.find(
        (b) => b?.blockId && normalizeHighlightText(b.text || '').includes(quote)
      );
    blockId = match?.blockId || '';
  }
  return { articleId: readerState.articleId, quote, prefix, suffix, blockId };
}

function hideHighlightSelectionBar() {
  const bar = document.getElementById('reader-selection-bar');
  if (bar) bar.hidden = true;
}

function updateHighlightSelectionBar() {
  if (!readerState) {
    pendingHighlightSelection = null;
    hideHighlightSelectionBar();
    return;
  }
  const info = currentReaderSelectionInfo();
  pendingHighlightSelection = info;
  const bar = document.getElementById('reader-selection-bar');
  if (bar) bar.hidden = !info;
}

function scheduleHighlightSelectionCheck() {
  clearTimeout(selectionCheckTimer);
  selectionCheckTimer = setTimeout(() => {
    selectionCheckTimer = null;
    updateHighlightSelectionBar();
  }, 60);
}

document.addEventListener('selectionchange', scheduleHighlightSelectionCheck);

document.addEventListener('pointerdown', (e) => {
  if (e.target?.closest?.('#reader-selection-bar')) e.preventDefault();
});

function loadPendingHighlights() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PENDING_HIGHLIGHTS_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((item) => item && item.tempId && item.articleId && item.quote) : [];
  } catch {
    return [];
  }
}

function savePendingHighlights(items) {
  try {
    localStorage.setItem(PENDING_HIGHLIGHTS_KEY, JSON.stringify(Array.isArray(items) ? items : []));
  } catch {}
}

function queuePendingHighlight(selection) {
  const item = {
    tempId: `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    articleId: selection.articleId,
    quote: selection.quote,
    prefix: selection.prefix || '',
    suffix: selection.suffix || '',
    note: selection.note || '',
    blockId: selection.blockId || '',
    createdAt: new Date().toISOString()
  };
  const queue = loadPendingHighlights();
  queue.push(item);
  savePendingHighlights(queue);
  return item;
}

function pendingToHighlight(item) {
  const article = articleById.get(item.articleId);
  const blog = article ? resolveBlogForArticle(article) : null;
  return {
    id: item.tempId,
    articleId: item.articleId,
    quote: item.quote,
    prefix: item.prefix || '',
    suffix: item.suffix || '',
    note: item.note || '',
    blockId: item.blockId || '',
    createdAt: item.createdAt,
    articleTitle: item.articleTitle || article?.title || '',
    feedTitle: item.feedTitle || blog?.title || '',
    feedDomain: item.feedDomain || blog?.domain || '',
    pending: true
  };
}

function restoreHighlightLocally(highlight) {
  if (!highlight) return;
  savedHighlights = [highlight, ...savedHighlights.filter((item) => item.id !== highlight.id)];
  if (readerState && readerState.articleId === highlight.articleId) {
    readerHighlights = [highlight, ...readerHighlights.filter((item) => item.id !== highlight.id)];
    patchReaderHighlights();
    applyReaderHighlights();
  }
  patchHighlightShelfUi();
}

async function restoreDeletedHighlight(highlight) {
  if (!highlight) return;
  try {
    const res = await createHighlight({
      articleId: highlight.articleId,
      quote: highlight.quote,
      prefix: highlight.prefix || '',
      suffix: highlight.suffix || '',
      note: highlight.note || '',
      blockId: highlight.blockId || ''
    });
    const restored = res?.highlight;
    if (!restored) throw new Error('missing_highlight');
    restoreHighlightLocally(restored);
    showToast('Highlight restored');
  } catch {
    showToast('Could not restore highlight');
  }
}

function restorePendingHighlight(item) {
  if (!item) return;
  const queue = loadPendingHighlights();
  if (!queue.some((entry) => entry.tempId === item.tempId)) {
    queue.push(item);
    savePendingHighlights(queue);
  }
  restoreHighlightLocally(pendingToHighlight(item));
  showToast('Highlight restored');
}

let pendingHighlightsFlush = null;

function flushPendingHighlights() {
  if (pendingHighlightsFlush) return pendingHighlightsFlush;
  pendingHighlightsFlush = (async () => {
    let flushed = 0;
    while (true) {
      const queue = loadPendingHighlights();
      if (queue.length === 0) break;
      const item = queue[0];
      try {
        const res = await createHighlight({
          articleId: item.articleId,
          quote: item.quote,
          prefix: item.prefix || '',
          suffix: item.suffix || '',
          note: item.note || '',
          blockId: item.blockId || ''
        });
        const remaining = loadPendingHighlights().filter((entry) => entry.tempId !== item.tempId);
        savePendingHighlights(remaining);
        const created = res?.highlight;
        if (created) {
          readerHighlights = readerHighlights.map((h) => (h.id === item.tempId ? created : h));
          savedHighlights = savedHighlights.map((h) => (h.id === item.tempId ? created : h));
        }
        flushed += 1;
      } catch (err) {
        const retryable =
          !err?.status || err.status >= 500 || [401, 403, 408, 429].includes(err.status);
        if (retryable) break;
        const remaining = loadPendingHighlights().filter((entry) => entry.tempId !== item.tempId);
        savePendingHighlights(remaining);
      }
    }
    if (flushed > 0) {
      if (readerState) {
        patchReaderHighlights();
        applyReaderHighlights();
      }
      patchHighlightShelfUi();
      showToast(
        flushed === 1 ? 'Offline highlight synced' : `${flushed} offline highlights synced`
      );
    }
    return { flushed };
  })().finally(() => {
    pendingHighlightsFlush = null;
  });
  return pendingHighlightsFlush;
}

function markArticleSavedLocally(articleId) {
  if (!articleId) return;
  if (!state.savedIds.includes(articleId)) {
    state = normalizeTaste({ ...state, savedIds: [articleId, ...state.savedIds] });
    saveLocalTaste(state);
  }
  const saveBtn = document.getElementById('reader-save-btn');
  if (saveBtn) {
    saveBtn.classList.add('is-saved');
    saveBtn.setAttribute('aria-pressed', 'true');
    saveBtn.setAttribute('aria-label', 'Remove from Saved');
    saveBtn.innerHTML = icon('bookmarkFilled', { size: 16 });
  }
  updateDockStates();
  if (savedItemsList.length > 0 && !savedItemsList.some((item) => (item.id || item.articleId) === articleId)) {
    const art = articleById.get(articleId);
    if (art) {
      savedItemsList = [art, ...savedItemsList];
      if (profileOpen) renderSheetForShelfRefresh({ profile: true });
      else if (savedShelfOpen && savedView === 'articles') patchSavedResultsAndCount();
    }
  }
}

function renderReaderHighlightsHtml() {
  const errorHtml = readerHighlightsError
    ? `<p class="reader-highlights-state" role="${readerHighlightsOffline ? 'status' : 'alert'}">${esc(readerHighlightsError)}</p>`
    : '';
  if (!readerHighlights.length) return errorHtml;
  return `
    ${errorHtml}
    <section class="reader-highlights" aria-label="Your highlights">
      <div class="reader-highlights-head">
        <span>Your highlights</span>
        <span class="reader-highlights-count">${readerHighlights.length}</span>
      </div>
      <ul class="reader-highlights-list">
        ${readerHighlights
          .map((h) => {
            const quote = normalizeHighlightText(h.quote);
            const created = h.createdAt ? formatRelativeTime(h.createdAt) : '';
            const editing = readerNoteEditingId === h.id;
            return `
              <li class="reader-highlight-item">
                <blockquote class="reader-highlight-quote">“${esc(quote)}”</blockquote>
                ${h.note ? `<p class="reader-highlight-note">${esc(h.note)}</p>` : ''}
                ${
                  editing
                    ? `<div class="reader-highlight-note-form">
                         <label class="sr-only" for="reader-note-input">Highlight note</label>
                         <textarea id="reader-note-input" rows="2" maxlength="1000" placeholder="Add a note…">${esc(h.note || '')}</textarea>
                         <div class="reader-highlight-note-actions">
                           <button type="button" class="btn-primary" data-action="save-highlight-note" data-highlight-id="${esc(h.id)}" ${highlightNoteSaving ? 'disabled' : ''}>${highlightNoteSaving ? 'Saving…' : 'Save note'}</button>
                           <button type="button" class="btn-secondary" data-action="cancel-highlight-note">Cancel</button>
                         </div>
                       </div>`
                    : ''
                }
                <div class="reader-highlight-meta">
                  ${created ? `<span class="reader-highlight-date">${esc(created)}</span>` : '<span></span>'}
                  <div class="reader-highlight-controls">
                    <button
                      type="button"
                      class="btn-secondary reader-highlight-delete"
                      data-action="edit-highlight-note"
                      data-highlight-id="${esc(h.id)}"
                      aria-label="${h.note ? 'Edit highlight note' : 'Add highlight note'}"
                    >
                      ${h.note ? 'Edit note' : 'Add note'}
                    </button>
                    <button
                      type="button"
                      class="btn-secondary reader-highlight-delete"
                      data-action="delete-reader-highlight"
                      data-highlight-id="${esc(h.id)}"
                      aria-label="Remove highlight"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              </li>
            `;
          })
          .join('')}
      </ul>
    </section>
  `;
}

function patchReaderHighlights() {
  const slot = document.getElementById('reader-highlights-slot');
  if (slot) slot.innerHTML = renderReaderHighlightsHtml();
}

function applyReaderHighlights() {
  const articleEl = readerMount.querySelector('.reader-article');
  if (!articleEl) return;
  articleEl.querySelectorAll('mark.reader-highlight').forEach((mark) => {
    const parent = mark.parentNode;
    mark.replaceWith(document.createTextNode(mark.textContent || ''));
    parent?.normalize?.();
  });
  if (!readerHighlights.length) return;
  const skipSelector =
    '.reader-highlights, .reader-highlights-state, .reader-kicker, .reader-byline-row, .reader-footer-nav';
  const blockSelector =
    'p, li, blockquote, figcaption, h2, h3, h4, h5, h6, pre, td, th, dt, dd';
  const article = readerState ? articleById.get(readerState.articleId) : null;
  const blockTexts = new Map();
  for (const block of Array.isArray(article?.blocks) ? article.blocks : []) {
    if (block?.blockId) blockTexts.set(block.blockId, normalizeHighlightText(block.text || ''));
  }

  const collectText = () => {
    const walker = document.createTreeWalker(articleEl, NodeFilter.SHOW_TEXT);
    const entries = [];
    let full = '';
    let lastBlock = null;
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || !node.nodeValue || parent.closest(skipSelector)) continue;
      if (parent.closest('mark.reader-highlight')) continue;
      const blockEl = parent.closest(blockSelector) || articleEl;
      if (lastBlock && blockEl !== lastBlock && full) full += '\n';
      lastBlock = blockEl;
      const start = full.length;
      full += node.nodeValue;
      entries.push({ node, blockEl, start, end: full.length });
    }
    return { entries, full };
  };

  for (const highlight of readerHighlights) {
    const quote = normalizeHighlightText(highlight.quote);
    if (!quote) continue;
    const words = quote.split(' ').filter(Boolean);
    if (!words.length) continue;
    let re;
    try {
      re = new RegExp(words.map(escapeHighlightRegex).join('\\s+'), 'g');
    } catch {
      continue;
    }
    const { entries, full } = collectText();
    if (!entries.length || !full) continue;
    const matches = [];
    let match;
    while ((match = re.exec(full)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      matches.push({ start: match.index, end: match.index + match[0].length });
      if (matches.length >= 200) break;
    }
    if (!matches.length) continue;

    const prefix = normalizeHighlightText(highlight.prefix || '');
    const suffix = normalizeHighlightText(highlight.suffix || '');
    const blockText = highlight.blockId ? blockTexts.get(highlight.blockId) || '' : '';
    let best = null;
    let bestScore = -1;
    for (const candidate of matches) {
      const before = normalizeHighlightText(full.slice(Math.max(0, candidate.start - 200), candidate.start));
      const after = normalizeHighlightText(full.slice(candidate.end, Math.min(full.length, candidate.end + 200)));
      let score = 0;
      if (prefix && before.endsWith(prefix)) score += 3;
      else if (prefix && before.includes(prefix.slice(-Math.min(prefix.length, 40)))) score += 1;
      if (suffix && after.startsWith(suffix)) score += 3;
      else if (suffix && after.includes(suffix.slice(0, Math.min(suffix.length, 40)))) score += 1;
      if (blockText) {
        const entry = entries.find((e) => candidate.start >= e.start && candidate.start < e.end);
        const domBlock = normalizeHighlightText(entry?.blockEl?.textContent || '');
        if (
          domBlock &&
          (domBlock === blockText ||
            domBlock.includes(blockText.slice(0, 40)) ||
            blockText.includes(domBlock.slice(0, 40)))
        ) {
          score += 2;
        }
      }
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
        if (score >= 8) break;
      }
    }
    if (!best) continue;

    const segments = [];
    for (const entry of entries) {
      if (entry.end <= best.start || entry.start >= best.end) continue;
      const localStart = Math.max(0, best.start - entry.start);
      const localEnd = Math.min(entry.end - entry.start, best.end - entry.start);
      if (localEnd > localStart) segments.push({ node: entry.node, localStart, localEnd });
    }
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const { node, localStart, localEnd } = segments[i];
      if (!node.parentNode) continue;
      const text = node.nodeValue || '';
      if (localStart >= localEnd || localEnd > text.length) continue;
      if (node.parentElement?.closest('mark.reader-highlight')) continue;
      let target = node;
      if (localEnd < text.length) target.splitText(localEnd);
      if (localStart > 0) target = target.splitText(localStart);
      const mark = document.createElement('mark');
      mark.className = 'reader-highlight';
      mark.setAttribute('data-highlight-id', highlight.id);
      target.parentNode?.replaceChild(mark, target);
      mark.appendChild(target);
    }
  }
}

async function refreshReaderHighlights(articleId) {
  const token = ++readerHighlightsToken;
  readerHighlights = [];
  readerHighlightsError = '';
  readerHighlightsOffline = false;
  try {
    const items = await getHighlights(articleId);
    if (token !== readerHighlightsToken || readerState?.articleId !== articleId) return;
    const pending = loadPendingHighlights()
      .filter((item) => item.articleId === articleId)
      .map(pendingToHighlight);
    readerHighlights = [...pending, ...(Array.isArray(items) ? items : [])];
  } catch {
    if (token !== readerHighlightsToken || readerState?.articleId !== articleId) return;
    readerHighlights = loadPendingHighlights()
      .filter((item) => item.articleId === articleId)
      .map(pendingToHighlight);
    const offlineNow =
      isOffline || (typeof navigator !== 'undefined' && navigator.onLine === false);
    readerHighlightsOffline = offlineNow;
    readerHighlightsError = offlineNow
      ? 'Highlights will appear when online.'
      : 'Highlights could not load. Try again in a moment.';
  }
  if (token !== readerHighlightsToken || readerState?.articleId !== articleId) return;
  patchReaderHighlights();
  applyReaderHighlights();
}

function applyReaderDropCap() {
  const paragraph = readerMount.querySelector(
    '.reader-article > p:not(.reader-loading):not(.reader-highlights-state)'
  );
  if (!paragraph) return;
  const firstText = paragraph.firstChild;
  if (!firstText || firstText.nodeType !== Node.TEXT_NODE) return;
  const raw = firstText.nodeValue || '';
  const chars = Array.from(raw.replace(/^\s+/, ''));
  if (chars.length === 0) return;
  const firstChar = chars.shift();
  const span = document.createElement('span');
  span.className = 'reader-dropcap';
  span.textContent = firstChar;
  firstText.nodeValue = chars.join('');
  paragraph.insertBefore(span, firstText);
}

function renderReader() {
  syncDocumentTitle();
  if (!readerState) {
    readerMoreOpen = false;
    readerLightbox = null;
    readerNoteEditingId = null;
    readerHeadings = [];
    readerMount.innerHTML = '';
    return;
  }
  const article = articleById.get(readerState.articleId);
  if (!article) {
    readerState = null;
    readerHeadings = [];
    readerMoreOpen = false;
    readerLightbox = null;
    readerNoteEditingId = null;
    readerMount.innerHTML = '';
    return;
  }
  const blog = resolveBlogForArticle(article);
  const accent = safeAccentHex(state.theme === 'dark' ? blog.accentDark : blog.accentLight);
  const isSaved = state.savedIds.includes(article.id);
  const safePostUrl = safeHttpUrl(article.canonicalUrl);
  const heroImgUrl = failedImageIds.has(article.id)
    ? ''
    : proxiedMediaUrl(article.heroImage?.proxiedUrl || article.heroImage?.url);
  const mins = Number(article.estimatedReadMinutes) || 1;

  const blogArticles = deck.filter((a) => a.feedId === blog.id);
  const curBlogIdx = blogArticles.findIndex((a) => a.id === article.id);
  const nextFromBlog = blogArticles.length > 1 && curBlogIdx >= 0
    ? blogArticles[(curBlogIdx + 1) % blogArticles.length]
    : null;
  const nextDeckCard = deck.length > 1 ? deck[(postIndex + 1) % deck.length] : null;
  const nextDeckArticle = nextDeckCard && nextDeckCard.id !== article.id ? nextDeckCard : null;

  let bodyHtml = article.readerHtml || buildFallbackReaderHtml(article);
  if (readerState.resumeAnchorId) {
    if (bodyHtml.includes('data-resume-anchor="true"')) {
      bodyHtml = bodyHtml.replace(
        /<span[^>]*data-resume-anchor="true"[^>]*><\/span>/i,
        '<div id="resume-anchor" data-resume-anchor="true" class="reader-resume-banner">Resumed right after your highlight slides</div>'
      );
    } else if (readerState.resumeAnchorId !== 'resume-anchor') {
      const targetIdEsc = readerState.resumeAnchorId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      bodyHtml = bodyHtml.replace(
        new RegExp(`(<[^>]+id=["']${targetIdEsc}["'][^>]*>)`, 'i'),
        '<div id="resume-anchor" data-resume-anchor="true" class="reader-resume-banner">Resumed right after your highlight slides</div>$1'
      );
    }
  }

  const prepared = prepareReaderBody(bodyHtml);
  bodyHtml = prepared.html;
  const headings = prepared.headings;
  readerHeadings = headings;
  const articleLang = String(article.language || 'en').trim() || 'en';
  const articleDir = languageDirection(articleLang);
  const contentsButtonsHtml = headings
    .map(
      (h) => `
        <button
          type="button"
          class="reader-contents-item level-${h.level}"
          data-action="jump-reader-heading"
          data-anchor-id="${esc(h.id)}"
        >
          ${esc(h.text)}
        </button>
      `
    )
    .join('');
  const mobileContentsHtml =
    headings.length >= 3
      ? `
        <details class="reader-contents-mobile">
          <summary>Contents</summary>
          <nav class="reader-contents-nav" aria-label="Article sections">
            ${contentsButtonsHtml}
          </nav>
        </details>
      `
      : '';

  const rawHeroUrl = safeMediaUrl(article.heroImage?.url);
  const showHeroFigure =
    Boolean(heroImgUrl) &&
    !(rawHeroUrl && htmlContainsImageUrl(bodyHtml, rawHeroUrl)) &&
    !htmlContainsImageUrl(bodyHtml, heroImgUrl);
  const authorName = String(article.author || blog.author || '').trim();
  const bylineName = authorName || blog.title || 'Independent Blog';
  const bylineMetaParts = [];
  if (authorName && blog.title) bylineMetaParts.push(blog.title);
  else if (!authorName && (blog.domain || blog.title)) bylineMetaParts.push(blog.domain || blog.title);
  bylineMetaParts.push(formatAge(article.publishedAt));
  bylineMetaParts.push(`${mins} min read`);
  const initialLetter = esc((blog.title || '?').trim()[0] || '?');

  const contentsHtml =
    headings.length >= 3
      ? `
        <aside class="reader-contents" aria-label="Contents" lang="${esc(articleLang)}" dir="${articleDir}">
          <div class="reader-contents-title">Contents</div>
          <nav class="reader-contents-nav" aria-label="Article sections">
            ${contentsButtonsHtml}
          </nav>
        </aside>
      `
      : '';

  readerMount.innerHTML = `
    <div class="reader-overlay" role="dialog" aria-modal="true" aria-labelledby="reader-article-title">
      <a class="skip-link reader-skip-link" href="#reader-article-title">Skip to article</a>
      <header class="reader-header">
        <div class="reader-bar">
          <button type="button" class="chrome-pill reader-back-btn" data-action="close-reader" aria-label="${esc(readerBackUi().full)}">
            ${icon('back', { size: 15 })}
            <span class="reader-back-full">${esc(readerBackUi().full)}</span>
            <span class="reader-back-short">${esc(readerBackUi().short)}</span>
          </button>
          <div class="reader-crumb">
            <span class="reader-crumb-context">
              <button
                type="button"
                class="reader-crumb-blog"
                data-action="open-creator-profile"
                data-blog-id="${esc(blog.id)}"
                aria-label="Open ${esc(blog.title)} profile"
              >${esc(blog.title)}</button>
              <span aria-hidden="true"> · </span>
              <span class="reader-crumb-title" dir="auto">${esc(article.title)}</span>
              <span aria-hidden="true"> · </span>
            </span>
            <span id="reader-percent">0%</span><span class="reader-read-word"> read</span>
          </div>
          <div class="top-chrome-actions reader-actions">
            <button
              type="button"
              class="chrome-pill"
              data-action="toggle-aa"
              aria-label="Typography settings"
              aria-expanded="${aaPopoverOpen ? 'true' : 'false'}"
            >
              Aa
            </button>
            <button
              id="reader-save-btn"
              type="button"
              class="chrome-pill ${isSaved ? 'is-saved' : ''}"
              data-action="toggle-save"
              data-article-id="${esc(article.id)}"
              aria-label="${isSaved ? 'Remove from Saved' : 'Save article'}"
              aria-pressed="${isSaved ? 'true' : 'false'}"
            >
              ${icon(isSaved ? 'bookmarkFilled' : 'bookmark', { size: 16 })}
            </button>
            <button
              type="button"
              class="chrome-pill reader-more-btn"
              data-action="toggle-reader-more"
              aria-label="More article actions"
              aria-haspopup="menu"
              aria-expanded="${readerMoreOpen ? 'true' : 'false'}"
            >
              ${moreDotsIcon(17)}
            </button>
            ${
              safePostUrl
                ? `<a
                     class="chrome-pill reader-open-original"
                     href="${esc(safePostUrl)}"
                     target="_blank"
                     rel="noopener noreferrer"
                     data-action="track-original"
                     aria-label="Open original article (opens in new tab)"
                   >
                     ${icon('external', { size: 15 })}
                     <span class="reader-open-full">Open original</span>
                     <span class="reader-open-short">Original</span>
                   </a>`
                : ''
            }
          </div>
        </div>
        <div class="reader-progress-track">
          <div id="reader-progress-fill" class="reader-progress-fill"></div>
        </div>
      </header>

      <div id="reader-aa-slot">${renderAaPopoverHtml()}</div>
      <div id="reader-more-slot">${renderReaderMorePopoverHtml(article, blog)}</div>

      <div id="reader-scroll" class="reader-scroll" tabindex="0" role="region" aria-label="Article content">
        <div class="reader-layout">
          <article class="reader-article" lang="${esc(articleLang)}" dir="${articleDir}">
            <div class="reader-kicker">${esc(heroKickerText(article, blog))}</div>
            <h1 id="reader-article-title" tabindex="-1" dir="auto">${esc(article.title)}</h1>
            <div class="reader-byline-row">
              <div class="reader-byline">
                <span class="blog-monogram reader-avatar" style="background: ${accent};" aria-hidden="true">${initialLetter}</span>
                <div class="reader-byline-text">
                  <div class="reader-byline-name" dir="auto">${esc(bylineName)}</div>
                  <div class="reader-byline-meta">${esc(bylineMetaParts.join(' · '))}</div>
                </div>
              </div>
            </div>
            ${
              showHeroFigure
                ? `<figure class="reader-hero-figure"><img src="${esc(heroImgUrl)}" alt="${esc(article.heroImage?.alt || article.title)}" decoding="async" referrerpolicy="no-referrer" data-action="open-reader-image" role="button" tabindex="0" aria-label="Open image: ${esc(article.heroImage?.alt || article.title)}" /></figure>`
                : ''
            }
            <div id="reader-highlights-slot">${renderReaderHighlightsHtml()}</div>
            ${mobileContentsHtml}
            ${readerState.loading ? `<p class="reader-loading">Loading full article…</p>` : ''}
            ${bodyHtml}

            <div class="reader-footer-nav">
              <span class="reader-footer-note">
                Reading position remembered locally<span class="reader-esc-hint"> · Esc to return to stream</span>
              </span>
              <div class="reader-footer-actions">
                ${
                  nextDeckArticle
                    ? `<button type="button" class="btn-primary reader-next-btn" data-action="open-next-article-in-reader">
                         Next article ${icon('arrowRight', { size: 15 })}
                       </button>`
                    : ''
                }
                ${
                  nextFromBlog && nextFromBlog.id !== nextDeckArticle?.id
                    ? `<button type="button" class="btn-secondary reader-next-btn" data-action="open-next-in-reader" data-article-id="${esc(nextFromBlog.id)}">
                         Next from ${esc(blog.title)} ${icon('arrowRight', { size: 15 })}
                       </button>`
                    : ''
                }
                <button
                  type="button"
                  class="btn-secondary reader-next-btn"
                  data-action="enter-blog-stream"
                  data-blog-id="${esc(blog.id)}"
                >
                  More from ${esc(blog.title)}
                </button>
              </div>
            </div>
          </article>
          ${contentsHtml}
        </div>
      </div>
      <div id="reader-selection-bar" class="reader-selection-bar" hidden>
        <button type="button" class="btn-primary reader-highlight-btn" data-action="save-highlight-selection">
          Highlight
        </button>
      </div>
      <div id="reader-lightbox-slot">${renderReaderLightboxHtml()}</div>
    </div>
  `;

  applyReaderDropCap();
  applyReaderHighlights();
  const scroller = document.getElementById('reader-scroll');
  if (scroller) {
    attachReaderEdgeGestures(article, blog, scroller);
    scroller.addEventListener(
      'scroll',
      () => {
        updateReaderScrollState();
        const maxScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
        const ratio = Math.min(1, Math.max(0, scroller.scrollTop / maxScroll));
        if (readerState?.articleId === article.id && !readerState.loading && readerState.restored) {
          clearTimeout(readerPositionSaveTimer);
          readerPositionSaveTimer = setTimeout(() => {
            if (readerState?.articleId === article.id) {
              persistReaderPosition(article.id, ratio);
            }
          }, 150);
        }
        if (ratio >= 0.65 && readerState) {
          emitSignalOnce(article, 'reader-deep-scroll', { scrollDepthRatio: Number(ratio.toFixed(2)) });
        }
      },
      { passive: true }
    );
    requestAnimationFrame(() => {
      updateReaderScrollState();
      if (!readerState || readerState.articleId !== article.id || readerState.loading || readerState.restored) {
        return;
      }
      readerState.restored = true;
      const activeScroller = document.getElementById('reader-scroll');
      if (!activeScroller) return;
      if (readerState.resumeAnchorId) {
        const anchor = activeScroller.querySelector('[data-resume-anchor="true"]');
        if (anchor) {
          anchor.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
          return;
        }
      }
      const ratio = Number(readerState.restoreRatio);
      if (Number.isFinite(ratio) && ratio > 0.005) {
        const maxScroll = Math.max(0, activeScroller.scrollHeight - activeScroller.clientHeight);
        activeScroller.scrollTop = Math.round(ratio * maxScroll);
      }
      updateReaderScrollState();
    });
  }
}

function renderAaPopoverHtml() {
  if (!aaPopoverOpen) return '';
  return `
    <div class="aa-popover" role="region" aria-label="Typography settings">
      <div class="aa-row">
        <span class="aa-label">Font</span>
        <div class="segmented-row">
          ${['serif', 'sans', 'mono']
            .map(
              (f) => `
            <button
              type="button"
              class="seg-btn"
              data-action="set-reader-font"
              data-value="${f}"
              aria-pressed="${state.readerPrefs.fontFamily === f ? 'true' : 'false'}"
            >
              ${f[0].toUpperCase() + f.slice(1)}
            </button>
          `
            )
            .join('')}
        </div>
      </div>
      <div class="aa-row">
        <span class="aa-label">Size</span>
        <div class="segmented-row">
          ${['sm', 'md', 'lg']
            .map(
              (s) => `
            <button
              type="button"
              class="seg-btn"
              data-action="set-reader-size"
              data-value="${s}"
              aria-pressed="${state.readerPrefs.fontSize === s ? 'true' : 'false'}"
            >
              ${s.toUpperCase()}
            </button>
          `
            )
            .join('')}
        </div>
      </div>
      <div class="aa-row">
        <span class="aa-label">Theme</span>
        <div class="segmented-row" style="grid-template-columns: 1fr 1fr;">
          <button
            type="button"
            class="seg-btn"
            data-action="set-theme"
            data-value="light"
            aria-pressed="${state.theme === 'light' ? 'true' : 'false'}"
          >
            Archival Paper
          </button>
          <button
            type="button"
            class="seg-btn"
            data-action="set-theme"
            data-value="dark"
            aria-pressed="${state.theme === 'dark' ? 'true' : 'false'}"
          >
            Espresso
          </button>
        </div>
      </div>
    </div>
  `;
}

function readerArticleUrl(article) {
  if (!article?.id) return location.href;
  return new URL(`/articles/${encodeURIComponent(article.id)}`, location.origin).href;
}

function renderReaderMorePopoverHtml(article, blog) {
  if (!readerMoreOpen || !article) return '';
  const isLiked = state.likedIds.includes(article.id);
  const isFollowing = state.followedFeedIds.includes(blog?.id);
  return `
    <div class="reader-action-popover" role="menu" aria-label="Article actions">
      <button type="button" class="reader-action-item" role="menuitem" data-action="toggle-like" data-article-id="${esc(article.id)}">
        ${icon(isLiked ? 'heartFilled' : 'heart', { size: 17 })}
        <span>${isLiked ? 'Liked' : 'Like'}</span>
      </button>
      <button type="button" class="reader-action-item" role="menuitem" data-action="follow-blog" data-blog-id="${esc(blog.id)}">
        ${icon(isFollowing ? 'following' : 'follow', { size: 17 })}
        <span>${isFollowing ? 'Following blog' : 'Follow blog'}</span>
      </button>
      <button type="button" class="reader-action-item" role="menuitem" data-action="copy-link">
        ${icon('link', { size: 17 })}
        <span>Copy link</span>
      </button>
      <button type="button" class="reader-action-item" role="menuitem" data-action="share-article">
        ${icon('share', { size: 17 })}
        <span>Share</span>
      </button>
      <button type="button" class="reader-action-item" role="menuitem" data-action="print-article">
        ${icon('printer', { size: 17 })}
        <span>Print</span>
      </button>
    </div>
  `;
}

function patchReaderMorePopover() {
  const slot = document.getElementById('reader-more-slot');
  const button = readerMount.querySelector('[data-action="toggle-reader-more"]');
  if (button) button.setAttribute('aria-expanded', readerMoreOpen ? 'true' : 'false');
  if (!slot) return;
  if (!readerMoreOpen || !readerState) {
    slot.innerHTML = '';
    return;
  }
  const article = articleById.get(readerState.articleId);
  if (!article) {
    slot.innerHTML = '';
    return;
  }
  slot.innerHTML = renderReaderMorePopoverHtml(article, resolveBlogForArticle(article));
}

function renderReaderLightboxHtml() {
  if (!readerLightbox) return '';
  return `
    <div class="reader-lightbox" role="dialog" aria-modal="true" aria-label="${esc(readerLightbox.alt || 'Image preview')}">
      <button type="button" class="reader-lightbox-backdrop" data-action="close-lightbox" tabindex="-1" aria-label="Close image preview"></button>
      <button type="button" class="reader-lightbox-close" data-action="close-lightbox" aria-label="Close image preview">
        ${icon('close', { size: 20 })}
      </button>
      <img class="reader-lightbox-image" src="${esc(readerLightbox.src)}" alt="${esc(readerLightbox.alt || '')}" />
      ${readerLightbox.caption ? `<p class="reader-lightbox-caption">${esc(readerLightbox.caption)}</p>` : ''}
    </div>
  `;
}

function patchReaderLightbox() {
  const slot = document.getElementById('reader-lightbox-slot');
  if (slot) slot.innerHTML = renderReaderLightboxHtml();
  const overlay = readerMount.querySelector('.reader-overlay');
  if (overlay) overlay.classList.toggle('is-lightbox-open', Boolean(readerLightbox));
  const lightboxOpen = Boolean(readerLightbox);
  ['.reader-header', '.reader-scroll'].forEach((selector) => {
    const el = readerMount.querySelector(selector);
    if (!el) return;
    el.inert = lightboxOpen;
    if (lightboxOpen) el.setAttribute('aria-hidden', 'true');
    else el.removeAttribute('aria-hidden');
  });
}

function openReaderLightbox(trigger) {
  const img = trigger instanceof HTMLImageElement ? trigger : trigger?.querySelector?.('img');
  if (!(img instanceof HTMLImageElement)) return;
  const src = img.currentSrc || img.getAttribute('src') || '';
  if (!src) return;
  readerMoreOpen = false;
  patchReaderMorePopover();
  const figure = img.closest('figure');
  readerLightbox = {
    src,
    alt: img.getAttribute('alt') || '',
    caption: figure?.querySelector('figcaption')?.textContent?.trim() || '',
    returnFocus: img
  };
  patchReaderLightbox();
  requestAnimationFrame(() => {
    const closeBtn = readerMount.querySelector('.reader-lightbox-close');
    if (closeBtn instanceof HTMLElement) closeBtn.focus({ preventScroll: true });
  });
}

function closeReaderLightbox() {
  if (!readerLightbox) return false;
  const returnFocus = readerLightbox.returnFocus;
  readerLightbox = null;
  patchReaderLightbox();
  if (returnFocus instanceof HTMLElement && returnFocus.isConnected) {
    returnFocus.focus({ preventScroll: true });
  }
  return true;
}

function patchAaPopoverInPlace() {
  const focusDesc = captureFocusDescriptor();
  const slot = document.getElementById('reader-aa-slot');
  if (slot) slot.innerHTML = renderAaPopoverHtml();
  const aaBtn = readerMount.querySelector('[data-action="toggle-aa"]');
  if (aaBtn) aaBtn.setAttribute('aria-expanded', aaPopoverOpen ? 'true' : 'false');
  if (focusDesc) restoreFocusDescriptor(focusDesc);
}

function applyReaderTypographyPreservingScroll(patch) {
  const scroller = document.getElementById('reader-scroll');
  const prevMax = scroller ? Math.max(1, scroller.scrollHeight - scroller.clientHeight) : 1;
  const prevRatio = scroller ? scroller.scrollTop / prevMax : 0;

  persistTastePatch({ readerPrefs: { ...state.readerPrefs, ...patch } });
  patchAaPopoverInPlace();
  renderStream();

  if (scroller) {
    requestAnimationFrame(() => {
      const nextMax = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
      scroller.scrollTop = Math.round(prevRatio * nextMax);
      const fill = document.getElementById('reader-progress-fill');
      if (fill) {
        fill.style.width = `${Math.min(100, Math.round(prevRatio * 100))}%`;
      }
    });
  }
}

function browseTopicLabel(topicId) {
  return (topics || []).find((topic) => topic.id === topicId)?.label || topicId;
}

function filteredBrowseFeeds() {
  const q = browseQuery.trim().toLowerCase();
  return browseFeeds.filter((feed) => {
    if (browseTopic !== 'all' && !(Array.isArray(feed.topics) && feed.topics.includes(browseTopic))) {
      return false;
    }
    if (!q) return true;
    const topicLabels = (Array.isArray(feed.topics) ? feed.topics : []).map(browseTopicLabel);
    return [feed.title, feed.domain, feed.bio, ...topicLabels, ...(feed.topics || [])]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(q);
  });
}

function filteredHubReaders() {
  const q = browseQuery.trim().toLowerCase();
  if (!q) return hubReaders;
  return hubReaders.filter((reader) => {
    return [reader.username, reader.displayName, reader.bio]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(q);
  });
}

function browseCountLabel() {
  const filtered = filteredBrowseFeeds().length;
  const total = browseFeeds.length;
  if (browseFeedsLoading && total === 0) return 'Loading directory…';
  if (total === 0) return '';
  const q = browseQuery.trim();
  if (q) return `${filtered} of ${total} ${total === 1 ? 'blog' : 'blogs'}`;
  if (browseTopic !== 'all') {
    return `${filtered} ${filtered === 1 ? 'blog' : 'blogs'} in ${browseTopicLabel(browseTopic)}`;
  }
  return `${total} ${total === 1 ? 'blog' : 'blogs'}`;
}

function hubReadersCountLabel() {
  if (hubReadersLoading && hubReaders.length === 0) return 'Loading readers…';
  const filtered = filteredHubReaders().length;
  const total = hubReaders.length;
  if (total === 0) return '';
  if (browseQuery.trim()) return `${filtered} of ${total} ${total === 1 ? 'reader' : 'readers'}`;
  return `${total} ${total === 1 ? 'reader' : 'readers'}`;
}

function renderHubLibraryHtml() {
  if (browseFeedsLoading && browseFeeds.length === 0) {
    return `<p class="saved-empty" role="status">Loading blogs…</p>`;
  }
  if (browseFeedsError && browseFeeds.length === 0) {
    return `<div class="browse-error"><p class="saved-empty" role="alert">${esc(browseFeedsError)}</p><button type="button" class="btn-secondary" data-action="retry-browse">Try again</button></div>`;
  }
  const items = filteredBrowseFeeds();
  if (items.length === 0) {
    return `<p class="saved-empty">${
      browseFeeds.length === 0
        ? 'No blogs in the directory yet.'
        : `No blogs match ${browseQuery.trim() ? `“${esc(browseQuery.trim())}”` : 'this topic'}.`
    }</p>`;
  }
  return `<div class="browse-list hub-library-list">${items
    .map((feed) => {
      const accent = safeAccentHex(state.theme === 'dark' ? feed.accentDark : feed.accentLight);
      const letter = esc((feed.title || '?').trim()[0] || '?');
      const isFollowing = state.followedFeedIds.includes(feed.id);
      const topicLabels = (Array.isArray(feed.topics) ? feed.topics : [])
        .map(browseTopicLabel)
        .filter(Boolean);
      return `
        <article class="browse-item hub-feed-item">
          <div class="browse-item-top">
            <button
              type="button"
              class="browse-identity"
              data-action="open-creator-profile"
              data-blog-id="${esc(feed.id)}"
            >
              <span class="blog-dot" style="background: ${accent};" aria-hidden="true">${letter}</span>
              <span class="browse-identity-text">
                <span class="discovery-item-title" dir="auto">${esc(feed.title || 'Untitled Blog')}</span>
                <span class="discovery-item-domain">${esc(feed.domain || '')}</span>
                <span class="sr-only">Open blog profile</span>
              </span>
            </button>
            <button
              type="button"
              class="follow-pill-btn ${isFollowing ? 'is-following' : ''}"
              data-action="follow-blog"
              data-blog-id="${esc(feed.id)}"
              aria-pressed="${isFollowing ? 'true' : 'false'}"
            >
              ${icon(isFollowing ? 'following' : 'follow', { size: 14 })}
              <span>${isFollowing ? 'Following' : 'Follow'}</span>
            </button>
          </div>
          ${feed.bio ? `<p class="discovery-item-bio">${esc(feed.bio)}</p>` : ''}
          <div class="browse-item-footer">
            <div class="browse-tags">${topicLabels
              .map((label) => `<span class="creator-topic">${esc(label)}</span>`)
              .join('')}</div>
            <button
              type="button"
              class="btn-secondary browse-read-btn"
              data-action="enter-blog-stream"
              data-blog-id="${esc(feed.id)}"
            >
              Read latest
            </button>
          </div>
        </article>
      `;
    })
    .join('')}</div>`;
}

function renderHubReadersHtml() {
  if (hubReadersLoading && hubReaders.length === 0) {
    return `<p class="saved-empty" role="status">Loading readers on this server…</p>`;
  }
  if (hubReadersError && hubReaders.length === 0) {
    return `<div class="browse-error"><p class="saved-empty" role="alert">${esc(hubReadersError)}</p><button type="button" class="btn-secondary" data-action="retry-hub-readers">Try again</button></div>`;
  }
  if (!hubReadersLoaded) {
    return `<p class="saved-empty" role="status">Loading readers on this server…</p>`;
  }
  const readers = filteredHubReaders();
  if (readers.length === 0) {
    return `<p class="saved-empty">No readers match “${esc(browseQuery.trim())}”.</p>`;
  }
  const selfUsername = String(authState.user?.username || '');
  return `<div class="hub-readers-list">${readers
    .map((reader) => {
      const name = String(reader.displayName || reader.username || 'Reader');
      const initial = esc(name.trim()[0] || '?');
      const isSelf = reader.username === selfUsername;
      const username = String(reader.username || '');
      return `<article class="hub-reader-item">
        <div class="hub-reader-top">
          <span class="profile-avatar profile-avatar-sm" aria-hidden="true">${initial}</span>
          <div class="hub-reader-text">
            <span class="discovery-item-title" dir="auto">${esc(name)}</span>
            <span class="discovery-item-domain">@${esc(username)}</span>
          </div>
        </div>
        ${reader.bio ? `<p class="discovery-item-bio">${esc(reader.bio)}</p>` : ''}
        <div class="hub-reader-actions">
          <a
            class="btn-secondary"
            href="/u/${encodeURIComponent(username)}"
            data-action="open-reader-profile"
            data-username="${esc(username)}"
          >${isSelf ? 'Open profile' : 'View profile'}</a>
        </div>
      </article>`;
    })
    .join('')}</div>`;
}

function renderHubReadersSectionHtml() {
  if (hubReadersLoaded && hubReaders.length === 0 && !hubReadersError) return '';
  return `<section class="hub-readers-section" aria-label="Readers on this server">
    <div class="hub-section-head">
      <div><span class="hub-kicker">Community</span><h2>Readers on this server</h2></div>
      <span id="hub-readers-count" class="browse-count">${esc(hubReadersCountLabel())}</span>
    </div>
    <div id="hub-readers">${renderHubReadersHtml()}</div>
  </section>`;
}

function renderDiscoveryEditorialHtml() {
  if (discoveryLoading && !discoveryData) {
    return `<section class="hub-card hub-loading-card" role="status">
      <span class="hub-kicker">Discover</span>
      <h2 class="hub-card-title">Loading today’s story…</h2>
      <p class="discovery-sub">Gathering independent writing from your topics and packs.</p>
    </section>`;
  }
  let out = '';
  if (discoveryError) {
    out += `<section class="hub-card hub-error-card" role="alert">
      <span class="hub-kicker">Discover</span>
      <p class="saved-empty">${esc(discoveryError)}</p>
      <button type="button" class="btn-secondary" data-action="retry-discovery">Try again</button>
    </section>`;
  }
  const data = discoveryData;
  if (!data) {
    return out || `<section class="hub-card hub-loading-card" role="status"><p class="saved-empty">Loading Discover…</p></section>`;
  }
  const story = data.story || null;
  const pick = data.pickOfDay || null;
  const packs = Array.isArray(data.packs) ? data.packs : [];

  let storyHtml = '';
  if (story) {
    const topicLabels = (story.topics || []).map(topicLabelById).filter(Boolean);
    const leadFeed = story.leadFeed || null;
    const leadArticle = story.leadArticle || null;
    const leadAccent = leadFeed
      ? safeAccentHex(state.theme === 'dark' ? leadFeed.accentDark : leadFeed.accentLight)
      : 'var(--accent)';
    const leadLetter = esc((leadFeed?.title || '?').trim()[0] || '?');
    const packExists = story.packId && packs.some((pack) => pack.id === story.packId);
    storyHtml = `<article class="hub-story-card">
      <div class="hub-story-head">
        <span class="hub-kicker">Today’s story</span>
        <span class="hub-story-date">${esc(data.date || '')}</span>
      </div>
      <h2 class="hub-story-title" dir="auto">${esc(story.title || 'Independent writing')}</h2>
      <p class="hub-story-dek">${esc(story.dek || '')}</p>
      ${
        topicLabels.length
          ? `<div class="creator-topics">${topicLabels
              .map((label) => `<span class="creator-topic">${esc(label)}</span>`)
              .join('')}</div>`
          : ''
      }
      ${
        leadFeed
          ? `<div class="hub-story-lead">
              <button type="button" class="browse-identity hub-story-lead-btn" data-action="open-creator-profile" data-blog-id="${esc(leadFeed.id)}">
                <span class="blog-dot" style="background: ${leadAccent};" aria-hidden="true">${leadLetter}</span>
                <span class="browse-identity-text">
                  <span class="discovery-item-title" dir="auto">${esc(leadFeed.title || 'Independent Blog')}</span>
                  <span class="discovery-item-domain">${esc(leadFeed.domain || '')}</span>
                </span>
              </button>
            </div>`
          : ''
      }
      ${
        leadArticle
          ? `<div class="hub-story-article">
              <span class="creator-section-title">Lead article</span>
              <span class="hub-story-article-title" dir="auto">${esc(leadArticle.title || 'Untitled')}</span>
              <span class="creator-archive-meta">${esc(formatAge(leadArticle.publishedAt))} · ${Number(leadArticle.estimatedReadMinutes) || 1} min read</span>
            </div>`
          : ''
      }
      <div class="hub-story-actions">
        ${
          leadArticle
            ? `<button type="button" class="btn-primary" data-action="open-summary-article" data-article-id="${esc(leadArticle.id)}" data-blog-id="${esc(leadFeed?.id || '')}">Read the story ${icon('arrowRight', { size: 15 })}</button>`
            : leadFeed
            ? `<button type="button" class="btn-primary" data-action="open-creator-profile" data-blog-id="${esc(leadFeed.id)}">Open blog</button>`
            : ''
        }
        ${
          leadFeed && leadArticle
            ? `<button type="button" class="btn-secondary" data-action="open-creator-profile" data-blog-id="${esc(leadFeed.id)}">View blog</button>`
            : ''
        }
        ${
          packExists
            ? `<button type="button" class="btn-secondary" data-action="open-pack" data-pack-id="${esc(story.packId)}">Explore pack</button>`
            : ''
        }
      </div>
    </article>`;
  }

  let pickHtml = '';
  if (pick) {
    const pickAccent = safeAccentHex(state.theme === 'dark' ? pick.accentDark : pick.accentLight);
    const pickLetter = esc((pick.title || '?').trim()[0] || '?');
    const pickFollowing = state.followedFeedIds.includes(pick.id);
    const pickTopics = (pick.topics || []).map(topicLabelById).filter(Boolean);
    pickHtml = `<article class="hub-pick-card">
      <span class="hub-kicker">Pick of the day</span>
      <p class="hub-pick-reason">${esc(pick.reasonLabel || 'Independent web pick')}</p>
      <div class="hub-pick-identity">
        <span class="blog-dot" style="background: ${pickAccent};" aria-hidden="true">${pickLetter}</span>
        <div class="creator-related-text">
          <h2 class="hub-pick-title" dir="auto">${esc(pick.title || 'Untitled Blog')}</h2>
          <span class="discovery-item-domain">${esc(pick.domain || '')}</span>
        </div>
      </div>
      ${pick.bio ? `<p class="discovery-item-bio">${esc(pick.bio)}</p>` : ''}
      ${
        pickTopics.length
          ? `<div class="creator-topics">${pickTopics
              .map((label) => `<span class="creator-topic">${esc(label)}</span>`)
              .join('')}</div>`
          : ''
      }
      <div class="hub-pick-actions">
        <button
          type="button"
          class="follow-pill-btn ${pickFollowing ? 'is-following' : ''}"
          data-action="follow-blog"
          data-blog-id="${esc(pick.id)}"
          aria-pressed="${pickFollowing ? 'true' : 'false'}"
        >
          ${icon(pickFollowing ? 'following' : 'follow', { size: 14 })}
          <span>${pickFollowing ? 'Following' : 'Follow'}</span>
        </button>
        <button type="button" class="btn-secondary" data-action="open-creator-profile" data-blog-id="${esc(pick.id)}">Open blog</button>
      </div>
    </article>`;
  }

  const deckEntryHtml = `<article class="hub-deck-entry">
    <span class="hub-kicker">Daily discovery</span>
    <h2 class="hub-card-title">The Discovery Deck</h2>
    <p class="hub-deck-copy">A short daily queue of suggested blogs based on your topics and follows. Follow the ones you like and dismiss the rest — dismissals stay private.</p>
    <button type="button" class="btn-primary" data-action="open-discovery-deck">
      Open Discovery Deck ${icon('arrowRight', { size: 15 })}
    </button>
  </article>`;

  out += `<div class="hub-editorial-grid">${storyHtml}${pickHtml}${deckEntryHtml}</div>`;

  out += `<section class="hub-packs-section" aria-label="Curated packs">
    <div class="hub-section-head">
      <div><span class="hub-kicker">Curated packs</span><h2>Explore a theme</h2></div>
      <span class="browse-count">${packs.length} ${packs.length === 1 ? 'pack' : 'packs'}</span>
    </div>
    ${
      packs.length
        ? `<div class="hub-packs-grid">${packs
            .map((pack) => {
              const packTopics = (pack.topics || []).map(topicLabelById).filter(Boolean);
              const count = Number(pack.feedCount) || 0;
              return `<article class="hub-pack-card">
                <h3 class="hub-pack-title" dir="auto">${esc(pack.title || 'Pack')}</h3>
                <p class="hub-pack-desc">${esc(pack.description || '')}</p>
                <div class="hub-pack-meta">
                  <span class="browse-count">${count} ${count === 1 ? 'blog' : 'blogs'}</span>
                  ${
                    packTopics.length
                      ? `<div class="browse-tags">${packTopics
                          .map((label) => `<span class="creator-topic">${esc(label)}</span>`)
                          .join('')}</div>`
                      : ''
                  }
                </div>
                <button type="button" class="btn-secondary hub-pack-btn" data-action="open-pack" data-pack-id="${esc(pack.id)}">
                  Explore ${icon('arrowRight', { size: 14 })}
                </button>
              </article>`;
            })
            .join('')}</div>`
        : `<p class="saved-empty">No curated packs are available yet. Browse the starter library below to find blogs.</p>`
    }
  </section>`;
  return out;
}

function renderHubPageHtml() {
  const topicButtons = [
    `<button
      type="button"
      class="topic-chip"
      data-action="set-browse-topic"
      data-topic-id="all"
      aria-pressed="${browseTopic === 'all' ? 'true' : 'false'}"
    >${icon('grid', { size: 15 })}<span>All topics</span></button>`
  ]
    .concat(
      (topics || []).map(
        (topic) => `<button
          type="button"
          class="topic-chip"
          data-action="set-browse-topic"
          data-topic-id="${esc(topic.id)}"
          aria-pressed="${browseTopic === topic.id ? 'true' : 'false'}"
        >${icon(topic.id, { size: 15 })}<span>${esc(topic.label)}</span></button>`
      )
    )
    .join('');
  return `<div class="sheet-backdrop is-discovery-page" data-action="close-backdrop">
    <section class="sheet-panel discovery-page-panel" role="dialog" aria-modal="true" aria-labelledby="discovery-page-title">
      <header class="discovery-topbar">
        <button type="button" class="chrome-pill discovery-back-btn" data-action="close-browse" aria-label="Back to stream">
          ${icon('back', { size: 15 })}
          <span>Stream</span>
        </button>
        <span class="discovery-topbar-brand">
          <span class="brand-orb" aria-hidden="true"></span>
          <span class="brand-name">Riffle</span>
          <span class="discovery-topbar-label">Discover</span>
        </span>
        <div class="discovery-topbar-actions">
          <button type="button" class="btn-secondary discovery-import-btn" data-action="import-opml">
            ${icon('arrowDown', { size: 15 })}
            <span>Import OPML</span>
          </button>
          <button type="button" class="btn-primary discovery-add-btn" data-action="open-add-blog">
            ${icon('plus', { size: 15 })}
            <span>Add a blog</span>
          </button>
        </div>
      </header>
      <div class="discovery-body">
        <div class="discovery-shell">
          <section class="discovery-hero">
            <span class="hub-kicker">Discover</span>
            <h1 id="discovery-page-title" class="discovery-title">Find your next favorite blog.</h1>
            <p class="discovery-sub">Independent writing, curated packs, and a calm daily deck of suggestions.</p>
          </section>
          <section class="discovery-tools" aria-label="Search and topics">
            <label class="search-input-wrap">
              ${icon('search', { size: 17 })}
              <input
                id="browse-search"
                class="search-input"
                type="search"
                placeholder="Search blogs, topics, or readers…"
                value="${esc(browseQuery)}"
                autocomplete="off"
                aria-label="Search blogs and readers"
                aria-controls="hub-library hub-readers"
              />
            </label>
            <span class="hub-kicker hub-topics-kicker">Topics to wander</span>
            <div class="topic-grid browse-topics hub-topic-chips" role="group" aria-label="Topics to wander">
              ${topicButtons}
            </div>
          </section>
          <div id="hub-editorial">${renderDiscoveryEditorialHtml()}</div>
          <section class="hub-library-section" aria-label="Starter library">
            <div class="hub-section-head">
              <div><span class="hub-kicker">Starter library</span><h2>Blogs to start with</h2></div>
              <span id="hub-count" class="browse-count">${esc(browseCountLabel())}</span>
            </div>
            <div id="hub-library">${renderHubLibraryHtml()}</div>
          </section>
          <div id="hub-readers-section">${renderHubReadersSectionHtml()}</div>
        </div>
      </div>
      ${renderMobileBottomTabsHtml('browse')}
    </section>
  </div>`;
}

function patchHubEditorial() {
  if (!browseOpen) return;
  const editorial = document.getElementById('hub-editorial');
  if (editorial) editorial.innerHTML = renderDiscoveryEditorialHtml();
}

function patchHubDynamic() {
  if (!browseOpen) return;
  const library = document.getElementById('hub-library');
  if (library) library.innerHTML = renderHubLibraryHtml();
  const readersSection = document.getElementById('hub-readers-section');
  if (readersSection) readersSection.innerHTML = renderHubReadersSectionHtml();
  const count = document.getElementById('hub-count');
  if (count) count.textContent = browseCountLabel();
  sheetMount.querySelectorAll('[data-action="set-browse-topic"]').forEach((btn) => {
    btn.setAttribute(
      'aria-pressed',
      btn.getAttribute('data-topic-id') === browseTopic ? 'true' : 'false'
    );
  });
}

function patchBrowseResults() {
  patchHubDynamic();
}

async function loadBrowseFeeds({ refresh = false } = {}) {
  if (browseFeedsLoading) return;
  if (browseLoaded && !refresh) return;
  const token = ++browseToken;
  browseFeedsLoading = true;
  browseFeedsError = '';
  if (browseOpen) patchHubDynamic();
  try {
    const data = await searchFeeds('', 500);
    if (token !== browseToken) return;
    const feeds = Array.isArray(data) ? data : data?.feeds || [];
    feeds.forEach((feed) => {
      if (feed && feed.id) registerBlog(feed);
    });
    browseFeeds = feeds.filter((feed) => feed && feed.id);
    browseLoaded = true;
  } catch {
    if (token !== browseToken) return;
    if (browseFeeds.length === 0) {
      browseFeedsError = 'Could not load the blog directory. Try again when online.';
    }
  } finally {
    if (token === browseToken) {
      browseFeedsLoading = false;
      if (browseOpen) patchHubDynamic();
    }
  }
}

async function loadDiscoveryData() {
  const token = ++discoveryToken;
  discoveryLoading = true;
  discoveryError = '';
  if (browseOpen) patchHubEditorial();
  try {
    const data = await getDiscovery();
    if (token !== discoveryToken) return;
    discoveryData = data && typeof data === 'object' ? data : null;
    if (discoveryData?.story) {
      const story = discoveryData.story;
      if (story.leadFeed) registerBlog(story.leadFeed);
      (Array.isArray(story.feeds) ? story.feeds : []).forEach((feed) => {
        if (feed && feed.id) registerBlog(feed);
      });
      if (story.leadArticle?.id) {
        registerArticle({
          ...story.leadArticle,
          feedId: story.leadArticle.feedId || story.leadFeed?.id || '',
          blog: story.leadFeed || undefined
        });
      }
    }
    if (discoveryData?.pickOfDay?.id) registerBlog(discoveryData.pickOfDay);
  } catch (err) {
    if (token !== discoveryToken) return;
    discoveryError = errorMessageForAction(
      err,
      'Could not load Discover right now. Try again in a moment.'
    );
  } finally {
    if (token === discoveryToken) {
      discoveryLoading = false;
      if (browseOpen) patchHubEditorial();
    }
  }
}

async function loadHubReaders({ refresh = false } = {}) {
  if (hubReadersLoading) return;
  if (hubReadersLoaded && !refresh) return;
  const token = ++hubReadersToken;
  hubReadersLoading = true;
  hubReadersError = '';
  if (browseOpen) patchHubDynamic();
  try {
    const data = await listReaders();
    if (token !== hubReadersToken) return;
    hubReaders = Array.isArray(data?.readers) ? data.readers : [];
    hubReadersLoaded = true;
  } catch {
    if (token !== hubReadersToken) return;
    if (hubReaders.length === 0) {
      hubReadersError = 'Could not load public reader profiles right now.';
    }
  } finally {
    if (token === hubReadersToken) {
      hubReadersLoading = false;
      if (browseOpen) patchHubDynamic();
    }
  }
}

function openBrowseHub({ replaceHistory = false } = {}) {
  if (!isAuthenticatedStreamActive()) return;
  captureFocusForModal();
  closeExistingSurfacesForDiscovery();
  clearDiscoveryPageState();
  pushOrReplaceUiLayer('browse', '/browse', { replace: replaceHistory });
  browseOpen = true;
  renderSheet();
  syncBackgroundInert();
  focusInsideModal(sheetMount);
  loadDiscoveryData();
  if (browseLoaded) loadBrowseFeeds({ refresh: true });
  else loadBrowseFeeds();
  if (hubReadersLoaded) loadHubReaders({ refresh: true });
  else loadHubReaders();
}

function openBrowseSheet() {
  openBrowseHub();
}

async function loadPackData(id) {
  const token = ++packToken;
  packLoading = true;
  packError = '';
  packErrorStatus = 0;
  if (packId === id) renderSheet();
  try {
    const data = await getPack(id);
    if (token !== packToken || packId !== id) return;
    const pack = data?.pack || null;
    if (!pack) {
      packError = 'This pack could not be found.';
      packErrorStatus = 404;
      packData = null;
      return;
    }
    const feeds = Array.isArray(pack.feeds) ? pack.feeds : [];
    feeds.forEach(registerBlog);
    const rawArticles = Array.isArray(pack.articles) ? pack.articles : [];
    const articleByFeed = new Map();
    if (feeds.length > 0 && rawArticles.length === feeds.length) {
      feeds.forEach((feed, index) => {
        const article = rawArticles[index];
        if (article && article.id) {
          const withFeed = { ...article, feedId: feed.id, blog: feed };
          registerArticle(withFeed);
          articleByFeed.set(feed.id, withFeed);
        }
      });
    } else if (feeds.length > 0) {
      const results = await Promise.allSettled(
        feeds.map((feed) => getFeedArticles(feed.id, null, 1))
      );
      if (token !== packToken || packId !== id) return;
      results.forEach((res, index) => {
        const feed = feeds[index];
        if (res.status !== 'fulfilled') return;
        const article = res.value?.items?.[0];
        if (article && article.id) {
          const withFeed = { ...article, feedId: feed.id, blog: feed };
          registerArticle(withFeed);
          articleByFeed.set(feed.id, withFeed);
        }
      });
    }
    packData = { pack: { ...pack, feeds }, articleByFeed };
  } catch (err) {
    if (token !== packToken || packId !== id) return;
    packErrorStatus = Number(err?.status || 0);
    packError =
      packErrorStatus === 404
        ? 'This pack could not be found.'
        : errorMessageForAction(err, 'Could not load this pack. Try again when online.');
    packData = null;
  } finally {
    if (token === packToken && packId === id) {
      packLoading = false;
      renderSheet();
      if (document.activeElement === document.body) focusInsideModal(sheetMount);
    }
  }
}

function openPackPage(id, { replaceHistory = false, from = 'browse' } = {}) {
  if (!id || !isAuthenticatedStreamActive()) return;
  captureFocusForModal();
  closeExistingSurfacesForDiscovery();
  clearDiscoveryPageState();
  pushOrReplaceUiLayer('pack', `/browse/packs/${encodeURIComponent(id)}`, {
    replace: replaceHistory,
    from
  });
  packId = id;
  packData = null;
  packLoading = true;
  packError = '';
  packErrorStatus = 0;
  packFollowBusy = false;
  renderSheet();
  syncBackgroundInert();
  focusInsideModal(sheetMount);
  loadPackData(id);
}

function renderPackFeedItemHtml(feed, article) {
  const accent = safeAccentHex(state.theme === 'dark' ? feed.accentDark : feed.accentLight);
  const letter = esc((feed.title || '?').trim()[0] || '?');
  const isFollowing = state.followedFeedIds.includes(feed.id);
  const topicLabels = (feed.topics || []).map(topicLabelById).filter(Boolean);
  return `<article class="browse-item pack-feed-item">
    <div class="browse-item-top">
      <button
        type="button"
        class="browse-identity"
        data-action="open-creator-profile"
        data-blog-id="${esc(feed.id)}"
      >
        <span class="blog-dot" style="background: ${accent};" aria-hidden="true">${letter}</span>
        <span class="browse-identity-text">
          <span class="discovery-item-title" dir="auto">${esc(feed.title || 'Untitled Blog')}</span>
          <span class="discovery-item-domain">${esc(feed.domain || '')}</span>
          <span class="sr-only">Open blog profile</span>
        </span>
      </button>
      <button
        type="button"
        class="follow-pill-btn ${isFollowing ? 'is-following' : ''}"
        data-action="follow-blog"
        data-blog-id="${esc(feed.id)}"
        aria-pressed="${isFollowing ? 'true' : 'false'}"
      >
        ${icon(isFollowing ? 'following' : 'follow', { size: 14 })}
        <span>${isFollowing ? 'Following' : 'Follow'}</span>
      </button>
    </div>
    ${feed.bio ? `<p class="discovery-item-bio">${esc(feed.bio)}</p>` : ''}
    ${
      article
        ? `<button
            type="button"
            class="pack-feed-latest"
            data-action="open-summary-article"
            data-article-id="${esc(article.id)}"
            data-blog-id="${esc(feed.id)}"
          >
            <span class="creator-section-title">Latest article</span>
            <span class="pack-feed-latest-title" dir="auto">${esc(article.title || 'Untitled')}</span>
            <span class="creator-archive-meta">${esc(formatAge(article.publishedAt))} · ${Number(article.estimatedReadMinutes) || 1} min read</span>
          </button>`
        : `<span class="pack-feed-no-article">No indexed posts from this blog yet.</span>`
    }
    <div class="browse-item-footer">
      <div class="browse-tags">${topicLabels
        .map((label) => `<span class="creator-topic">${esc(label)}</span>`)
        .join('')}</div>
    </div>
  </article>`;
}

function renderPackPageHtml() {
  const topbar = `<header class="discovery-topbar pack-topbar">
    <button type="button" class="chrome-pill discovery-back-btn" data-action="back-to-browse" aria-label="Back to Discover">
      ${icon('back', { size: 15 })}
      <span>Discover</span>
    </button>
    <span class="discovery-topbar-brand">
      <span class="brand-orb" aria-hidden="true"></span>
      <span class="discovery-topbar-label">Curated pack</span>
    </span>
  </header>`;
  let body = '';
  if (packLoading && !packData) {
    body = `<section class="hub-card hub-loading-card" role="status">
      <span class="hub-kicker">Curated pack</span>
      <h1 id="pack-page-title" class="discovery-title">Loading pack…</h1>
    </section>`;
  } else if (packError && !packData) {
    body = `<section class="hub-card hub-error-card" role="alert">
      <span class="hub-kicker">Curated pack</span>
      <h1 id="pack-page-title" class="discovery-title">${packErrorStatus === 404 ? 'Pack not found' : 'Could not load this pack'}</h1>
      <p class="saved-empty">${esc(packError)}</p>
      <div class="hub-error-actions">
        ${packErrorStatus === 404 ? '' : `<button type="button" class="btn-primary" data-action="retry-pack" data-pack-id="${esc(packId || '')}">Try again</button>`}
        <button type="button" class="btn-secondary" data-action="back-to-browse">Back to Discover</button>
      </div>
    </section>`;
  } else if (packData?.pack) {
    const pack = packData.pack;
    const feeds = Array.isArray(pack.feeds) ? pack.feeds : [];
    const topicLabels = (pack.topics || []).map(topicLabelById).filter(Boolean);
    const allFollowing =
      feeds.length > 0 && feeds.every((feed) => state.followedFeedIds.includes(feed.id));
    const opmlUrl = `/api/packs/${encodeURIComponent(pack.id)}/opml`;
    body = `
      <nav class="pack-breadcrumb" aria-label="Breadcrumb">
        <button type="button" class="btn-link" data-action="back-to-browse">Discover</button>
        <span aria-hidden="true">/</span>
        <span>Curated pack</span>
      </nav>
      <div class="pack-header">
        <span class="hub-kicker">Curated pack</span>
        <h1 id="pack-page-title" class="discovery-title" dir="auto">${esc(pack.title || 'Pack')}</h1>
        <p class="pack-description">${esc(pack.description || '')}</p>
        ${
          topicLabels.length
            ? `<div class="creator-topics">${topicLabels
                .map((label) => `<span class="creator-topic">${esc(label)}</span>`)
                .join('')}</div>`
            : ''
        }
        <div class="pack-actions">
          <button
            type="button"
            class="btn-primary pack-follow-btn ${allFollowing ? 'is-following' : ''}"
            data-action="follow-pack"
            data-pack-id="${esc(pack.id)}"
            aria-pressed="${allFollowing ? 'true' : 'false'}"
            aria-label="${esc(
              allFollowing
                ? `Following all blogs in ${pack.title || 'this pack'} — unfollow pack`
                : `Follow all blogs in ${pack.title || 'this pack'}`
            )}"
            ${packFollowBusy ? 'disabled' : ''}
          >
            ${icon(allFollowing ? 'following' : 'follow', { size: 15 })}
            <span>${packFollowBusy ? 'Following…' : allFollowing ? 'Following · Unfollow' : 'Follow pack'}</span>
          </button>
          <a class="btn-secondary pack-opml-link" href="${esc(opmlUrl)}" download>
            ${icon('arrowDown', { size: 15 })}
            <span>Import pack as OPML</span>
          </a>
        </div>
        <p id="pack-follow-status" class="pack-follow-status">${
          feeds.length
            ? `${feeds.length} ${feeds.length === 1 ? 'blog' : 'blogs'} in this pack${allFollowing ? ' · Following all' : ''}`
            : 'No visible blogs in this pack yet.'
        }</p>
      </div>
      <section class="pack-feeds-section" aria-label="Blogs in this pack">
        <div class="hub-section-head">
          <div><span class="hub-kicker">Blogs</span><h2>In this pack</h2></div>
          <span class="browse-count">${feeds.length} ${feeds.length === 1 ? 'blog' : 'blogs'}</span>
        </div>
        ${
          feeds.length
            ? `<div class="pack-feeds-list">${feeds
                .map((feed) =>
                  renderPackFeedItemHtml(feed, packData.articleByFeed?.get(feed.id) || null)
                )
                .join('')}</div>`
            : `<p class="saved-empty">No visible blogs in this pack yet.</p>`
        }
      </section>
    `;
  }
  return `<div class="sheet-backdrop is-discovery-page" data-action="close-backdrop">
    <section class="sheet-panel discovery-page-panel discovery-subpage-panel" role="dialog" aria-modal="true" aria-labelledby="pack-page-title">
      ${topbar}
      <div class="discovery-body">
        <div class="discovery-shell pack-shell">${body}</div>
      </div>
      ${renderMobileBottomTabsHtml('browse')}
    </section>
  </div>`;
}

function packVisibleFeedIds(pack) {
  const feeds = Array.isArray(pack?.feeds) ? pack.feeds : [];
  if (feeds.length > 0) {
    return feeds.map((feed) => feed?.id).filter(Boolean);
  }
  return Array.isArray(pack?.feedIds) ? pack.feedIds.filter(Boolean) : [];
}

function patchPackFollowUi() {
  if (!packId) return;
  const pack = packData?.pack;
  if (!pack) return;
  const feedIds = packVisibleFeedIds(pack);
  const allFollowing =
    feedIds.length > 0 && feedIds.every((feedId) => state.followedFeedIds.includes(feedId));
  sheetMount.querySelectorAll('[data-action="follow-pack"]').forEach((btn) => {
    btn.setAttribute('aria-pressed', allFollowing ? 'true' : 'false');
    btn.classList.toggle('is-following', allFollowing);
    btn.setAttribute(
      'aria-label',
      allFollowing
        ? `Following all blogs in ${pack.title || 'this pack'} — unfollow pack`
        : `Follow all blogs in ${pack.title || 'this pack'}`
    );
    if (btn instanceof HTMLButtonElement) btn.disabled = packFollowBusy;
    const label = btn.querySelector('span');
    if (label) {
      label.textContent = packFollowBusy
        ? 'Following…'
        : allFollowing
        ? 'Following · Unfollow'
        : 'Follow pack';
    }
    const svg = btn.querySelector('svg');
    if (svg) svg.outerHTML = icon(allFollowing ? 'following' : 'follow', { size: 15 });
  });
  const status = document.getElementById('pack-follow-status');
  if (status) {
    status.textContent = feedIds.length
      ? `${feedIds.length} ${feedIds.length === 1 ? 'blog' : 'blogs'} in this pack${allFollowing ? ' · Following all' : ''}`
      : 'No visible blogs in this pack yet.';
  }
}

async function restorePackTaste(prevFollowed, prevMuted, targetPackId) {
  persistTastePatch(
    { followedFeedIds: prevFollowed, mutedFeedIds: prevMuted },
    { localOnly: true }
  );
  try {
    await putTaste({ followedFeedIds: prevFollowed, mutedFeedIds: prevMuted });
  } catch {}
  invalidateStreamCaches();
  if (packId === targetPackId) {
    renderSheet();
    patchPackFollowUi();
  }
}

async function handleFollowPack(targetPackId) {
  const id = targetPackId || packId;
  if (!id || packFollowBusy) return;
  const pack = packData?.pack && packData.pack.id === id ? packData.pack : null;
  const packFeedIds = packVisibleFeedIds(pack);
  const allFollowing =
    packFeedIds.length > 0 &&
    packFeedIds.every((feedId) => state.followedFeedIds.includes(feedId));
  const prevFollowed = [...state.followedFeedIds];
  const prevMuted = [...state.mutedFeedIds];
  if (packFeedIds.length === 0) {
    showToast('No visible blogs in this pack yet');
    return;
  }
  if (allFollowing) {
    const packSet = new Set(packFeedIds);
    const nextFollowed = prevFollowed.filter((feedId) => !packSet.has(feedId));
    packFollowBusy = true;
    patchPackFollowUi();
    persistTastePatch({ followedFeedIds: nextFollowed }, { localOnly: true });
    try {
      await putTaste({ followedFeedIds: nextFollowed });
    } catch {}
    invalidateStreamCaches();
    if (packId !== id) {
      packFollowBusy = false;
      return;
    }
    packFollowBusy = false;
    renderSheet();
    showToast(`Unfollowed ${pack?.title || 'pack'}`, {
      undoLabel: 'Undo',
      onUndo: () => {
        restorePackTaste(prevFollowed, prevMuted, id).catch(() => {});
      }
    });
    return;
  }
  packFollowBusy = true;
  patchPackFollowUi();
  try {
    const res = await followPack(id);
    if (packId !== id) {
      packFollowBusy = false;
      return;
    }
    applyServerTaste(res?.taste);
    invalidateStreamCaches();
    packFollowBusy = false;
    renderSheet();
    showToast(`Following ${pack?.title || 'pack'}`, {
      undoLabel: 'Undo',
      onUndo: () => {
        restorePackTaste(prevFollowed, prevMuted, id).catch(() => {});
      }
    });
  } catch (err) {
    if (packId !== id) {
      packFollowBusy = false;
      return;
    }
    packFollowBusy = false;
    patchPackFollowUi();
    showToast(errorMessageForAction(err, 'Could not follow this pack. Try again.'));
  }
}

function discoveryDeckCurrentItem() {
  if (!Array.isArray(discoveryDeckItems) || discoveryDeckItems.length === 0) return null;
  const idx = Math.max(0, Math.min(discoveryDeckIndex, discoveryDeckItems.length - 1));
  return discoveryDeckItems[idx] || null;
}

async function loadDiscoveryDeck() {
  if (!isAuthenticatedStreamActive()) return;
  const token = ++discoveryDeckToken;
  discoveryDeckLoading = true;
  discoveryDeckError = '';
  discoveryDeckItems = [];
  discoveryDeckIndex = 0;
  discoveryDeckBusy = false;
  if (discoveryDeckOpen) renderSheet();
  try {
    const data = await getDiscoveryDeck({ ...discoveryDeckControls });
    if (token !== discoveryDeckToken || !discoveryDeckOpen) return;
    discoveryDeckDate = typeof data?.date === 'string' ? data.date : '';
    const items = Array.isArray(data?.items) ? data.items : [];
    items.forEach((item) => {
      if (!item || !item.id) return;
      registerBlog(item);
      if (item.latestArticle && item.latestArticle.id) {
        registerArticle({ ...item.latestArticle, feedId: item.id, blog: item });
      }
    });
    discoveryDeckItems = items.filter((item) => item && item.id);
    discoveryDeckIndex = 0;
  } catch (err) {
    if (token !== discoveryDeckToken) return;
    discoveryDeckError = errorMessageForAction(
      err,
      'Could not load the discovery deck. Try again when online.'
    );
  } finally {
    if (token === discoveryDeckToken) {
      discoveryDeckLoading = false;
      if (discoveryDeckOpen) {
        renderSheet();
        if (document.activeElement === document.body) focusInsideModal(sheetMount);
      }
    }
  }
}

function openDiscoveryDeckPage({ replaceHistory = false, from = 'browse' } = {}) {
  if (!isAuthenticatedStreamActive()) return;
  captureFocusForModal();
  closeExistingSurfacesForDiscovery();
  clearDiscoveryPageState();
  pushOrReplaceUiLayer('deck', '/browse/deck', { replace: replaceHistory, from });
  discoveryDeckOpen = true;
  renderSheet();
  syncBackgroundInert();
  focusInsideModal(sheetMount);
  loadDiscoveryDeck();
}

function deckOpenCurrentBlog() {
  const item = discoveryDeckCurrentItem();
  if (!item) return;
  openCreatorProfile(item.id);
}

async function deckFollowCurrent() {
  if (!discoveryDeckOpen || discoveryDeckBusy) return;
  const item = discoveryDeckCurrentItem();
  if (!item) return;
  const idx = discoveryDeckIndex;
  const before = [...discoveryDeckItems];
  const feedId = item.id;
  const wasFollowing = state.followedFeedIds.includes(feedId);
  discoveryDeckBusy = true;
  try {
    if (!wasFollowing) await toggleFollowBlog(feedId, { quiet: true });
    if (!discoveryDeckOpen) return;
    discoveryDeckItems = before.filter((entry) => entry.id !== feedId);
    discoveryDeckIndex = Math.min(idx, Math.max(0, discoveryDeckItems.length - 1));
    discoveryDeckBusy = false;
    renderSheet();
    if (wasFollowing) {
      showToast(`Already following ${item.title}`);
      return;
    }
    showToast(`Following ${item.title}`, {
      undoLabel: 'Undo',
      onUndo: async () => {
        try {
          await toggleFollowBlog(feedId, { quiet: true });
        } catch {}
        if (!discoveryDeckOpen) return;
        if (!discoveryDeckItems.some((entry) => entry.id === feedId)) {
          const restored = [...discoveryDeckItems];
          restored.splice(Math.min(idx, restored.length), 0, item);
          discoveryDeckItems = restored;
          discoveryDeckIndex = Math.min(idx, Math.max(0, restored.length - 1));
          renderSheet();
        }
      }
    });
  } catch {
    if (!discoveryDeckOpen) return;
    discoveryDeckBusy = false;
    renderSheet();
    showToast('Could not update follow. Try again.');
  }
}

async function deckDismissCurrent() {
  if (!discoveryDeckOpen || discoveryDeckBusy) return;
  const item = discoveryDeckCurrentItem();
  if (!item) return;
  const idx = discoveryDeckIndex;
  const before = [...discoveryDeckItems];
  const feedId = item.id;
  discoveryDeckBusy = true;
  discoveryDeckItems = before.filter((entry) => entry.id !== feedId);
  discoveryDeckIndex = Math.min(idx, Math.max(0, discoveryDeckItems.length - 1));
  renderSheet();
  try {
    await dismissDiscoveryFeed(feedId);
  } catch (err) {
    if (!discoveryDeckOpen) return;
    discoveryDeckBusy = false;
    const restored = [...discoveryDeckItems];
    if (!restored.some((entry) => entry.id === feedId)) {
      restored.splice(Math.min(idx, restored.length), 0, item);
    }
    discoveryDeckItems = restored;
    discoveryDeckIndex = Math.min(idx, Math.max(0, restored.length - 1));
    renderSheet();
    showToast(errorMessageForAction(err, 'Could not hide that suggestion. Try again.'));
    return;
  }
  if (!discoveryDeckOpen) return;
  discoveryDeckBusy = false;
  renderSheet();
  showToast(`Not for me: ${item.title}`, {
    undoLabel: 'Undo',
    onUndo: async () => {
      try {
        await undismissDiscoveryFeed(feedId);
      } catch {
        showToast('Could not restore that suggestion.');
        return;
      }
      if (!discoveryDeckOpen) return;
      if (!discoveryDeckItems.some((entry) => entry.id === feedId)) {
        const restored = [...discoveryDeckItems];
        restored.splice(Math.min(idx, restored.length), 0, item);
        discoveryDeckItems = restored;
        discoveryDeckIndex = Math.min(idx, Math.max(0, restored.length - 1));
        renderSheet();
      }
    }
  });
}

function deckJumpTo(index) {
  if (!discoveryDeckOpen || !Number.isInteger(index)) return;
  if (index < 0 || index >= discoveryDeckItems.length || index === discoveryDeckIndex) return;
  discoveryDeckIndex = index;
  discoveryDeckBusy = false;
  renderSheet();
  const item = discoveryDeckCurrentItem();
  if (item) announce(`Suggestion ${index + 1} of ${discoveryDeckItems.length}: ${item.title}`);
}

function toggleDiscoveryDeckControl(control) {
  if (!['includeNew', 'boostIndependent', 'topicsOnly'].includes(control)) return;
  discoveryDeckControls = {
    ...discoveryDeckControls,
    [control]: !discoveryDeckControls[control]
  };
  saveDiscoveryDeckControls();
  loadDiscoveryDeck();
}

function resetDiscoveryDeckControls() {
  discoveryDeckControls = { includeNew: true, boostIndependent: true, topicsOnly: false };
  saveDiscoveryDeckControls();
  loadDiscoveryDeck();
}

function renderDiscoveryDeckPageHtml() {
  const total = discoveryDeckItems.length;
  const current = discoveryDeckCurrentItem();
  const idx = total ? Math.max(0, Math.min(discoveryDeckIndex, total - 1)) : 0;
  const next = total > 1 ? discoveryDeckItems[Math.min(idx + 1, total - 1)] || null : null;
  const controls = [
    ['includeNew', 'Include new blogs', 'sparkles'],
    ['boostIndependent', 'Small web boost', 'home'],
    ['topicsOnly', 'Topics I follow only', 'grid']
  ];
  const progressText = discoveryDeckLoading
    ? 'Loading…'
    : total
    ? `${idx + 1} of ${total}`
    : 'Empty';

  let body = '';
  if (discoveryDeckLoading && total === 0) {
    body = `<section class="hub-card hub-loading-card" role="status">
      <span class="hub-kicker">Discovery deck</span>
      <h1 id="deck-page-title" class="discovery-title">Shuffling today’s suggestions…</h1>
      <p class="discovery-sub">Ranking blogs from your topics, follows, and saved blogroll links.</p>
    </section>`;
  } else if (discoveryDeckError && total === 0) {
    body = `<section class="hub-card hub-error-card" role="alert">
      <span class="hub-kicker">Discovery deck</span>
      <h1 id="deck-page-title" class="discovery-title">Could not load the deck</h1>
      <p class="saved-empty">${esc(discoveryDeckError)}</p>
      <div class="hub-error-actions">
        <button type="button" class="btn-primary" data-action="refresh-deck">Try again</button>
        <button type="button" class="btn-secondary" data-action="back-to-browse">Back to Discover</button>
      </div>
    </section>`;
  } else if (!current) {
    body = `<section class="hub-card deck-empty-card">
      <span class="hub-kicker">Discovery deck</span>
      <h1 id="deck-page-title" class="discovery-title">You’re through today’s deck.</h1>
      <p class="discovery-sub">Fresh suggestions are built each day, and private dismissals stay out of your queue. Change the controls or refresh to look again.</p>
      <div class="hub-error-actions">
        <button type="button" class="btn-primary" data-action="refresh-deck">Refresh suggestions</button>
        <button type="button" class="btn-secondary" data-action="reset-deck-controls">Reset filters</button>
        <button type="button" class="btn-secondary" data-action="back-to-browse">Back to Discover</button>
      </div>
    </section>`;
  } else {
    const accent = safeAccentHex(state.theme === 'dark' ? current.accentDark : current.accentLight);
    const letter = esc((current.title || '?').trim()[0] || '?');
    const topicLabels = (current.topics || []).map(topicLabelById).filter(Boolean);
    const latest = current.latestArticle || null;
    const latestCover = latest?.heroImage
      ? proxiedMediaUrl(latest.heroImage.proxiedUrl || latest.heroImage.url)
      : '';
    const isFollowing = state.followedFeedIds.includes(current.id);
    body = `
      <div class="deck-progress-row">
        <span class="hub-kicker">Today’s deck</span>
        <span class="deck-progress-text" role="status">${esc(progressText)}</span>
      </div>
      <article class="deck-card" aria-label="Suggested blog ${esc(current.title || '')}">
        <span class="deck-reason">${esc(current.reasonLabel || 'Independent web pick')}</span>
        <div class="deck-identity">
          <span class="blog-monogram deck-avatar" style="background: ${accent};" aria-hidden="true">${letter}</span>
          <div class="deck-identity-text">
            <h1 id="deck-page-title" class="deck-blog-title" dir="auto">${esc(current.title || 'Untitled Blog')}</h1>
            <span class="discovery-item-domain">${esc(current.domain || '')}</span>
          </div>
        </div>
        ${current.bio ? `<p class="deck-bio">${esc(current.bio)}</p>` : ''}
        ${
          topicLabels.length
            ? `<div class="creator-topics">${topicLabels
                .map((label) => `<span class="creator-topic">${esc(label)}</span>`)
                .join('')}</div>`
            : ''
        }
        ${
          latest
            ? `<div class="deck-article">
                ${
                  latestCover
                    ? `<div class="deck-article-cover"><img src="${esc(latestCover)}" alt="" loading="lazy" decoding="async" /></div>`
                    : ''
                }
                <span class="creator-section-title">Latest article</span>
                <button
                  type="button"
                  class="deck-article-title-btn"
                  data-action="open-summary-article"
                  data-article-id="${esc(latest.id)}"
                  data-blog-id="${esc(current.id)}"
                  dir="auto"
                >${esc(latest.title || 'Untitled')}</button>
                ${latest.hookExcerpt ? `<p class="deck-article-excerpt">${esc(trimHeroExcerpt(latest.hookExcerpt, 190))}</p>` : ''}
                <span class="creator-archive-meta">${esc(formatAge(latest.publishedAt))} · ${Number(latest.estimatedReadMinutes) || 1} min read</span>
              </div>`
            : `<p class="deck-no-article">No indexed article yet — open the blog to take a look.</p>`
        }
        <div class="deck-actions">
          <button
            type="button"
            class="btn-primary ${isFollowing ? 'is-following' : ''}"
            data-action="deck-follow"
            data-blog-id="${esc(current.id)}"
            aria-pressed="${isFollowing ? 'true' : 'false'}"
            ${discoveryDeckBusy ? 'disabled' : ''}
          >
            ${icon(isFollowing ? 'following' : 'follow', { size: 15 })}
            <span>${isFollowing ? 'Following' : 'Follow blog'}</span>
          </button>
          <button
            type="button"
            class="btn-secondary"
            data-action="deck-dismiss"
            data-blog-id="${esc(current.id)}"
            ${discoveryDeckBusy ? 'disabled' : ''}
          >
            ${icon('thumbDown', { size: 15 })}
            <span>Not for me</span>
          </button>
          <button
            type="button"
            class="btn-secondary"
            data-action="open-creator-profile"
            data-blog-id="${esc(current.id)}"
          >
            Open blog
          </button>
        </div>
        <p class="deck-key-hints"><kbd>F</kbd> Follow · <kbd>N</kbd> Not for me · <kbd>Enter</kbd> Open blog · <kbd>Esc</kbd> Close</p>
      </article>
      <section class="deck-queue-section" aria-label="Queue">
        <div class="hub-section-head">
          <div><span class="hub-kicker">Queue</span><h2>Up next</h2></div>
          <span class="browse-count">${total} ${total === 1 ? 'blog' : 'blogs'}</span>
        </div>
        ${
          next
            ? `<div class="deck-next-up">
                <span class="creator-section-title">Next up</span>
                <span class="deck-next-title" dir="auto">${esc(next.title || 'Untitled Blog')}</span>
                <span class="discovery-item-domain">${esc(next.domain || '')}</span>
              </div>`
            : `<p class="saved-empty">This is the last suggestion in today’s deck.</p>`
        }
        <ol class="deck-queue-list">
          ${discoveryDeckItems
            .map(
              (item, index) => `<li>
                <button
                  type="button"
                  class="deck-queue-item ${index === idx ? 'is-current' : ''}"
                  data-action="deck-jump"
                  data-index="${index}"
                  ${index === idx ? 'aria-current="true"' : ''}
                >
                  <span class="deck-queue-index">${index + 1}</span>
                  <span class="deck-queue-text">
                    <span class="deck-queue-title" dir="auto">${esc(item.title || 'Untitled Blog')}</span>
                    <span class="deck-queue-domain">${esc(item.domain || '')}</span>
                  </span>
                </button>
              </li>`
            )
            .join('')}
        </ol>
      </section>
    `;
  }

  return `<div class="sheet-backdrop is-discovery-page" data-action="close-backdrop">
    <section class="sheet-panel discovery-page-panel discovery-subpage-panel" role="dialog" aria-modal="true" aria-labelledby="deck-page-title">
      <header class="discovery-topbar deck-topbar">
        <button type="button" class="chrome-pill discovery-back-btn" data-action="back-to-browse" aria-label="Back to Discover">
          ${icon('back', { size: 15 })}
          <span>Discover</span>
        </button>
        <span class="discovery-topbar-brand">
          <span class="brand-orb" aria-hidden="true"></span>
          <span class="discovery-topbar-label">Discovery Deck</span>
        </span>
      </header>
      <div class="discovery-body">
        <div class="discovery-shell deck-shell">
          <section class="deck-controls" aria-label="Deck settings">
            ${controls
              .map(
                ([id, label, iconName]) => `<button
                  type="button"
                  class="deck-control-btn"
                  data-action="toggle-deck-control"
                  data-control="${id}"
                  aria-pressed="${discoveryDeckControls[id] ? 'true' : 'false'}"
                >${icon(iconName, { size: 14 })}<span>${label}</span></button>`
              )
              .join('')}
          </section>
          ${body}
        </div>
      </div>
      ${renderMobileBottomTabsHtml('browse')}
    </section>
  </div>`;
}

function captureTuneUiState() {
  const body = sheetMount.querySelector('.sheet-body');
  if (!body) return null;
  const openDetails = Array.from(
    sheetMount.querySelectorAll('details.auth-admin-details, details.tune-add-topics')
  )
    .filter((details) => details.open)
    .map((details) => details.querySelector('summary')?.textContent?.trim() || '');
  const adminSelect = sheetMount.querySelector('#tune-admin-backfill-feed');
  return {
    scrollTop: body.scrollTop,
    openDetails,
    adminFeedId: adminSelect instanceof HTMLSelectElement ? adminSelect.value : ''
  };
}

function restoreTuneUiState(state) {
  if (!state) return;
  const body = sheetMount.querySelector('.sheet-body');
  if (body) body.scrollTop = state.scrollTop;
  if (state.openDetails.length) {
    sheetMount
      .querySelectorAll('details.auth-admin-details, details.tune-add-topics')
      .forEach((details) => {
        const summary = details.querySelector('summary')?.textContent?.trim() || '';
        if (state.openDetails.includes(summary)) details.open = true;
      });
  }
  if (state.adminFeedId) {
    const adminSelect = document.getElementById('tune-admin-backfill-feed');
    if (adminSelect instanceof HTMLSelectElement) {
      const exists = Array.from(adminSelect.options).some(
        (option) => option.value === state.adminFeedId
      );
      if (exists) adminSelect.value = state.adminFeedId;
    }
  }
}

function renderPasswordChangeSectionHtml({ open = false } = {}) {
  return `<details class="auth-admin-details"${open ? ' open' : ''}>
    <summary>Change password</summary>
    <form class="auth-admin-form" data-account-form="change-password" novalidate>
      <label class="auth-field">
        <span>Current password</span>
        <input id="current-password" type="password" autocomplete="current-password" maxlength="128" />
      </label>
      <label class="auth-field">
        <span>New password</span>
        <input id="new-password" type="password" autocomplete="new-password" minlength="8" maxlength="128" />
      </label>
      <label class="auth-field">
        <span>Confirm new password</span>
        <input id="confirm-password" type="password" autocomplete="new-password" minlength="8" maxlength="128" />
      </label>
      <button type="submit" class="btn-secondary">Update password</button>
      <p id="password-change-status" class="list-row-sub" role="${passwordChangeMessageKind}">${esc(passwordChangeMessage)}</p>
    </form>
  </details>`;
}

function renderAccountSheetHtml() {
  const user = authState.user || {};
  const username = String(user.username || '');
  const displayName = user.displayName && user.displayName !== username ? user.displayName : '';
  return `
    <div class="sheet-backdrop" data-action="close-backdrop">
      <section class="sheet-panel account-panel" role="dialog" aria-modal="true" aria-labelledby="sheet-account-title">
        <header class="sheet-header">
          <div class="saved-page-heading">
            <h2 id="sheet-account-title" class="sheet-title">Account</h2>
            <span class="browse-count">${esc(username)}</span>
          </div>
          <button type="button" class="sheet-close-btn" data-action="close-account" aria-label="Close account menu">
            ${icon('close', { size: 18 })}
          </button>
        </header>
        <div class="sheet-body account-sheet-body">
          <section class="tune-box account-box">
            <strong dir="auto">${esc(displayName || username || 'Signed in')}</strong>
            <div class="list-row-sub">Signed in as ${esc(username)}${displayName ? ` · ${esc(displayName)}` : ''}</div>
            <div class="account-actions">
              <button type="button" class="btn-primary" data-action="open-profile">Profile</button>
              <button type="button" class="btn-secondary" data-action="logout">Log out</button>
              <button type="button" class="btn-secondary" data-action="logout-all">Log out everywhere</button>
              <a class="btn-secondary" href="/api/export" download="riffle-export.json">Download backup</a>
            </div>
          </section>
          ${renderPasswordChangeSectionHtml({ open: true })}
          <section class="tune-box">
            <div>
              <strong>Settings</strong>
              <div class="list-row-sub">Manage profile, reading preferences, feeds, appearance and privacy in Settings.</div>
            </div>
            <button type="button" class="btn-secondary" data-action="open-account-settings">
              Open account settings
            </button>
          </section>
        </div>
      </section>
    </div>
  `;
}

function openAccountSheet({ replaceHistory = false } = {}) {
  if (!isAuthenticatedStreamActive()) return;
  captureFocusForModal();
  if (searchOpen) {
    searchOpen = false;
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
    searchRequestToken += 1;
    searchLoading = false;
    searchBlogsLoadingMore = false;
  }
  if (moreSheetArticleId) moreSheetArticleId = null;
  if (savedShelfOpen) savedShelfOpen = false;
  if (creatorFeedId) clearCreatorProfileState();
  if (moreBlogId) clearMoreBlogState();
  if (browseOpen || packId || discoveryDeckOpen) clearDiscoveryPageState();
  if (profileOpen) closeProfileState();
  if (publicProfileUsername) closePublicProfileState();
  if (tuneDrawerOpen || settingsOpen) closeTuneDrawerState();
  pushOrReplaceUiLayer('account', null, { replace: replaceHistory });
  accountOpen = true;
  renderSheet();
  syncBackgroundInert();
  focusInsideModal(sheetMount);
}

const SETTINGS_SECTIONS = [
  ['account', 'Account'],
  ['reading', 'Reading & Stream'],
  ['feeds', 'Feeds & Blogs'],
  ['appearance', 'Appearance'],
  ['data', 'Data & Privacy'],
  ['about', 'About']
];

const PROFILE_TABS = [
  ['articles', 'Articles'],
  ['highlights', 'Highlights'],
  ['liked', 'Liked'],
  ['continue', 'Continue & History']
];

function displayNameForUser(user) {
  const username = String(user?.username || '');
  const displayName = String(user?.displayName || '').trim();
  return displayName || username || 'Reader';
}

function monogramForUser(user) {
  const name = displayNameForUser(user).trim();
  return (name[0] || '?').toUpperCase();
}

function topicLabelById(id) {
  const found = (topics || []).find((topic) => topic.id === id);
  if (found) return found.label;
  return String(id || '')
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(' ');
}

function formatJoinedDateLabel(iso) {
  const ts = Date.parse(iso || '');
  if (!Number.isFinite(ts)) return '';
  try {
    return new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 7);
  }
}

function renderSyncPillHtml({ className = '' } = {}) {
  const syncing = refreshInProgress || isStatusSyncing(syncStatus);
  const offline = Boolean(syncStatus?.offline || syncStatus?.status === 'offline' || isOffline);
  return `<div class="top-sync-pill${className ? ` ${className}` : ''}" role="status" aria-live="polite">
    <span class="status-dot ${syncing ? 'is-syncing' : offline ? 'is-offline' : ''}"></span>
    <span data-top-sync-text>${esc(formatTopSyncText())}</span>
  </div>`;
}

function renderSyncStatusCardHtml({ live = false } = {}) {
  const syncing = refreshInProgress || isStatusSyncing(syncStatus);
  const offline = Boolean(syncStatus?.offline || syncStatus?.status === 'offline' || isOffline);
  const cachedPosts = getLocalCachedPostCount();
  return `<section class="settings-card sync-card" data-sync-status-box aria-label="Sync and offline status">
    <div class="sync-status-row">
      <strong>Sync &amp; Offline</strong>
      <span class="status-dot ${syncing ? 'is-syncing' : offline ? 'is-offline' : ''}"></span>
    </div>
    <p class="sync-card-status" ${live ? 'role="status" aria-live="polite"' : ''}>
      <span data-sync-text>${esc(formatSyncSummary())}</span>
    </p>
    <p class="list-row-sub"><span data-sync-cached>${esc(healthCachedCountLabel(cachedPosts))}</span>${
      offline ? ' · Cached reading stays available.' : ' · Posts stay readable offline once cached.'
    }</p>
    <button type="button" class="btn-secondary settings-sync-refresh" data-action="refresh-feeds" ${
      syncing ? 'disabled' : ''
    }>${syncing ? 'Syncing…' : 'Refresh feeds now'}</button>
  </section>`;
}

function renderToggleRowHtml(id, label, description, checked) {
  return `<label class="settings-toggle-row" for="${esc(id)}">
    <input type="checkbox" id="${esc(id)}" ${checked ? 'checked' : ''} />
    <span class="settings-toggle-text">
      <strong>${esc(label)}</strong>
      <small>${esc(description)}</small>
    </span>
  </label>`;
}

function renderProfilePreviewHtml(data = {}) {
  const username = String(data.username || authState.user?.username || '');
  const displayName = String(data.displayName || username || 'Reader').trim() || 'Reader';
  const website = safeHttpUrl(data.website);
  const bio = String(data.bio || '').trim();
  return `<div class="profile-preview-card">
    <span class="profile-avatar profile-avatar-sm" aria-hidden="true">${esc((displayName[0] || '?').toUpperCase())}</span>
    <div class="profile-preview-text">
      <span class="profile-preview-kicker">Live preview</span>
      <strong class="profile-preview-name" dir="auto">${esc(displayName)}</strong>
      <span class="profile-preview-handle">@${esc(username)}</span>
      ${
        bio
          ? `<p class="profile-preview-bio" dir="auto">${esc(bio)}</p>`
          : `<p class="profile-preview-bio is-muted">No bio yet.</p>`
      }
      ${data.website && website ? `<span class="profile-preview-link">${esc(data.website)}</span>` : ''}
      <span class="profile-preview-visibility">${
        data.publicProfile
          ? `Public · /u/${esc(username)}`
          : 'Private · only you can see this profile'
      }</span>
      ${
        data.publicProfile
          ? `<span class="profile-preview-visibility">Shared shelf: ${
              data.showSaved ? 'On' : 'Off'
            } · Highlights: ${data.showHighlights ? 'On' : 'Off'} · Following: ${
              data.showFollowing !== false ? 'On' : 'Off'
            }</span>`
          : ''
      }
    </div>
  </div>`;
}

function renderProfileFormHtml({ surface = 'settings' } = {}) {
  const user = authState.user || {};
  return `<form class="profile-form" data-account-form="profile" data-profile-surface="${esc(surface)}" novalidate>
    <div class="profile-edit-grid">
      <div class="profile-form-fields">
        <div class="profile-form-grid">
          <label class="auth-field">
            <span>Display name</span>
            <input
              id="profile-display-name"
              type="text"
              maxlength="80"
              autocomplete="name"
              value="${esc(user.displayName || '')}"
            />
          </label>
          <label class="auth-field">
            <span>Website</span>
            <input
              id="profile-website"
              type="url"
              inputmode="url"
              maxlength="300"
              autocomplete="url"
              placeholder="https://example.org"
              value="${esc(user.website || '')}"
            />
          </label>
        </div>
        <label class="auth-field">
          <span>Bio</span>
          <textarea id="profile-bio" rows="3" maxlength="500" placeholder="A sentence or two about what you read and write.">${esc(user.bio || '')}</textarea>
        </label>
        <div class="settings-toggle-list">
          ${renderToggleRowHtml(
            'profile-public',
            'Public profile',
            'Opt in to a shareable page at /u/username. Private by default.',
            Boolean(user.publicProfile)
          )}
          ${renderToggleRowHtml(
            'profile-show-saved',
            'Show saved shelf',
            'When public, let other readers see the articles you save.',
            user.showSaved !== false
          )}
          ${renderToggleRowHtml(
            'profile-show-highlights',
            'Show highlights & notes',
            'When public, include your highlighted passages and notes.',
            user.showHighlights !== false
          )}
          ${renderToggleRowHtml(
            'profile-show-following',
            'Show followed blogs',
            'When public, let other readers see the blogs you follow.',
            user.showFollowing !== false
          )}
        </div>
      </div>
      <div class="profile-form-preview" id="profile-edit-preview" aria-live="polite">
        ${renderProfilePreviewHtml(user)}
      </div>
    </div>
    <p id="profile-form-status" class="list-row-sub" role="status"></p>
    <div class="profile-form-actions">
      <button type="submit" id="profile-save-btn" class="btn-primary">Save profile</button>
      ${
        surface === 'profile'
          ? `<button type="button" class="btn-secondary" data-action="cancel-profile-edit">Cancel</button>`
          : `<button type="button" class="btn-secondary" data-action="open-profile">Open profile</button>
             ${
               user.publicProfile
                 ? `<button type="button" class="btn-secondary" data-action="view-public-profile">View public profile</button>`
                 : ''
             }`
      }
    </div>
  </form>`;
}

function profileFormPreviewValues() {
  const form = sheetMount.querySelector('form[data-account-form="profile"]');
  if (!form) return null;
  const user = authState.user || {};
  const val = (id) => {
    const el = form.querySelector(`#${id}`);
    return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : '';
  };
  const checked = (id) => {
    const el = form.querySelector(`#${id}`);
    return el instanceof HTMLInputElement ? el.checked : false;
  };
  return {
    username: user.username || '',
    displayName: val('profile-display-name').trim() || user.username || 'Reader',
    bio: val('profile-bio').trim(),
    website: val('profile-website').trim(),
    publicProfile: checked('profile-public'),
    showSaved: checked('profile-show-saved'),
    showHighlights: checked('profile-show-highlights'),
    showFollowing: checked('profile-show-following')
  };
}

function updateProfileEditPreview() {
  const preview = document.getElementById('profile-edit-preview');
  if (!preview) return;
  const values = profileFormPreviewValues();
  if (values) preview.innerHTML = renderProfilePreviewHtml(values);
}

async function handleProfileSave(form, submit) {
  if (!(form instanceof HTMLFormElement) || (submit instanceof HTMLButtonElement && submit.disabled)) return;
  const field = (id) => form.querySelector(`#${id}`);
  const displayNameInput = field('profile-display-name');
  const bioInput = field('profile-bio');
  const websiteInput = field('profile-website');
  const publicInput = field('profile-public');
  const savedInput = field('profile-show-saved');
  const highlightsInput = field('profile-show-highlights');
  const followingInput = field('profile-show-following');
  const statusEl = field('profile-form-status');
  const surface = form.getAttribute('data-profile-surface') === 'profile' ? 'profile' : 'settings';
  const setStatus = (message, kind = 'status') => {
    if (!statusEl) return;
    statusEl.textContent = message;
    statusEl.setAttribute('role', kind === 'alert' ? 'alert' : 'status');
  };
  const displayName = displayNameInput instanceof HTMLInputElement ? displayNameInput.value.trim() : '';
  const bio = bioInput instanceof HTMLTextAreaElement ? bioInput.value.trim() : '';
  const website = websiteInput instanceof HTMLInputElement ? websiteInput.value.trim() : '';
  if (displayName.length > 80) {
    setStatus('Display name must be 80 characters or fewer.', 'alert');
    if (displayNameInput instanceof HTMLInputElement) displayNameInput.focus();
    return;
  }
  if (bio.length > 500) {
    setStatus('Bio must be 500 characters or fewer.', 'alert');
    if (bioInput instanceof HTMLTextAreaElement) bioInput.focus();
    return;
  }
  if (website.length > 300) {
    setStatus('Website must be 300 characters or fewer.', 'alert');
    if (websiteInput instanceof HTMLInputElement) websiteInput.focus();
    return;
  }
  if (website) {
    let valid = false;
    try {
      const parsed = new URL(website);
      valid = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      valid = false;
    }
    if (!valid) {
      setStatus('Website must start with http:// or https://.', 'alert');
      if (websiteInput instanceof HTMLInputElement) websiteInput.focus();
      return;
    }
  }
  const payload = {
    displayName,
    bio,
    website,
    publicProfile: publicInput instanceof HTMLInputElement ? publicInput.checked : false,
    showSaved: savedInput instanceof HTMLInputElement ? savedInput.checked : true,
    showHighlights: highlightsInput instanceof HTMLInputElement ? highlightsInput.checked : true,
    showFollowing: followingInput instanceof HTMLInputElement ? followingInput.checked : true
  };
  if (submit instanceof HTMLButtonElement) submit.disabled = true;
  setStatus('Saving profile…');
  try {
    const res = await updateProfile(payload);
    if (res?.user) applyAuthenticatedUser(res.user);
    profileEditing = false;
    skipDirtyFieldRestoreOnce = true;
    renderSheet();
    renderStream();
    showToast('Profile updated');
    requestAnimationFrame(() => {
      const nextFocus =
        surface === 'profile'
          ? sheetMount.querySelector('[data-action="open-profile-edit"]')
          : document.getElementById('profile-save-btn');
      if (nextFocus instanceof HTMLElement) nextFocus.focus({ preventScroll: true });
    });
  } catch (err) {
    if (submit instanceof HTMLButtonElement) submit.disabled = false;
    setStatus(err?.payload?.error || errorMessageForAction(err, 'Could not update profile. Try again.'), 'alert');
  }
}

function openSettingsPage(section = 'reading', { replaceHistory = false } = {}) {
  if (!isAuthenticatedStreamActive()) return;
  const nextSection = SETTINGS_SECTIONS.some(([id]) => id === section) ? section : 'reading';
  if (settingsOpen) {
    settingsSection = nextSection;
    renderSheet();
    return;
  }
  captureFocusForModal();
  if (readerState) closeReaderState();
  if (savedShelfOpen) savedShelfOpen = false;
  if (accountOpen) accountOpen = false;
  if (browseOpen || packId || discoveryDeckOpen) clearDiscoveryPageState();
  if (moreBlogId) clearMoreBlogState();
  if (searchOpen) searchOpen = false;
  if (creatorFeedId) clearCreatorProfileState();
  if (profileOpen) closeProfileState();
  if (publicProfileUsername) closePublicProfileState();
  if (tuneDrawerOpen) closeTuneDrawerState();
  resetTuneSupportState();
  sheetMount.innerHTML = '';
  pushOrReplaceUiLayer('settings', '/settings', { replace: replaceHistory });
  settingsOpen = true;
  settingsSection = nextSection;
  renderSheet();
  const settingsBody = sheetMount.querySelector('.settings-body');
  if (settingsBody) settingsBody.scrollTop = 0;
  syncBackgroundInert();
  focusInsideModal(sheetMount);
  loadTuneSupportData();
}

function renderSettingsTopbarHtml() {
  return `<header class="settings-topbar">
    <div class="settings-topbar-left">
      <span class="top-brand">
        <span class="brand-orb" aria-hidden="true"></span>
        <span class="brand-name">Riffle</span>
      </span>
      <button type="button" class="chrome-pill settings-back-btn" data-action="close-settings" aria-label="Back to stream">
        ${icon('back', { size: 15 })}
        <span>Back to stream</span>
      </button>
    </div>
    <h1 id="settings-page-title" class="settings-title">Settings</h1>
    <div class="settings-topbar-right">
      ${renderSyncPillHtml({ className: 'settings-sync-pill' })}
      <button
        type="button"
        class="account-monogram settings-account-btn"
        data-action="set-settings-section"
        data-section="account"
        aria-label="Account settings"
      >${esc(accountMonogramLetter())}</button>
    </div>
  </header>`;
}

function renderSettingsNavHtml() {
  return `<nav class="settings-nav" aria-label="Settings sections">
    ${SETTINGS_SECTIONS.map(
      ([id, label]) => `<button
        type="button"
        class="settings-nav-btn"
        data-action="set-settings-section"
        data-section="${id}"
        ${settingsSection === id ? 'aria-current="page"' : ''}
      >${esc(label)}</button>`
    ).join('')}
  </nav>`;
}

function renderSettingsSectionHeadHtml(kicker, titleId, title, copy) {
  return `<header class="settings-section-head">
    <span class="settings-kicker">${esc(kicker)}</span>
    <h2 id="${esc(titleId)}" class="settings-section-title">${esc(title)}</h2>
    <p class="settings-section-copy">${esc(copy)}</p>
  </header>`;
}

function renderQuickKeysCardHtml() {
  const rows = [
    ['B / F', 'Like'],
    ['S', 'Save'],
    ['T', 'Tune / Settings'],
    ['J / K', 'Next / previous post'],
    ['H / L', 'Previous / next page'],
    ['D', 'Toggle theme'],
    ['Esc', 'Close overlay']
  ];
  return `<section class="settings-card settings-quick-keys" aria-label="Keyboard shortcuts">
    <strong>Quick keys</strong>
    <dl class="settings-key-list">
      ${rows
        .map(
          ([keys, label]) => `<div class="settings-key-row">
            <dt><kbd>${esc(keys)}</kbd></dt>
            <dd>${esc(label)}</dd>
          </div>`
        )
        .join('')}
    </dl>
  </section>`;
}

function renderAccountPreviewCardHtml() {
  const user = authState.user || {};
  const username = String(user.username || '');
  const name = displayNameForUser(user);
  const joined = formatJoinedDateLabel(user.createdAt);
  return `<section class="settings-card settings-account-preview" aria-label="Account preview">
    <strong>Account</strong>
    <div class="account-preview-row">
      <span class="account-monogram account-monogram-lg" aria-hidden="true">${esc(monogramForUser(user))}</span>
      <div class="account-preview-text">
        <span class="account-preview-name" dir="auto">${esc(name)}</span>
        <span class="list-row-sub">@${esc(username)}${joined ? ` · Joined ${esc(joined)}` : ''}</span>
      </div>
    </div>
    <p class="list-row-sub">${
      user.publicProfile
        ? `Public profile at /u/${esc(username)}`
        : 'Private profile · only you can see this page.'
    }</p>
    <div class="settings-inline-actions">
      <button type="button" class="btn-secondary" data-action="open-profile">Open profile</button>
      ${
        user.publicProfile
          ? `<button type="button" class="btn-secondary" data-action="view-public-profile">View public profile</button>`
          : ''
      }
    </div>
  </section>`;
}

function renderSessionSecurityCardHtml() {
  return `<section class="settings-card settings-session-card" aria-label="Session and security">
    <strong>Session &amp; security</strong>
    <p class="list-row-sub">You are signed in on this device. Log out everywhere if you used a shared device.</p>
    ${renderPasswordChangeSectionHtml({ open: false })}
    <div class="account-actions">
      <button type="button" class="btn-secondary" data-action="logout">Log out</button>
      <button type="button" class="btn-secondary" data-action="logout-all">Log out everywhere</button>
    </div>
  </section>`;
}

function renderSettingsAsideHtml(section) {
  if (section === 'account') {
    // The profile form already carries the live profile preview; avoid a duplicate card.
    return renderSessionSecurityCardHtml();
  }
  if (section === 'reading' || section === 'feeds' || section === 'about') {
    return `${renderSyncStatusCardHtml()}${renderQuickKeysCardHtml()}`;
  }
  return `${renderAccountPreviewCardHtml()}${renderQuickKeysCardHtml()}`;
}

function renderAddFeedFormHtml() {
  return `<div class="tune-add-feed">
    <label class="auth-field">
      <span>Add feed by URL</span>
      <input
        id="add-feed-url"
        type="url"
        inputmode="url"
        placeholder="https://example.org/feed.xml"
        autocomplete="off"
      />
    </label>
    <label class="auth-field">
      <span>Title (optional)</span>
      <input id="add-feed-title" type="text" maxlength="120" autocomplete="off" />
    </label>
    <details class="tune-add-topics">
      <summary>Topics (optional)</summary>
      <div class="topic-grid tune-topic-checks">
        ${topics
          .map(
            (t) => `<label class="tune-topic-check">
              <input type="checkbox" id="add-feed-topic-${esc(t.id)}" name="add-feed-topic" value="${esc(t.id)}" />
              <span>${esc(t.label)}</span>
            </label>`
          )
          .join('')}
      </div>
    </details>
    <div class="tune-add-feed-actions">
      <button type="button" class="btn-primary" data-action="add-feed">Add feed</button>
      <button type="button" class="btn-secondary" data-action="discover-feed">Find feed</button>
    </div>
    <p id="add-feed-error" class="tune-feed-error" role="alert" hidden></p>
    <p id="add-feed-status" class="list-row-sub" role="status"></p>
    <div id="discover-candidates">${renderDiscoverCandidatesHtml()}</div>
  </div>`;
}

function explorationFillPct(value) {
  const numeric = Number(value);
  const pct = Number.isFinite(numeric) ? numeric : 25;
  return Math.max(0, Math.min(100, Math.round(((pct - 10) / 40) * 1000) / 10));
}

function renderSettingsReadingSectionHtml() {
  const explorationPct = Math.round((state.dials.explorationRatio ?? 0.25) * 100);
  const selectedCount = state.selectedTopics.length;
  const showCardMeta = state.readerPrefs.showCardMeta !== false;
  const reduceMotion = Boolean(state.readerPrefs.reduceMotion);
  return `<section class="settings-section" aria-labelledby="settings-reading-title">
    ${renderSettingsSectionHeadHtml(
      'Reading & Stream',
      'settings-reading-title',
      'Shape your stream',
      'Tune how familiar or surprising the stream feels, how reading text looks, and which topics stay active.'
    )}
    <div class="settings-card">
      <div class="sync-status-row">
        <strong>Familiar ↔ Surprise me</strong>
        <output id="exploration-value" for="exploration-slider">${explorationPct}% exploration</output>
      </div>
      <input
        id="exploration-slider"
        class="range-input"
        type="range"
        min="10"
        max="50"
        step="5"
        value="${explorationPct}"
        style="--range-progress: ${explorationFillPct(explorationPct)}%"
        aria-label="Exploration ratio"
        aria-valuetext="${explorationPct}% exploration"
      />
      <p class="list-row-sub">Familiar keeps close to your topics and follows; Surprise me explores more broadly.</p>
    </div>
    <div class="settings-card">
      <strong>Article length</strong>
      <div class="segmented-row" role="group" aria-label="Reading length preference">
        ${[
          ['quick', 'Quick Bites'],
          ['balanced', 'Balanced'],
          ['deep', 'Deep Dives']
        ]
          .map(
            ([val, label]) => `<button
              type="button"
              class="seg-btn"
              data-action="set-length-pref"
              data-value="${val}"
              aria-pressed="${state.dials.lengthPreference === val ? 'true' : 'false'}"
            >${label}</button>`
          )
          .join('')}
      </div>
    </div>
    <div class="settings-card">
      <strong>Reading text</strong>
      <span class="settings-field-label">Reader font</span>
      <div class="segmented-row" role="group" aria-label="Reader font">
        ${['serif', 'sans', 'mono']
          .map(
            (font) => `<button
              type="button"
              class="seg-btn"
              data-action="set-reader-font"
              data-value="${font}"
              aria-pressed="${state.readerPrefs.fontFamily === font ? 'true' : 'false'}"
            >${font[0].toUpperCase() + font.slice(1)}</button>`
          )
          .join('')}
      </div>
      <span class="settings-field-label">Reader text size</span>
      <div class="segmented-row" role="group" aria-label="Reader text size">
        ${[
          ['sm', 'Small'],
          ['md', 'Medium'],
          ['lg', 'Large']
        ]
          .map(
            ([val, label]) => `<button
              type="button"
              class="seg-btn"
              data-action="set-reader-size"
              data-value="${val}"
              aria-pressed="${state.readerPrefs.fontSize === val ? 'true' : 'false'}"
            >${label}</button>`
          )
          .join('')}
      </div>
      <div class="settings-reader-preview" aria-hidden="true">The quiet web reads best at your own pace.</div>
    </div>
    <div class="settings-card">
      <strong>Cards &amp; motion</strong>
      <button
        type="button"
        class="settings-switch"
        data-action="toggle-show-card-meta"
        role="switch"
        aria-checked="${showCardMeta ? 'true' : 'false'}"
      >
        <span class="settings-switch-dot" aria-hidden="true"></span>
        <span>Show card details</span>
      </button>
      <p class="list-row-sub">Author, read time and date chips on hero cards.</p>
      <button
        type="button"
        class="settings-switch"
        data-action="toggle-reduce-motion"
        role="switch"
        aria-checked="${reduceMotion ? 'true' : 'false'}"
      >
        <span class="settings-switch-dot" aria-hidden="true"></span>
        <span>Reduce motion</span>
      </button>
      <p class="list-row-sub">Uses calm transitions and instant scrolling. Your device setting is always respected.</p>
    </div>
    <div id="tune-topics-box" class="settings-card">
      <div class="sync-status-row">
        <strong>Active topics</strong>
        <span class="browse-count">${selectedCount} active</span>
      </div>
      <div class="topic-grid" role="group" aria-label="Active topics">
        ${topics
          .map((t) => {
            const active = state.selectedTopics.includes(t.id);
            return `<button
              type="button"
              class="topic-chip"
              data-action="toggle-topic"
              data-topic-id="${esc(t.id)}"
              aria-pressed="${active ? 'true' : 'false'}"
            >
              ${icon(t.id, { size: 15 })}
              <span>${esc(t.label)}</span>
            </button>`;
          })
          .join('')}
      </div>
      <p class="list-row-sub">Keep at least one topic active.</p>
    </div>
  </section>`;
}

function renderSettingsFeedsSectionHtml() {
  const followed = state.followedFeedIds
    .map((id) => blogById.get(id) || { id, title: id })
    .filter(Boolean);
  const muted = state.mutedFeedIds
    .map((id) => blogById.get(id) || { id, title: id })
    .filter(Boolean);
  return `<section class="settings-section" aria-labelledby="settings-feeds-title">
    ${renderSettingsSectionHeadHtml(
      'Feeds & Blogs',
      'settings-feeds-title',
      'Feeds & blogs',
      'Add or import feeds, check feed health, and manage the blogs you follow or mute.'
    )}
    <div class="settings-card">
      <strong>Add a feed</strong>
      <p class="list-row-sub">Add an RSS, Atom or JSON feed by URL, or find the feed for a site.</p>
      ${renderAddFeedFormHtml()}
    </div>
    <div class="settings-card">
      <div class="tune-imported-head">
        <span>Imported feeds</span>
        <span>${tuneFeeds.length > 0 ? `${tuneFeeds.length} ${tuneFeeds.length === 1 ? 'feed' : 'feeds'}` : ''}</span>
      </div>
      <div class="tune-imported-list">${renderTuneFeedsHtml()}</div>
      <div class="tune-ops-actions">
        <button type="button" class="btn-secondary" data-action="import-opml">Import OPML</button>
        <a class="btn-secondary" href="${esc(exportOpmlUrl())}" download="riffle-feeds.opml">Export OPML</a>
      </div>
      <p class="list-row-sub">${
        state.followedFeedIds.length === 0 && tuneFeeds.length === 0
          ? 'Follow or import feeds to include them in OPML export.'
          : 'OPML export includes followed and imported feeds.'
      }</p>
    </div>
    <div class="settings-card">
      <strong>Followed &amp; muted blogs</strong>
      ${
        followed.length > 0 || muted.length > 0
          ? `<div class="settings-chip-wrap">
              ${followed
                .map(
                  (b) => `<button type="button" class="chrome-pill" data-action="follow-blog" data-blog-id="${esc(b.id)}">
                    ${icon('following', { size: 14 })}
                    <span>${esc(b.title)} (Unfollow)</span>
                  </button>`
                )
                .join('')}
              ${muted
                .map(
                  (b) => `<button type="button" class="chrome-pill" data-action="mute-blog" data-blog-id="${esc(b.id)}">
                    ${icon('mute', { size: 14 })}
                    <span>${esc(b.title)} (Unmute)</span>
                  </button>`
                )
                .join('')}
            </div>`
          : `<p class="list-row-sub">No followed or muted blogs yet. Follow blogs from Browse or the stream.</p>`
      }
      <div class="settings-inline-actions">
        <button type="button" class="btn-secondary" data-action="open-browse">Browse blogs</button>
      </div>
    </div>
    ${renderTuneHealthHtml()}
  </section>`;
}

function renderSettingsAppearanceSectionHtml() {
  const options = [
    ['light', 'Archival Paper', 'Warm paper stock, deep ink, amber accent.'],
    ['dark', 'Espresso', 'Warm espresso surfaces with soft amber light.']
  ];
  const swatches = {
    light: ['#F4EEE3', '#211C16', '#A9502A'],
    dark: ['#17130F', '#F1EAE0', '#E8956C']
  };
  return `<section class="settings-section" aria-labelledby="settings-appearance-title">
    ${renderSettingsSectionHeadHtml(
      'Appearance',
      'settings-appearance-title',
      'Appearance',
      'Choose the reading atmosphere. It applies across the stream, reader and profile pages.'
    )}
    <div class="settings-card">
      <strong>Theme</strong>
      <div class="theme-option-grid" role="group" aria-label="Theme">
        ${options
          .map(
            ([val, label, copy]) => `<button
              type="button"
              class="theme-option"
              data-action="set-theme"
              data-value="${val}"
              aria-pressed="${state.theme === val ? 'true' : 'false'}"
            >
              <span class="theme-swatch" aria-hidden="true">
                ${swatches[val].map((color) => `<span style="background: ${color};"></span>`).join('')}
              </span>
              <strong>${esc(label)}</strong>
              <small>${esc(copy)}</small>
            </button>`
          )
          .join('')}
      </div>
    </div>
    <div class="settings-card settings-theme-preview">
      <span class="settings-kicker">Preview</span>
      <h3 class="settings-preview-headline">A calm place for the independent web.</h3>
      <p class="settings-preview-body">Riffle keeps one post at a time in focus, with warm paper and generous reading space.</p>
    </div>
  </section>`;
}

function renderSettingsDataSectionHtml() {
  const user = authState.user || {};
  return `<section class="settings-section" aria-labelledby="settings-data-title">
    ${renderSettingsSectionHeadHtml(
      'Data & Privacy',
      'settings-data-title',
      'Data & privacy',
      'Take your feeds and reading data with you, and control what a public profile shows.'
    )}
    <div class="settings-card">
      <strong>Backup &amp; portable data</strong>
      <p class="list-row-sub">Export your feeds as OPML or download a complete JSON backup of saved items, highlights, history and preferences.</p>
      <div class="settings-inline-actions">
        <button type="button" class="btn-secondary" data-action="import-opml">Import OPML</button>
        <a class="btn-secondary" href="${esc(exportOpmlUrl())}" download="riffle-feeds.opml">Export OPML</a>
        <a class="btn-primary" href="/api/export" download="riffle-export.json">Download backup</a>
      </div>
    </div>
    <div class="settings-card">
      <strong>Privacy &amp; sharing</strong>
      <p class="list-row-sub">${
        user.publicProfile
          ? `Your profile is public at /u/${esc(user.username || '')}. Only the shelves you enable are shared.`
          : 'Your profile is private. Nothing is shared until you opt in.'
      }</p>
      <ul class="settings-privacy-list">
        <li>Profile: <strong>${user.publicProfile ? 'Public' : 'Private'}</strong></li>
        <li>Shared shelf: <strong>${user.showSaved !== false ? 'On' : 'Off'}</strong></li>
        <li>Highlights &amp; notes: <strong>${user.showHighlights !== false ? 'On' : 'Off'}</strong></li>
        <li>Following list: <strong>${user.showFollowing !== false ? 'On' : 'Off'}</strong></li>
      </ul>
      <div class="settings-inline-actions">
        <button type="button" class="btn-secondary" data-action="set-settings-section" data-section="account">Edit privacy settings</button>
      </div>
    </div>
    ${
      user.isAdmin
        ? `<div class="settings-card">
            <strong>Household accounts</strong>
            <p class="list-row-sub">Admin controls for accounts on this Riffle instance.</p>
            <details class="auth-admin-details">
              <summary>Create another account</summary>
              <form class="auth-admin-form" data-account-form="create-user" novalidate>
                <label class="auth-field">
                  <span>Username</span>
                  <input id="new-user-username" type="text" autocomplete="off" minlength="2" maxlength="32" />
                </label>
                <label class="auth-field">
                  <span>Display name (optional)</span>
                  <input id="new-user-display" type="text" autocomplete="off" maxlength="80" />
                </label>
                <label class="auth-field">
                  <span>Password</span>
                  <input id="new-user-password" type="password" autocomplete="new-password" minlength="8" maxlength="128" />
                </label>
                <button type="submit" id="create-user-submit-btn" class="btn-secondary">Create account</button>
                <p id="auth-admin-status" class="list-row-sub" role="${accountAdminMessageKind}">${esc(accountAdminMessage)}</p>
              </form>
            </details>
            <details class="auth-admin-details">
              <summary>Manage accounts</summary>
              <div class="auth-admin-form">${renderTuneUsersHtml()}</div>
            </details>
          </div>`
        : ''
    }
  </section>`;
}

function renderSettingsAboutSectionHtml() {
  const user = authState.user || {};
  return `<section class="settings-section" aria-labelledby="settings-about-title">
    ${renderSettingsSectionHeadHtml(
      'About',
      'settings-about-title',
      'About Riffle',
      'A self-hosted, calm swipe reader for the independent web.'
    )}
    <div class="settings-card settings-about-card">
      <div class="settings-about-brand">
        <span class="brand-orb" aria-hidden="true"></span>
        <div>
          <strong>Riffle</strong>
          <div class="list-row-sub">Amber Tide interface · self-hosted</div>
        </div>
      </div>
      <dl class="settings-about-meta">
        <div><dt>Signed in</dt><dd>@${esc(user.username || '')}</dd></div>
        <div><dt>Role</dt><dd>${user.isAdmin ? 'Admin' : 'Reader'}</dd></div>
        <div><dt>Sync</dt><dd>${esc(formatTopSyncText())}</dd></div>
        <div><dt>Data</dt><dd>Stored on this server</dd></div>
      </dl>
    </div>
    <div class="settings-card">
      <strong>Calm by default</strong>
      <ul class="settings-guardrail-list">
        <li>No unread counters, folders or inbox guilt.</li>
        <li>No reading streaks or follower counts.</li>
        <li>No article-format badges cluttering cards.</li>
        <li>Reading positions stay on this device unless you download a backup.</li>
      </ul>
    </div>
  </section>`;
}

function renderSettingsSectionHtml(section) {
  if (section === 'account') {
    return `<section class="settings-section" aria-labelledby="settings-account-title">
      ${renderSettingsSectionHeadHtml(
        'Account',
        'settings-account-title',
        'Profile & account',
        'Edit how your reader profile appears and choose what is shared when your profile is public.'
      )}
      <div class="settings-card">
        ${renderProfileFormHtml({ surface: 'settings' })}
      </div>
    </section>`;
  }
  if (section === 'reading') return renderSettingsReadingSectionHtml();
  if (section === 'feeds') return renderSettingsFeedsSectionHtml();
  if (section === 'appearance') return renderSettingsAppearanceSectionHtml();
  if (section === 'data') return renderSettingsDataSectionHtml();
  return renderSettingsAboutSectionHtml();
}

function renderSettingsPageHtml() {
  return `<div class="sheet-backdrop is-settings-page" data-action="close-backdrop">
    <section class="sheet-panel settings-page-panel" role="dialog" aria-modal="true" aria-labelledby="settings-page-title">
      ${renderSettingsTopbarHtml()}
      <div class="sheet-body settings-body">
        <div class="settings-layout">
          ${renderSettingsNavHtml()}
          <main class="settings-main" id="settings-main">
            ${renderSettingsSectionHtml(settingsSection)}
          </main>
          <aside class="settings-aside" aria-label="Settings context">
            ${renderSettingsAsideHtml(settingsSection)}
          </aside>
        </div>
      </div>
    </section>
  </div>`;
}

function renderTuneCompactSheetHtml() {
  const explorationPct = Math.round((state.dials.explorationRatio ?? 0.25) * 100);
  return `<div class="sheet-backdrop" data-action="close-backdrop">
    <section class="sheet-panel tune-compact-panel" role="dialog" aria-modal="true" aria-labelledby="sheet-tune-title">
      <header class="sheet-header">
        <div class="saved-page-heading">
          <h2 id="sheet-tune-title" class="sheet-title">Tune your stream</h2>
          <span class="browse-count">${activeTopicsLabel()}</span>
        </div>
        <button type="button" class="sheet-close-btn" data-action="close-tune" aria-label="Close">
          ${icon('close', { size: 18 })}
        </button>
      </header>
      <div class="sheet-body tune-compact-body">
        <div class="tune-box">
          <div class="sync-status-row">
            <strong>Stream mood</strong>
            <output id="exploration-value" for="exploration-slider">${explorationPct}% exploration</output>
          </div>
          <input
            id="exploration-slider"
            class="range-input"
            type="range"
            min="10"
            max="50"
            step="5"
            value="${explorationPct}"
            style="--range-progress: ${explorationFillPct(explorationPct)}%"
            aria-label="Exploration ratio"
            aria-valuetext="${explorationPct}% exploration"
          />
          <p class="list-row-sub">Familiar ↔ Surprise me</p>
        </div>
        <div class="tune-box">
          <strong>Reader font</strong>
          <div class="segmented-row" role="group" aria-label="Reader font">
            ${['serif', 'sans', 'mono']
              .map(
                (font) => `<button
                  type="button"
                  class="seg-btn"
                  data-action="set-reader-font"
                  data-value="${font}"
                  aria-pressed="${state.readerPrefs.fontFamily === font ? 'true' : 'false'}"
                >${font[0].toUpperCase() + font.slice(1)}</button>`
              )
              .join('')}
          </div>
        </div>
        <div id="tune-topics-box" class="tune-box">
          <h3 class="sheet-section-label">Active topics</h3>
          <div class="topic-grid" role="group" aria-label="Active topics">
            ${topics
              .map((t) => {
                const active = state.selectedTopics.includes(t.id);
                return `<button
                  type="button"
                  class="topic-chip"
                  data-action="toggle-topic"
                  data-topic-id="${esc(t.id)}"
                  aria-pressed="${active ? 'true' : 'false'}"
                >
                  ${icon(t.id, { size: 15 })}
                  <span>${esc(t.label)}</span>
                </button>`;
              })
              .join('')}
          </div>
        </div>
        ${renderSyncStatusCardHtml({ live: true })}
        <div class="tune-compact-actions">
          <button type="button" class="btn-primary" data-action="open-settings" data-section="reading">
            Open full settings
          </button>
          <button type="button" class="btn-secondary" data-action="close-tune">Done</button>
        </div>
      </div>
    </section>
  </div>`;
}

async function hydrateReaderBlogs() {
  if (browseLoaded && browseFeeds.length > 0) return;
  try {
    const data = await searchFeeds('', 500);
    const feeds = Array.isArray(data) ? data : data?.feeds || [];
    feeds.forEach((feed) => {
      if (feed && feed.id) registerBlog(feed);
    });
    if (profileOpen && !isProfileFormEditing()) renderSheet();
  } catch {}
}

function openProfilePage({ replaceHistory = false } = {}) {
  if (!isAuthenticatedStreamActive()) return;
  captureFocusForModal();
  if (readerState) closeReaderState();
  if (savedShelfOpen) savedShelfOpen = false;
  if (accountOpen) accountOpen = false;
  if (browseOpen || packId || discoveryDeckOpen) clearDiscoveryPageState();
  if (moreBlogId) clearMoreBlogState();
  if (searchOpen) searchOpen = false;
  if (creatorFeedId) clearCreatorProfileState();
  if (tuneDrawerOpen || settingsOpen) closeTuneDrawerState();
  if (publicProfileUsername) closePublicProfileState();
  pushOrReplaceUiLayer('profile', '/profile', { replace: replaceHistory });
  profileOpen = true;
  profileEditing = false;
  profileTab = 'articles';
  profileShareBusy = false;
  profileShareUrl = '';
  savedQuery = '';
  savedFilter = 'all';
  renderSheet();
  syncBackgroundInert();
  focusInsideModal(sheetMount);
  refreshSavedShelf();
  refreshHighlightsShelf();
  refreshLikedShelf();
  refreshContinueShelf();
  refreshHistoryShelf();
  hydrateReaderBlogs();
}

function profileTabCounts() {
  return {
    articles: savedItemsList.length,
    highlights: savedHighlights.length,
    liked: likedItemsList.length,
    continue: continueEntriesRaw().length + historyItemsList.length
  };
}

function renderProfileTabResultsHtml() {
  const tabLabel =
    (PROFILE_TABS.find(([id]) => id === profileTab)?.[1] || 'Saved') +
    (profileTab === 'articles' ? ' articles' : '');
  const heading = `<h2 class="sr-only">${esc(tabLabel)}</h2>`;
  if (profileTab === 'highlights') return heading + renderHighlightsPageItemsHtml();
  if (profileTab === 'liked') return heading + renderLikedPageItemsHtml();
  if (profileTab === 'continue') {
    const continueCount = continueEntriesRaw().length;
    return `${heading}<div class="profile-subsection">
      <div class="profile-subsection-head">
        <h3>Continue reading</h3>
        <span>${esc(savedViewCountLabel('continue', continueCount))}</span>
      </div>
      ${renderContinuePageItemsHtml()}
    </div>
    <div class="profile-subsection">
      <div class="profile-subsection-head">
        <h3>History</h3>
        <span>${esc(savedViewCountLabel('history', historyItemsList.length))}</span>
        ${
          historyItemsList.length > 0
            ? `<button type="button" class="btn-link" data-action="clear-history">Clear history</button>`
            : ''
        }
      </div>
      ${renderHistoryPageItemsHtml()}
    </div>`;
  }
  return heading + renderSavedPageItemsHtml();
}

function patchProfileResults() {
  const slot = document.getElementById('profile-tab-results');
  if (!slot) return;
  slot.innerHTML = renderProfileTabResultsHtml();
}

function weeklyRhythmData() {
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const days = [];
  for (let i = 6; i >= 0; i -= 1) {
    const startDate = new Date(now);
    startDate.setDate(now.getDate() - i);
    const start = startDate.getTime();
    let label = '';
    let full = '';
    try {
      label = new Intl.DateTimeFormat(undefined, { weekday: 'narrow' }).format(startDate);
      full = new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(startDate);
    } catch {
      label = ['S', 'M', 'T', 'W', 'T', 'F', 'S'][startDate.getDay()];
      full = label;
    }
    days.push({ start, end: start + 24 * 60 * 60 * 1000, label, full, count: 0 });
  }
  historyItemsList.forEach((item) => {
    const ts = Date.parse(item?.openedAt || item?.viewedAt || '');
    if (!Number.isFinite(ts)) return;
    const day = days.find((entry) => ts >= entry.start && ts < entry.end);
    if (day) day.count += 1;
  });
  const max = Math.max(1, ...days.map((day) => day.count));
  return days.map((day) => ({
    ...day,
    heightPct: day.count > 0 ? Math.max(12, Math.round((day.count / max) * 100)) : 4
  }));
}

function renderProfileRailHtml() {
  const user = authState.user || {};
  const continueEntries = continueEntriesRaw().slice(0, 2);
  const rhythm = weeklyRhythmData();
  const rhythmTotal = rhythm.reduce((sum, day) => sum + day.count, 0);
  const followed = state.followedFeedIds
    .map((id) => blogById.get(id) || { id, title: id })
    .filter(Boolean);
  return `${
    profileTab === 'continue'
      ? ''
      : `<section class="profile-card profile-rail-card" aria-label="Continue reading">
      <div class="profile-rail-head">
        <h2>Continue reading</h2>
        <span>${continueEntries.length ? `${continueEntries.length} in progress` : ''}</span>
      </div>
      ${
        continueEntries.length
          ? continueEntries
              .map((entry) => {
                const article = articleById.get(entry.articleId);
                const pct = Math.round(entry.ratio * 100);
                return `<div class="profile-continue-item">
                  <div class="profile-continue-body">
                    <span class="profile-continue-blog">${esc(
                      article ? resolveBlogForArticle(article)?.title : entry.feedTitle || 'Reading position'
                    )}</span>
                    <strong class="profile-continue-title" dir="auto">${esc(
                      article?.title || entry.title || 'Saved reading position'
                    )}</strong>
                    <div class="continue-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="Reading progress">
                      <span class="continue-progress-fill" style="width: ${pct}%"></span>
                    </div>
                  </div>
                  <button type="button" class="btn-secondary" data-action="open-continue-article" data-article-id="${esc(entry.articleId)}">
                    Continue
                  </button>
                </div>`;
              })
              .join('')
          : `<p class="list-row-sub">Nothing in progress right now. Open a post in the reader and your place is saved here.</p>`
      }
      <p class="profile-device-note">Reading positions stay on this device.</p>
    </section>`
  }
    <section class="profile-card profile-rail-card" aria-label="Reading rhythm">
      <div class="profile-rail-head">
        <h2>Reading rhythm</h2>
        <span>${user.publicProfile ? 'Public' : 'Private'}</span>
      </div>
      <div class="rhythm-chart" role="img" aria-label="Posts opened in the last 7 days: ${rhythmTotal}">
        ${rhythm
          .map(
            (day) => `<div class="rhythm-col">
              <span class="rhythm-bar" style="height: ${day.heightPct}%;"></span>
              <span class="rhythm-day" aria-hidden="true">${esc(day.label)}</span>
              <span class="sr-only">${esc(day.full)}: ${day.count} opened</span>
            </div>`
          )
          .join('')}
      </div>
      <p class="profile-device-note">${
        rhythmTotal
          ? `${countLabel(rhythmTotal, 'post')} opened in the last 7 days.`
          : 'No reading history in the last 7 days.'
      }</p>
    </section>
    <section class="profile-card profile-rail-card" aria-label="Following blogs">
      <div class="profile-rail-head">
        <h2>Following blogs</h2>
        <button type="button" class="btn-link" data-action="open-settings" data-section="feeds">Manage</button>
      </div>
      ${
        followed.length
          ? `<div class="following-avatar-row" aria-hidden="true">
              ${followed
                .slice(0, 8)
                .map((blog) => {
                  const accent = safeAccentHex(state.theme === 'dark' ? blog.accentDark : blog.accentLight);
                  return `<span class="following-avatar" style="background: ${accent};">${esc(
                    (blog.title || '?').trim()[0] || '?'
                  )}</span>`;
                })
                .join('')}
            </div>
            <ul class="following-mini-list">
              ${followed
                .slice(0, 4)
                .map(
                  (blog) => `<li>
                    <span class="following-mini-title" dir="auto">${esc(blog.title || blog.id)}</span>
                    <span class="list-row-sub">${esc(blog.domain || '')}</span>
                  </li>`
                )
                .join('')}
            </ul>
            ${followed.length > 4 ? `<p class="profile-device-note">+${followed.length - 4} more followed blogs.</p>` : ''}`
          : `<p class="list-row-sub">No blogs followed yet.</p>
             <button type="button" class="btn-secondary" data-action="open-browse">Browse blogs</button>`
      }
    </section>`;
}

function renderMobileBottomTabsHtml(active = 'profile') {
  const tabs = [
    ['feed', 'Feed', 'home'],
    ['browse', 'Browse', 'compass'],
    ['saved', 'Saved', 'bookmark'],
    ['profile', 'Profile', 'user']
  ];
  return `<nav class="mobile-bottom-tabs" aria-label="Hub navigation">
    ${tabs
      .map(
        ([id, label, iconName]) => `<button
          type="button"
          class="mobile-bottom-tab${active === id ? ' is-active' : ''}"
          data-action="profile-bottom-nav"
          data-target="${id}"
          ${active === id ? 'aria-current="page"' : ''}
        >
          ${icon(iconName, { size: 20 })}
          <span>${label}</span>
        </button>`
      )
      .join('')}
  </nav>`;
}

function renderProfilePageHtml() {
  const user = authState.user || {};
  const username = String(user.username || '');
  const displayName = displayNameForUser(user);
  const website = safeHttpUrl(user.website);
  const joined = formatJoinedDateLabel(user.createdAt);
  const selectedTopics = (topics || []).filter((topic) => state.selectedTopics.includes(topic.id));
  const counts = profileTabCounts();
  const tabMeta = PROFILE_TABS.map(([id, label]) => ({ id, label, count: counts[id] || 0 }));
  const searchPlaceholder =
    profileTab === 'highlights'
      ? 'Search highlights…'
      : profileTab === 'liked'
      ? 'Search liked articles…'
      : profileTab === 'continue'
      ? 'Search continue & history…'
      : 'Search saved articles…';
  return `<div class="sheet-backdrop is-profile-page" data-action="close-backdrop">
    <section class="sheet-panel profile-page-panel" role="dialog" aria-modal="true" aria-labelledby="profile-page-title">
      <header class="profile-topbar">
        <button type="button" class="chrome-pill" data-action="close-profile">
          ${icon('back', { size: 15 })}
          <span>Stream</span>
        </button>
        <span class="profile-topbar-brand">
          <span class="brand-orb" aria-hidden="true"></span>
          <span class="brand-name">Riffle</span>
        </span>
        <button type="button" class="chrome-pill" data-action="open-settings" data-section="account">Settings</button>
      </header>
      <div class="profile-body">
        <div class="profile-shell">
          <div class="profile-header">
            <span class="profile-avatar" aria-hidden="true">${esc(monogramForUser(user))}</span>
            <div class="profile-meta">
              <span class="profile-kicker">Reader profile</span>
              <h1 id="profile-page-title" class="profile-name" dir="auto">${esc(displayName)}</h1>
              <p class="profile-handle">@${esc(username)}${joined ? ` · Joined ${esc(joined)}` : ''}${
                user.isAdmin ? ' · Admin' : ''
              }</p>
              ${
                user.bio
                  ? `<p class="profile-bio" dir="auto">${esc(user.bio)}</p>`
                  : `<p class="profile-bio is-muted">No bio yet. Add a few words in Edit profile.</p>`
              }
              ${
                website
                  ? `<a class="profile-website" href="${esc(website)}" target="_blank" rel="noopener noreferrer">${esc(
                      user.website
                    )} ${icon('external', { size: 13 })}</a>`
                  : ''
              }
              <div class="profile-topic-row" aria-label="Topics">
                ${
                  selectedTopics.length
                    ? selectedTopics
                        .map((topic) => `<span class="profile-topic-chip">${esc(topic.label)}</span>`)
                        .join('')
                    : `<span class="profile-topic-empty">No topics selected yet.</span>`
                }
              </div>
              <div class="profile-actions">
                <button type="button" id="profile-edit-btn" class="btn-primary" data-action="open-profile-edit">Edit profile</button>
                <button type="button" class="btn-secondary" data-action="share-profile" ${
                  profileShareBusy ? 'disabled' : ''
                }>${profileShareBusy ? 'Sharing…' : 'Share profile'}</button>
                ${
                  user.publicProfile
                    ? `<button type="button" class="btn-secondary" data-action="view-public-profile">View public profile</button>`
                    : ''
                }
              </div>
              <p class="profile-visibility-note">${
                user.publicProfile
                  ? `Public page active at /u/${esc(username)}`
                  : 'Private by default. Turn on Public profile in Edit profile to share.'
              }</p>
              ${
                profileShareUrl
                  ? `<div class="profile-share-fallback" role="group" aria-label="Shareable profile link">
                      <label class="auth-field">
                        <span>Shareable profile link</span>
                        <input
                          id="profile-share-url"
                          type="text"
                          readonly
                          value="${esc(profileShareUrl)}"
                          aria-label="Shareable profile link"
                        />
                      </label>
                      <button type="button" class="btn-secondary" data-action="copy-profile-share-url">Copy link</button>
                    </div>`
                  : ''
              }
            </div>
          </div>
          ${
            profileEditing
              ? `<section class="profile-card profile-edit-panel" aria-label="Edit profile">
                  ${renderSettingsSectionHeadHtml(
                    'Edit profile',
                    'profile-edit-title',
                    'Edit profile',
                    'Changes save to your account and update this page right away.'
                  )}
                  ${renderProfileFormHtml({ surface: 'profile' })}
                </section>`
              : ''
          }
          <div class="profile-layout">
            <div class="profile-main">
              <div class="profile-tabs" role="group" aria-label="Profile shelves">
                ${tabMeta
                  .map(
                    (tab) => `<button
                      type="button"
                      class="profile-tab-btn"
                      data-action="set-profile-tab"
                      data-value="${tab.id}"
                      aria-pressed="${profileTab === tab.id ? 'true' : 'false'}"
                    >
                      <span>${esc(tab.label)}</span>
                      <span class="profile-tab-count">${tab.count}</span>
                    </button>`
                  )
                  .join('')}
              </div>
              <div class="profile-tools">
                <label class="search-input-wrap">
                  ${icon('search', { size: 17 })}
                  <input
                    id="profile-search"
                    class="search-input"
                    type="search"
                    placeholder="${searchPlaceholder}"
                    value="${esc(savedQuery)}"
                    autocomplete="off"
                    aria-label="${searchPlaceholder.replace('…', '')}"
                  />
                </label>
                ${
                  profileTab === 'articles'
                    ? `<div class="segmented-row profile-filter-row" role="group" aria-label="Filter saved posts">
                        ${[
                          ['all', 'All'],
                          ['quick', 'Quick (<5m)'],
                          ['deep', 'Long (5m+)']
                        ]
                          .map(
                            ([val, label]) => `<button
                              type="button"
                              class="seg-btn"
                              data-action="set-saved-filter"
                              data-value="${val}"
                              aria-pressed="${savedFilter === val ? 'true' : 'false'}"
                            >${label}</button>`
                          )
                          .join('')}
                      </div>`
                    : ''
                }
              </div>
              <div id="profile-tab-results" class="profile-results">
                ${renderProfileTabResultsHtml()}
              </div>
            </div>
            <aside class="profile-rail" aria-label="Profile overview">
              ${renderProfileRailHtml()}
            </aside>
          </div>
        </div>
      </div>
      ${renderMobileBottomTabsHtml('profile')}
    </section>
  </div>`;
}

function deriveReaderTopics(data) {
  const ids = new Set();
  const add = (list) => {
    if (!Array.isArray(list)) return;
    list.forEach((id) => {
      if (typeof id === 'string' && id.trim()) ids.add(id.trim());
    });
  };
  (data?.followedBlogs || []).forEach((blog) => add(blog?.topics));
  (data?.sharedSaved || []).forEach((item) => {
    add(item?.topics);
    add(item?.blog?.topics);
  });
  return Array.from(ids).slice(0, 8).map(topicLabelById);
}

async function loadPublicProfile(username) {
  const token = ++publicProfileToken;
  publicProfileLoading = true;
  publicProfileError = '';
  publicProfileErrorStatus = 0;
  if (publicProfileUsername === username) renderSheet();
  try {
    const data = await getReaderProfile(username);
    if (token !== publicProfileToken || publicProfileUsername !== username) return;
    publicProfileData = data && typeof data === 'object' ? data : null;
  } catch (err) {
    if (token !== publicProfileToken || publicProfileUsername !== username) return;
    publicProfileErrorStatus = Number(err?.status || 0);
    publicProfileError =
      publicProfileErrorStatus === 404
        ? 'This reader profile is private or doesn’t exist.'
        : errorMessageForAction(err, 'Could not load this reader profile. Try again when online.');
  } finally {
    if (token === publicProfileToken && publicProfileUsername === username) {
      publicProfileLoading = false;
      renderSheet();
      if (document.activeElement === document.body) focusInsideModal(sheetMount);
    }
  }
}

async function openPublicProfile(username, { replaceHistory = false } = {}) {
  if (!isAuthenticatedStreamActive()) return;
  const clean = String(username || '').trim();
  if (!clean) return;
  captureFocusForModal();
  if (readerState) closeReaderState();
  if (savedShelfOpen) savedShelfOpen = false;
  if (accountOpen) accountOpen = false;
  if (browseOpen || packId || discoveryDeckOpen) clearDiscoveryPageState();
  if (moreBlogId) clearMoreBlogState();
  if (searchOpen) searchOpen = false;
  if (creatorFeedId) clearCreatorProfileState();
  if (profileOpen) closeProfileState();
  if (tuneDrawerOpen || settingsOpen) closeTuneDrawerState();
  pushOrReplaceUiLayer('public-profile', `/u/${encodeURIComponent(clean)}`, {
    replace: replaceHistory
  });
  publicProfileUsername = clean;
  publicProfileData = null;
  publicProfileLoading = true;
  publicProfileError = '';
  publicProfileErrorStatus = 0;
  publicProfileTab = 'saved';
  publicProfileFollowBusy = false;
  renderSheet();
  syncBackgroundInert();
  focusInsideModal(sheetMount);
  await loadPublicProfile(clean);
}

async function toggleFollowReader(username) {
  if (!username || publicProfileFollowBusy) return;
  if (publicProfileData?.profile?.isSelf) return;
  const currentlyFollowing = Boolean(publicProfileData?.profile?.isFollowing);
  publicProfileFollowBusy = true;
  renderSheet();
  try {
    const res = currentlyFollowing ? await unfollowReader(username) : await followReader(username);
    if (publicProfileUsername !== username) return;
    if (publicProfileData?.profile) {
      publicProfileData.profile.isFollowing =
        typeof res?.isFollowing === 'boolean' ? res.isFollowing : !currentlyFollowing;
    }
    publicProfileFollowBusy = false;
    renderSheet();
    showToast(currentlyFollowing ? `Unfollowed @${username}` : `Following @${username}`, {
      undoLabel: 'Undo',
      onUndo: () => {
        toggleFollowReader(username).catch(() => {});
      }
    });
  } catch (err) {
    if (publicProfileUsername === username) {
      publicProfileFollowBusy = false;
      renderSheet();
    }
    showToast(err?.payload?.error || 'Could not update follow. Try again.');
  }
}

async function handleShareProfile() {
  const user = authState.user || {};
  const username = String(user.username || '');
  if (!username || profileShareBusy) return;
  profileShareBusy = true;
  renderSheet();
  let enabledNow = false;
  try {
    if (!user.publicProfile) {
      // Sharing the profile card only; shelves and following stay private until toggled.
      const res = await updateProfile({
        publicProfile: true,
        showSaved: false,
        showHighlights: false,
        showFollowing: false
      });
      applyAuthenticatedUser(
        res?.user || {
          publicProfile: true,
          showSaved: false,
          showHighlights: false,
          showFollowing: false
        }
      );
      enabledNow = true;
    }
  } catch (err) {
    profileShareBusy = false;
    renderSheet();
    showToast(err?.payload?.error || 'Could not enable public profile.');
    return;
  }
  profileShareBusy = false;
  const url = `${location.origin}/u/${encodeURIComponent(username)}`;
  const ok = await copyTextToClipboard(url);
  profileShareUrl = ok ? '' : url;
  renderSheet();
  renderStream();
  const privacyNote = enabledNow
    ? ' Shelves and following stay private until you enable them in Edit profile.'
    : '';
  showToast(
    ok
      ? enabledNow
        ? `Public profile enabled · Link copied.${privacyNote}`
        : 'Profile link copied'
      : enabledNow
      ? `Public profile enabled.${privacyNote} Use the share link shown on your profile.`
      : 'Copy failed — use the share link shown on your profile.'
  );
}

async function openPublicSavedArticle(articleId) {
  if (!articleId) return;
  const shared =
    (publicProfileData?.sharedSaved || []).find((item) => (item.id || item.articleId) === articleId) || null;
  let article = articleById.get(articleId) || null;
  if ((!article || !article.readerHtml) && shared && !shared.snapshotOnly) {
    try {
      const full = await getArticle(articleId);
      if (full) {
        registerArticle(full);
        article = articleById.get(articleId) || full;
      }
    } catch {}
  }
  if ((!article || !article.readerHtml) && shared) {
    const sharedBlocks = Array.isArray(shared.blocks) ? shared.blocks : [];
    const localBlocks = Array.isArray(article?.blocks) ? article.blocks : [];
    if (!shared.readerHtml && sharedBlocks.length === 0 && localBlocks.length === 0) {
      showToast('This shared article is no longer available');
      return;
    }
    const flat = {
      ...shared,
      id: shared.id || articleId,
      feedId: shared.feedId || shared.blog?.id || '',
      hookExcerpt: shared.hookExcerpt || article?.hookExcerpt || '',
      readerHtml: shared.readerHtml || '',
      blocks: sharedBlocks.length > 0 ? sharedBlocks : localBlocks,
      slides: Array.isArray(shared.slides) ? shared.slides : [],
      feedTitle: shared.feedTitle || shared.blog?.title || '',
      feedDomain: shared.feedDomain || shared.blog?.domain || '',
      blog: shared.blog || null
    };
    registerArticle(flat);
    article = articleById.get(articleId) || flat;
  }
  if (!article) {
    showToast('Could not open article');
    return;
  }
  const origin = captureReaderOrigin();
  closePublicProfileState();
  renderSheet();
  openReaderFor(article, null, { origin });
}

function renderPublicHighlightCardHtml(h) {
  const quote = normalizeHighlightText(h?.quote);
  const source = h?.feedTitle || h?.feedDomain || 'Shared highlight';
  const date = h?.createdAt ? formatRelativeTime(h.createdAt) : '';
  return `<article class="saved-card highlight-card">
    <div class="saved-card-top">
      <span class="saved-card-blog">${esc(source)}</span>
      <span class="saved-card-meta">${esc(date || 'Highlight')}</span>
    </div>
    <blockquote class="highlight-card-quote">“${esc(quote.length > 340 ? `${quote.slice(0, 340).trim()}…` : quote)}”</blockquote>
    ${
      h?.articleTitle
        ? `<p class="highlight-card-source">From <strong>${esc(h.articleTitle)}</strong></p>`
        : ''
    }
    ${h?.feedDomain ? `<p class="highlight-card-source">${esc(h.feedDomain)}</p>` : ''}
    ${h?.note ? `<p class="highlight-card-note">Note: ${esc(normalizeHighlightText(h.note))}</p>` : ''}
  </article>`;
}

function renderPublicProfileBodyHtml(data) {
  const profile = data?.profile || {};
  const stats = data?.stats || {};
  const username = String(profile.username || publicProfileUsername || '');
  const displayName = displayNameForUser(profile);
  const joined = formatJoinedDateLabel(profile.createdAt);
  const website = safeHttpUrl(profile.website);
  const topicLabels = deriveReaderTopics(data);
  const sharedSaved = Array.isArray(data?.sharedSaved) ? data.sharedSaved : [];
  const sharedHighlights = Array.isArray(data?.sharedHighlights) ? data.sharedHighlights : [];
  const followedBlogs = Array.isArray(data?.followedBlogs) ? data.followedBlogs : [];
  const savedCount = Number(stats.sharedSavedCount ?? sharedSaved.length) || 0;
  const highlightCount = Number(stats.sharedHighlightsCount ?? sharedHighlights.length) || 0;
  const followingCount = Number(stats.followingBlogCount ?? followedBlogs.length) || 0;
  const followingVisible = profile.isSelf
    ? authState.user?.showFollowing !== false
    : followingCount > 0 || followedBlogs.length > 0;
  const highlightsStatLabel = highlightCount === 1 ? 'highlight' : 'highlights';
  const followingStatLabel = followingCount === 1 ? 'blog followed' : 'blogs followed';
  const availableTabs = [
    ['saved', 'Shared shelf', savedCount],
    ['highlights', 'Highlights', highlightCount],
    ...(followingVisible ? [['following', 'Following', followingCount]] : [])
  ];
  const activeTab = availableTabs.some(([id]) => id === publicProfileTab) ? publicProfileTab : 'saved';

  let tabHtml = '';
  if (activeTab === 'highlights') {
    tabHtml = sharedHighlights.length
      ? `<div class="saved-grid">${sharedHighlights.map(renderPublicHighlightCardHtml).join('')}</div>`
      : `<p class="saved-empty">No shared highlights yet.</p>`;
  } else if (activeTab === 'following') {
    tabHtml = followedBlogs.length
      ? `<div class="browse-list">${followedBlogs
          .map((blog) => {
            const accent = safeAccentHex(state.theme === 'dark' ? blog.accentDark : blog.accentLight);
            const topics = (Array.isArray(blog.topics) ? blog.topics : []).map(topicLabelById);
            return `<article class="browse-item public-following-item">
              <div class="browse-item-top">
                <span class="browse-identity">
                  <span class="blog-dot" style="background: ${accent};" aria-hidden="true">${esc(
                    (blog.title || '?').trim()[0] || '?'
                  )}</span>
                  <span class="browse-identity-text">
                    <span class="discovery-item-title" dir="auto">${esc(blog.title || 'Untitled Blog')}</span>
                    <span class="discovery-item-domain">${esc(blog.domain || '')}</span>
                  </span>
                </span>
              </div>
              ${blog.bio ? `<p class="discovery-item-bio">${esc(blog.bio)}</p>` : ''}
              ${
                topics.length
                  ? `<div class="browse-tags">${topics
                      .map((label) => `<span class="creator-topic">${esc(label)}</span>`)
                      .join('')}</div>`
                  : ''
              }
            </article>`;
          })
          .join('')}</div>`
      : `<p class="saved-empty">No followed blogs to show.</p>`;
  } else {
    tabHtml = sharedSaved.length
      ? `<div class="saved-grid">${sharedSaved
          .map((item) => {
            const artId = item.id || item.articleId;
            const mins = Number(item.estimatedReadMinutes) || 1;
            const safeUrl = safeHttpUrl(item.canonicalUrl);
            const actionsHtml = `
              <button type="button" class="btn-primary saved-open-btn" data-action="open-public-saved-article" data-article-id="${esc(artId)}">
                Open
              </button>
              ${
                safeUrl
                  ? `<a class="btn-secondary" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">Original</a>`
                  : ''
              }
            `;
            return renderSavedArticleCard({
              blogTitle: item.blog?.title || item.feedTitle || 'Shared article',
              metaText: `${mins} min read`,
              title: item.title || 'Untitled',
              hook: item.hookExcerpt,
              actionsHtml
            });
          })
          .join('')}</div>`
      : `<p class="saved-empty">Nothing shared on this shelf yet.</p>`;
  }

  return `<div class="profile-header">
      <span class="profile-avatar" aria-hidden="true">${esc(
        (displayName.trim()[0] || '?').toUpperCase()
      )}</span>
      <div class="profile-meta">
        <div class="profile-kicker-row">
          <span class="profile-kicker">Reader profile</span>
          ${profile.isSelf ? '<span class="profile-owner-badge">Owner preview</span>' : ''}
        </div>
        <h1 id="public-profile-title" class="profile-name" dir="auto">${esc(displayName)}</h1>
        <p class="profile-handle">@${esc(username)}${joined ? ` · Joined ${esc(joined)}` : ''}</p>
        ${
          profile.bio
            ? `<p class="profile-bio" dir="auto">${esc(profile.bio)}</p>`
            : `<p class="profile-bio is-muted">No bio yet.</p>`
        }
        ${
          website
            ? `<a class="profile-website" href="${esc(website)}" target="_blank" rel="noopener noreferrer">${esc(
                profile.website
              )} ${icon('external', { size: 13 })}</a>`
            : ''
        }
        ${
          topicLabels.length
            ? `<div class="profile-topic-row" aria-label="Topics">${topicLabels
                .map((label) => `<span class="profile-topic-chip">${esc(label)}</span>`)
                .join('')}</div>`
            : ''
        }
        <div class="profile-actions">
          ${
            profile.isSelf
              ? `<button type="button" class="btn-secondary" data-action="open-profile">Open your profile</button>`
              : `<button
                  type="button"
                  class="btn-primary ${profile.isFollowing ? 'is-following' : ''}"
                  data-action="toggle-follow-reader"
                  data-username="${esc(username)}"
                  aria-pressed="${profile.isFollowing ? 'true' : 'false'}"
                  ${publicProfileFollowBusy ? 'disabled' : ''}
                >
                  ${icon(profile.isFollowing ? 'following' : 'follow', { size: 15 })}
                  <span>${profile.isFollowing ? 'Following' : 'Follow'}</span>
                </button>`
          }
        </div>
        ${
          profile.isSelf
            ? `<p class="profile-visibility-note">Owner preview includes your private shelves and details. Other readers only see what you enable in Edit profile.</p>`
            : ''
        }
        <div class="profile-stats" aria-label="Reader stats">
          <div class="profile-stat"><strong>${savedCount}</strong><span>shared saved</span></div>
          <div class="profile-stat"><strong>${highlightCount}</strong><span>${esc(highlightsStatLabel)}</span></div>
          ${
            followingVisible
              ? `<div class="profile-stat"><strong>${followingCount}</strong><span>${esc(followingStatLabel)}</span></div>`
              : ''
          }
        </div>
      </div>
    </div>
    <h2 class="sr-only">${esc(
      availableTabs.find(([id]) => id === activeTab)?.[1] || 'Shared shelf'
    )}</h2>
    <div class="profile-tabs" role="group" aria-label="Reader shelves">
      ${availableTabs
        .map(
          ([id, label, count]) => `<button
            type="button"
            class="profile-tab-btn"
            data-action="set-public-profile-tab"
            data-value="${id}"
            aria-pressed="${activeTab === id ? 'true' : 'false'}"
          >
            <span>${esc(label)}</span>
            <span class="profile-tab-count">${count}</span>
          </button>`
        )
        .join('')}
    </div>
    <div class="profile-results" id="public-profile-results">${tabHtml}</div>`;
}

function renderPublicProfilePageHtml() {
  const username = publicProfileUsername || '';
  let bodyHtml = '';
  if (publicProfileLoading && !publicProfileData) {
    bodyHtml = `<p class="saved-empty" role="status">Loading reader profile…</p>`;
  } else if (publicProfileError) {
    bodyHtml = `<div class="profile-card public-profile-error">
      <p class="profile-error-message" role="alert">${esc(publicProfileError)}</p>
      <p class="list-row-sub">${
        publicProfileErrorStatus === 404
          ? 'Riffle reader profiles are private until the reader turns them on.'
          : 'Check your connection and try again.'
      }</p>
      ${
        publicProfileErrorStatus !== 404
          ? `<button type="button" class="btn-secondary" data-action="retry-public-profile" data-username="${esc(
              username
            )}">Try again</button>`
          : ''
      }
    </div>`;
  } else if (publicProfileData) {
    bodyHtml = renderPublicProfileBodyHtml(publicProfileData);
  }
  return `<div class="sheet-backdrop is-profile-page" data-action="close-backdrop">
    <section class="sheet-panel profile-page-panel" role="dialog" aria-modal="true" aria-label="Reader profile">
      <header class="profile-topbar">
        <button type="button" class="chrome-pill" data-action="close-public-profile">
          ${icon('back', { size: 15 })}
          <span>Back</span>
        </button>
        <span class="profile-topbar-brand">
          <span class="brand-orb" aria-hidden="true"></span>
          <span class="brand-name">Riffle</span>
        </span>
        <span class="profile-topbar-handle">@${esc(username)}</span>
      </header>
      <div class="profile-body">
        <div class="profile-shell profile-shell-public">
          ${bodyHtml}
        </div>
      </div>
    </section>
  </div>`;
}

function bindExplorationSlider() {
  const slider = document.getElementById('exploration-slider');
  if (!slider) return;
  slider.addEventListener('input', (e) => {
    const valEl = document.getElementById('exploration-value');
    const text = `${e.target.value}% exploration`;
    if (valEl) valEl.textContent = text;
    e.target.setAttribute('aria-valuetext', text);
    e.target.style.setProperty('--range-progress', `${explorationFillPct(e.target.value)}%`);
  });
  slider.addEventListener('change', async (e) => {
    const ratio = Number(e.target.value) / 100;
    const nextDials = { ...state.dials, explorationRatio: ratio };
    const card = currentCard();
    const restoreSlide = slideIndex;
    persistTastePatch({ dials: nextDials }, { localOnly: true });
    invalidateStreamCaches();
    try {
      await putTaste({ dials: nextDials });
    } catch {}
    await loadActiveDeck({
      restorePostId: card?.id || null,
      restoreSlide
    });
  });
}

function captureDirtySheetFields() {
  const fields = [];
  sheetMount.querySelectorAll('input[id], textarea[id]').forEach((el) => {
    if (el instanceof HTMLInputElement) {
      if (el.type === 'checkbox' || el.type === 'radio') {
        if (el.checked !== el.defaultChecked) fields.push({ id: el.id, checked: el.checked });
      } else if (el.type !== 'file' && el.value !== el.defaultValue) {
        fields.push({ id: el.id, value: el.value });
      }
    } else if (el instanceof HTMLTextAreaElement) {
      if (el.value !== el.defaultValue) fields.push({ id: el.id, value: el.value });
    }
  });
  return fields;
}

function restoreDirtySheetFields(fields) {
  if (!Array.isArray(fields) || fields.length === 0) return false;
  let restored = false;
  for (const entry of fields) {
    const el = document.getElementById(entry.id);
    if (el instanceof HTMLInputElement) {
      if ('checked' in entry) el.checked = Boolean(entry.checked);
      else if (!el.disabled) el.value = entry.value;
      restored = true;
    } else if (el instanceof HTMLTextAreaElement) {
      el.value = entry.value;
      restored = true;
    }
  }
  return restored;
}

function isProfileFormEditing() {
  return Boolean(
    profileOpen && profileEditing && sheetMount.querySelector('form[data-account-form="profile"]')
  );
}

function patchProfileResultsAndCounts() {
  patchProfileResults();
  const counts = profileTabCounts();
  sheetMount.querySelectorAll('.profile-tab-btn[data-action="set-profile-tab"]').forEach((btn) => {
    const id = btn.getAttribute('data-value');
    const countEl = btn.querySelector('.profile-tab-count');
    if (countEl && id in counts) countEl.textContent = String(counts[id] || 0);
  });
}

function renderSheetForShelfRefresh({ profile = false, saved = false } = {}) {
  if (profile) {
    if (isProfileFormEditing()) {
      patchProfileResultsAndCounts();
      return;
    }
    if (profileOpen) {
      renderSheet();
      return;
    }
  }
  if (saved && savedShelfOpen) renderSheet();
}

function renderSheet() {
  syncDocumentTitle();
  const focusDesc = captureFocusDescriptor();
  const tuneUiState = isTuneSurfaceOpen() ? captureTuneUiState() : null;
  const dirtyFields = skipDirtyFieldRestoreOnce ? [] : captureDirtySheetFields();
  skipDirtyFieldRestoreOnce = false;
  renderSheetInner();
  bindExplorationSlider();
  if (dirtyFields.length > 0 && restoreDirtySheetFields(dirtyFields)) {
    updateProfileEditPreview();
  }
  if (tuneUiState) {
    restoreTuneUiState(tuneUiState);
    patchBackfillStatuses();
  }
  if (focusDesc && focusDesc.rootId === 'overlay-sheet' && !restoreFocusDescriptor(focusDesc)) {
    const fallback = sheetMount.querySelector(
      '.sheet-panel button:not([disabled]), .sheet-panel [href], .sheet-panel input:not([disabled])'
    );
    if (fallback instanceof HTMLElement) fallback.focus({ preventScroll: true });
  }
}

function renderSheetInner() {
  if (moreBlogId) {
    sheetMount.innerHTML = renderMoreBlogSheetHtml();
    return;
  }
  if (creatorFeedId) {
    sheetMount.innerHTML = renderCreatorProfileSheetHtml();
    return;
  }
  if (settingsOpen) {
    sheetMount.innerHTML = renderSettingsPageHtml();
    return;
  }
  if (profileOpen) {
    sheetMount.innerHTML = renderProfilePageHtml();
    return;
  }
  if (publicProfileUsername) {
    sheetMount.innerHTML = renderPublicProfilePageHtml();
    return;
  }
  if (packId) {
    sheetMount.innerHTML = renderPackPageHtml();
    return;
  }
  if (discoveryDeckOpen) {
    sheetMount.innerHTML = renderDiscoveryDeckPageHtml();
    return;
  }
  if (browseOpen) {
    sheetMount.innerHTML = renderHubPageHtml();
    return;
  }
  if (accountOpen) {
    sheetMount.innerHTML = renderAccountSheetHtml();
    return;
  }
  if (searchOpen) {
    sheetMount.innerHTML = `
      <div class="sheet-backdrop search-backdrop" data-action="close-backdrop">
        <section class="sheet-panel search-panel" role="dialog" aria-modal="true" aria-labelledby="sheet-search-title">
          <header class="sheet-header">
            <div class="search-header-title">
              <span class="sheet-title" id="sheet-search-title">Search</span>
              <span class="search-kbd-hint">Ctrl/⌘ K</span>
            </div>
            <button type="button" class="sheet-close-btn" data-action="close-search" aria-label="Close search">
              ${icon('close', { size: 18 })}
            </button>
          </header>
          <div class="sheet-body search-body">
            <label class="search-input-wrap">
              ${icon('search', { size: 17 })}
              <input
                id="search-input"
                class="search-input"
                type="search"
                placeholder="Search articles, blogs, topics, or writers…"
                value="${esc(searchQuery)}"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                aria-label="Search articles and blogs"
              />
            </label>
            <div id="search-results" class="search-results" role="region" aria-label="Search results">
              ${renderSearchResultsHtml()}
            </div>
          </div>
        </section>
      </div>
    `;
    return;
  }

  if (moreSheetArticleId) {
    const article = articleById.get(moreSheetArticleId);
    if (!article) {
      moreSheetArticleId = null;
      sheetMount.innerHTML = '';
      return;
    }
    const blog = resolveBlogForArticle(article);
    const isFollowing = state.followedFeedIds.includes(blog.id);
    const safePostUrl = safeHttpUrl(article.canonicalUrl);

    sheetMount.innerHTML = `
      <div class="sheet-backdrop" data-action="close-backdrop">
        <section class="sheet-panel" role="dialog" aria-modal="true" aria-labelledby="sheet-more-title">
          <header class="sheet-header">
            <div style="min-width: 0;">
              <h2 id="sheet-more-title" class="sheet-title" style="font-size: 1.05rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${esc(article.title)}</h2>
              <div class="list-row-sub">${esc(blog.title)} · ${esc(blog.domain || '')}</div>
            </div>
            <button type="button" class="sheet-close-btn" data-action="close-more-sheet" aria-label="Close">
              ${icon('close', { size: 18 })}
            </button>
          </header>

          <div class="sheet-body" style="padding-top: 8px; gap: 0;">
            <div class="list-card" style="border-top: none;">
              <button type="button" class="list-row list-row-action" data-action="open-reader" data-article-id="${esc(article.id)}">
                ${icon('expand', { size: 18 })}
                <span>Open full reader</span>
              </button>
              <button type="button" class="list-row list-row-action" data-action="more-less-like-this">
                ${icon('thumbDown', { size: 18 })}
                <span>Fewer like this</span>
              </button>
              <button type="button" class="list-row list-row-action" data-action="more-mute-blog" data-blog-id="${esc(blog.id)}">
                ${icon('mute', { size: 18 })}
                <span>Mute ${esc(blog.title)}</span>
              </button>
              <button type="button" class="list-row list-row-action" data-action="more-follow-blog" data-blog-id="${esc(blog.id)}">
                ${icon(isFollowing ? 'following' : 'follow', { size: 18 })}
                <span>${isFollowing ? `Unfollow ${esc(blog.title)}` : `Follow ${esc(blog.title)}`}</span>
              </button>
              ${
                safePostUrl
                  ? `<a
                      class="list-row list-row-action"
                      href="${esc(safePostUrl)}"
                      target="_blank"
                      rel="noopener noreferrer"
                      data-action="more-track-original"
                    >
                      ${icon('external', { size: 18 })}
                      <span>Open original ↗</span>
                      <span class="sr-only">(opens in new tab)</span>
                    </a>`
                  : ''
              }
              ${
                scopedBlogId !== blog.id
                  ? `<button type="button" class="list-row list-row-action" data-action="enter-blog-stream" data-blog-id="${esc(blog.id)}">
                       ${icon('grid', { size: 18 })}
                       <span>Browse ${esc(blog.title)} →</span>
                     </button>`
                  : ''
              }
            </div>
          </div>
        </section>
      </div>
    `;
    return;
  }

  if (savedShelfOpen) {
    const savedCount = savedViewEntriesCount(savedView);
    const countLabel = savedViewCountLabel(savedView, savedCount);
    const searchPlaceholder =
      savedView === 'highlights'
        ? 'Search highlights…'
        : savedView === 'liked'
        ? 'Search liked articles…'
        : savedView === 'continue'
        ? 'Search reading positions…'
        : savedView === 'history'
        ? 'Search history…'
        : 'Search saved articles…';
    const searchLabel =
      savedView === 'highlights'
        ? 'Search highlights'
        : savedView === 'liked'
        ? 'Search liked articles'
        : savedView === 'continue'
        ? 'Search reading positions'
        : savedView === 'history'
        ? 'Search history'
        : 'Search saved articles';
    sheetMount.innerHTML = `
      <div class="sheet-backdrop is-saved-page" data-action="close-backdrop">
        <section class="sheet-panel saved-page-panel" role="dialog" aria-modal="true" aria-labelledby="sheet-saved-title">
          <header class="sheet-header saved-page-header">
            <button type="button" class="chrome-pill saved-back-btn" data-action="close-saved">
              ${icon('back', { size: 16 })}
              <span>Stream</span>
            </button>
            <div class="saved-page-heading">
              <h2 id="sheet-saved-title" class="sheet-title">${
                savedView === 'history' ? 'History' : 'Saved'
              }</h2>
              <span class="saved-page-count">${countLabel}</span>
            </div>
            <button type="button" class="sheet-close-btn" data-action="close-saved" aria-label="Close saved page">
              ${icon('close', { size: 18 })}
            </button>
          </header>

          <div class="sheet-body saved-page-body">
            <div class="saved-page-tools">
              <label class="search-input-wrap">
                ${icon('search', { size: 17 })}
                <input
                  id="saved-search"
                  class="search-input"
                  type="search"
                  placeholder="${searchPlaceholder}"
                  value="${esc(savedQuery)}"
                  autocomplete="off"
                  aria-label="${searchLabel}"
                />
              </label>
              <div class="segmented-row saved-view-tabs" role="group" aria-label="Saved view">
                ${[
                  ['articles', 'Articles'],
                  ['highlights', 'Highlights'],
                  ['liked', 'Liked'],
                  ['continue', 'Continue'],
                  ['history', 'History']
                ]
                  .map(
                    ([val, label]) => `
                  <button
                    type="button"
                    class="seg-btn"
                    data-action="set-saved-view"
                    data-value="${val}"
                    aria-pressed="${savedView === val ? 'true' : 'false'}"
                  >
                    ${label}
                  </button>
                `
                  )
                  .join('')}
              </div>
              ${
                savedView === 'history' && historyItemsList.length > 0
                  ? `<button
                       type="button"
                       class="btn-secondary saved-clear-history-btn"
                       data-action="clear-history"
                     >
                       Clear history
                     </button>`
                  : ''
              }
              ${
                savedView === 'articles'
                  ? `<div class="segmented-row" role="group" aria-label="Filter saved posts">
                      ${[
                        ['all', 'All'],
                        ['quick', 'Quick (<5m)'],
                        ['deep', 'Deep (5m+)']
                      ]
                        .map(
                          ([val, label]) => `
                        <button
                          type="button"
                          class="seg-btn"
                          data-action="set-saved-filter"
                          data-value="${val}"
                          aria-pressed="${savedFilter === val ? 'true' : 'false'}"
                        >
                          ${label}
                        </button>
                      `
                        )
                        .join('')}
                    </div>`
                  : ''
              }
            </div>
            <div id="saved-page-results">
              ${renderSavedResultsHtml()}
            </div>
          </div>
          ${renderMobileBottomTabsHtml('saved')}
        </section>
      </div>
    `;
    return;
  }

  if (tuneDrawerOpen) {
    sheetMount.innerHTML = renderTuneCompactSheetHtml();
    return;
  }

  sheetMount.innerHTML = '';
}

/* ============================================================
   IMAGE FALLBACK & GLOBAL EVENT DELEGATION
   ============================================================ */
streamMount.addEventListener(
  'load',
  (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;
    const cardId = img.dataset.heroCardId;
    if (!cardId) return;
    const frame = img.closest('.hero-cover-frame');
    const validImage = img.naturalWidth >= 120 && img.naturalHeight >= 80;
    if (validImage) {
      if (frame) {
        frame.classList.remove('is-loading');
        frame.removeAttribute('data-hero-loading');
        frame.setAttribute('aria-busy', 'false');
      }
      return;
    }
    if (failedImageIds.has(cardId)) return;
    failedImageIds.add(cardId);
    const card = articleById.get(cardId);
    const heroPanel = img.closest('.slide-panel-hero');
    if (card && heroPanel) {
      heroPanel.innerHTML = renderHeroSlide(card, resolveBlogForArticle(card));
    }
  },
  true
);

// Capture image failures everywhere (stream slides, reader body/hero/lightbox,
// deck covers, preloaded images) and collapse broken frames instead of showing
// a broken-image icon or an empty fixed-height box.
document.addEventListener(
  'error',
  (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;
    const cardId = img.dataset.heroCardId;
    if (cardId) {
      if (failedImageIds.has(cardId)) return;
      const card = articleById.get(cardId);
      const heroPanel = img.closest('.slide-panel-hero');
      if (!card || !heroPanel) {
        img.hidden = true;
        return;
      }
      failedImageIds.add(cardId);
      heroPanel.innerHTML = renderHeroSlide(card, resolveBlogForArticle(card));
      return;
    }
    if (img.closest('.reader-lightbox')) {
      closeReaderLightbox();
      return;
    }
    const cover = img.closest('.deck-article-cover, .creator-featured-cover');
    if (cover) {
      cover.hidden = true;
      return;
    }
    const figure = img.closest('figure');
    if (figure) {
      figure.hidden = true;
      const trigger = figure.querySelector('img[data-action="open-reader-image"]');
      if (trigger) {
        trigger.removeAttribute('data-action');
        trigger.removeAttribute('role');
        trigger.removeAttribute('tabindex');
        trigger.removeAttribute('aria-label');
      }
      return;
    }
    if (img.hasAttribute('data-action')) {
      img.removeAttribute('data-action');
      img.removeAttribute('role');
      img.removeAttribute('tabindex');
      img.removeAttribute('aria-label');
    }
    img.hidden = true;
  },
  true
);

async function handlePopstateNavigation(event) {
  if (ignoreNextHistoryPopstate) {
    ignoreNextHistoryPopstate = false;
    return;
  }
  const normalizedPath = location.pathname.replace(/\/+$/, '') || '/';
  const targetPackMatch = normalizedPath.match(/^\/browse\/packs\/([^/]+)$/);
  const targetDiscovery =
    normalizedPath === '/browse' ||
    normalizedPath === '/browse/deck' ||
    Boolean(targetPackMatch);
  if ((isModalOpen() || aaPopoverOpen) && targetDiscovery) {
    if (normalizedPath === '/browse') {
      openBrowseHub({ replaceHistory: true });
    } else if (normalizedPath === '/browse/deck') {
      openDiscoveryDeckPage({ replaceHistory: true, from: 'browse' });
    } else if (targetPackMatch) {
      const targetPackId = safeDecodeRouteSegment(targetPackMatch[1]);
      if (targetPackId) {
        openPackPage(targetPackId, { replaceHistory: true, from: 'browse' });
      }
    }
    return;
  }
  if (isModalOpen() || aaPopoverOpen) {
    const hadSubmodal = Boolean(aaPopoverOpen || readerMoreOpen || readerLightbox);
    suppressHistoryBackOnClose = true;
    try {
      closeActiveModal();
    } finally {
      suppressHistoryBackOnClose = false;
    }
    if (hadSubmodal) {
      const remainingLayer = layerForOpenModal();
      if (remainingLayer) {
        try {
          const nextUrl = canonicalUrlForHistoryLayer(remainingLayer) || location.href;
          history.pushState({ riffleLayer: remainingLayer }, '', nextUrl);
        } catch {}
      }
    }
    return;
  }
  const layer =
    event.state && typeof event.state.riffleLayer === 'string'
      ? event.state.riffleLayer
      : 'base';
  const articleMatch = location.pathname.match(/^\/articles\/([^/]+)$/);
  const feedMatch = location.pathname.match(/^\/feeds\/([^/]+)$/);
  if (layer === 'reader' && articleMatch) {
    const articleId = safeDecodeRouteSegment(articleMatch[1]);
    if (articleId) {
      let article = articleById.get(articleId) || null;
      if (!article) {
        try {
          article = await getArticle(articleId);
          if (article) registerArticle(article);
        } catch {
          article = null;
        }
      }
      if (article) {
        openReaderFor(article, null, { replaceHistory: true, origin: captureReaderOrigin() });
        return;
      }
    }
  } else if (layer === 'creator' && feedMatch) {
    const feedId = safeDecodeRouteSegment(feedMatch[1]);
    if (feedId) {
      await openCreatorProfile(feedId, { replaceHistory: true });
      return;
    }
  } else if (layer === 'saved') {
    openSavedPage(savedViewFromPath(location.pathname), { replaceHistory: true });
    return;
  } else if (layer === 'tune') {
    openTuneDrawer();
    return;
  } else if (layer === 'settings' && location.pathname === '/settings') {
    openSettingsPage(settingsSection || 'reading', { replaceHistory: true });
    return;
  } else if (layer === 'profile' && location.pathname === '/profile') {
    openProfilePage({ replaceHistory: true });
    return;
  } else if (layer === 'public-profile') {
    const publicMatch = location.pathname.match(/^\/u\/([^/]+)$/);
    if (publicMatch) {
      const username = safeDecodeRouteSegment(publicMatch[1]);
      if (username) {
        await openPublicProfile(username, { replaceHistory: true });
        return;
      }
    }
  } else if (layer === 'search') {
    openSearchSheet();
    return;
  } else if (layer === 'browse') {
    openBrowseHub({ replaceHistory: true });
    return;
  } else if (layer === 'pack') {
    const packMatch = location.pathname.match(/^\/browse\/packs\/([^/]+)$/);
    if (packMatch) {
      const targetPackId = safeDecodeRouteSegment(packMatch[1]);
      if (targetPackId) {
        await openPackPage(targetPackId, { replaceHistory: true, from: 'browse' });
        return;
      }
    }
  } else if (layer === 'deck' && location.pathname === '/browse/deck') {
    openDiscoveryDeckPage({ replaceHistory: true, from: 'browse' });
    return;
  } else if (layer === 'more-blog' && event.state?.moreBlogId) {
    openMoreBlogSheet(event.state.moreBlogId, { replaceHistory: true });
    return;
  } else if (layer === 'account') {
    openAccountSheet({ replaceHistory: true });
    return;
  } else if (layer === 'blog' && feedMatch && location.search.includes('stream=1')) {
    const feedId = safeDecodeRouteSegment(feedMatch[1]);
    if (feedId) {
      await enterBlogStream(feedId, { replaceHistory: true });
      return;
    }
  }
  if (scopedBlogId) {
    suppressHistoryBackOnClose = true;
    try {
      await exitBlogStream();
    } finally {
      suppressHistoryBackOnClose = false;
    }
  }
}

let popstateHandling = false;
window.addEventListener('popstate', async (event) => {
  if (popstateHandling) return;
  popstateHandling = true;
  try {
    await handlePopstateNavigation(event);
  } finally {
    popstateHandling = false;
  }
});

window.addEventListener('offline', () => {
  isOffline = true;
  patchSyncStatusBox();
});

window.addEventListener('online', async () => {
  if (authView || !authState.user) return;
  isOffline = false;
  patchSyncStatusBox();
  try {
    await flushPendingEvents();
  } catch {}
  try {
    await flushOfflineTaste();
  } catch {}
  try {
    await flushPendingHighlights();
  } catch {}
  try {
    const boot = await getBootstrap();
    ingestBootstrapPayload(boot);
    renderOnboarding();
    if (!state.onboardingComplete) return;
    const statusData = await getStatus().catch(() => null);
    if (statusData && typeof statusData === 'object') {
      syncStatus = { ...syncStatus, ...statusData };
      isOffline = Boolean(statusData.offline || statusData.status === 'offline');
      patchSyncStatusBox();
    }
    const card = currentCard();
    invalidateStreamCaches();
    await loadActiveDeck({
      restorePostId: card?.id || null,
      restoreSlide: slideIndex
    });
  } catch {
    // Keep cached stream if reconnect refresh fails
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      isOffline = true;
      patchSyncStatusBox();
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || !isModalOpen()) return;
  let dialog = null;
  if (sheetMount.innerHTML.trim()) dialog = sheetMount.querySelector('[role="dialog"]');
  if (!dialog && readerLightbox) dialog = readerMount.querySelector('.reader-lightbox');
  if (!dialog) {
    dialog =
      readerMount.querySelector('[role="dialog"]') || sheetMount.querySelector('[role="dialog"]');
  }
  if (!dialog) return;

  const focusables = Array.from(
    dialog.querySelectorAll(
      'button:not([disabled]):not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]), select:not([disabled]), summary, [contenteditable="true"], [contenteditable=""], [tabindex]:not([tabindex="-1"])'
    )
  ).filter((el) => el.offsetParent !== null || el === document.activeElement);

  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];

  if (!dialog.contains(document.activeElement)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
    return;
  }
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
});

document.addEventListener('keydown', (e) => {
  if (!readerMoreOpen || !readerState) return;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  const menu = readerMount.querySelector('.reader-action-popover');
  if (!menu) return;
  const items = Array.from(menu.querySelectorAll('button:not([disabled])')).filter(
    (el) => el.offsetParent !== null || el === document.activeElement
  );
  if (items.length === 0) return;
  e.preventDefault();
  let idx = items.indexOf(document.activeElement);
  if (e.key === 'Home') idx = 0;
  else if (e.key === 'End') idx = items.length - 1;
  else if (idx < 0) idx = e.key === 'ArrowDown' ? 0 : items.length - 1;
  else idx = (idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  items[idx].focus({ preventScroll: true });
});

function setAccountAdminMessage(message, kind = 'status') {
  accountAdminMessage = message;
  accountAdminMessageKind = kind;
  const el = document.getElementById('auth-admin-status');
  if (el) {
    el.textContent = message;
    el.setAttribute('role', kind === 'alert' ? 'alert' : 'status');
  }
}

function setPasswordChangeMessage(message, kind = 'status') {
  passwordChangeMessage = message;
  passwordChangeMessageKind = kind;
  const el = document.getElementById('password-change-status');
  if (el) {
    el.textContent = message;
    el.setAttribute('role', kind === 'alert' ? 'alert' : 'status');
  }
}

async function handleCreateUser(trigger) {
  const usernameInput = document.getElementById('new-user-username');
  const displayInput = document.getElementById('new-user-display');
  const passwordInput = document.getElementById('new-user-password');
  const username =
    usernameInput instanceof HTMLInputElement ? usernameInput.value.trim() : '';
  const displayName =
    displayInput instanceof HTMLInputElement ? displayInput.value.trim() : '';
  const password = passwordInput instanceof HTMLInputElement ? passwordInput.value : '';
  if (!username || password.length < 8) {
    setAccountAdminMessage(
      'Enter a username and password of at least 8 characters.',
      'alert'
    );
    if (username ? passwordInput : usernameInput) {
      (username ? passwordInput : usernameInput).focus();
    }
    return;
  }
  if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
  try {
    const res = await createUser({ username, displayName, password });
    if (usernameInput instanceof HTMLInputElement) usernameInput.value = '';
    if (displayInput instanceof HTMLInputElement) displayInput.value = '';
    if (passwordInput instanceof HTMLInputElement) passwordInput.value = '';
    setAccountAdminMessage(`Created account ${res?.user?.username || username}.`, 'status');
    await refreshTuneUsers();
    requestAnimationFrame(() => {
      const nextFocus =
        document.getElementById('create-user-submit-btn') ||
        document.getElementById('auth-admin-status');
      if (nextFocus instanceof HTMLElement) {
        if (!nextFocus.hasAttribute('tabindex') && nextFocus.id === 'auth-admin-status') {
          nextFocus.setAttribute('tabindex', '-1');
        }
        nextFocus.focus({ preventScroll: true });
      }
    });
  } catch (err) {
    setAccountAdminMessage(err?.payload?.error || 'Could not create account.', 'alert');
    if (trigger instanceof HTMLButtonElement) trigger.disabled = false;
    if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
  }
}

async function handleChangePassword(trigger) {
  const currentInput = document.getElementById('current-password');
  const newInput = document.getElementById('new-password');
  const confirmInput = document.getElementById('confirm-password');
  const currentPassword = currentInput instanceof HTMLInputElement ? currentInput.value : '';
  const newPassword = newInput instanceof HTMLInputElement ? newInput.value : '';
  const confirmPassword = confirmInput instanceof HTMLInputElement ? confirmInput.value : '';
  if (!currentPassword || newPassword.length < 8) {
    setPasswordChangeMessage(
      'Enter your current password and a new password of at least 8 characters.',
      'alert'
    );
    return;
  }
  if (newPassword !== confirmPassword) {
    setPasswordChangeMessage('New passwords do not match.', 'alert');
    return;
  }
  if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
  try {
    await changePassword({ currentPassword, newPassword });
    [currentInput, newInput, confirmInput].forEach((input) => {
      if (input instanceof HTMLInputElement) input.value = '';
    });
    setPasswordChangeMessage('Password updated.', 'status');
    showToast('Password updated');
  } catch (err) {
    setPasswordChangeMessage(err?.payload?.error || 'Could not update password.', 'alert');
  } finally {
    if (trigger instanceof HTMLButtonElement) trigger.disabled = false;
  }
}

appEl.addEventListener('click', async (e) => {
  if (aaPopoverOpen && !e.target.closest('.aa-popover') && !e.target.closest('[data-action="toggle-aa"]')) {
    aaPopoverOpen = false;
    patchAaPopoverInPlace();
  }

  const trigger = e.target.closest('[data-action]');
  if (readerMoreOpen) {
    const inMenu = Boolean(trigger?.closest('.reader-action-popover'));
    const isToggle = trigger?.getAttribute('data-action') === 'toggle-reader-more';
    if (inMenu || (!isToggle && (!trigger || !trigger.closest('[data-action="toggle-reader-more"]')))) {
      readerMoreOpen = false;
      patchReaderMorePopover();
      if (inMenu) {
        const moreBtn = readerMount.querySelector('[data-action="toggle-reader-more"]');
        if (moreBtn instanceof HTMLElement) moreBtn.focus({ preventScroll: true });
      }
    }
  }
  if (!trigger) return;
  const action = trigger.getAttribute('data-action');
  if (trigger.closest('.reader-article') && action !== 'open-reader-image') {
    // Raw readerHtml has all app attributes stripped by the sanitizer; only
    // sanitizer-created image actions and app-owned UI regions may act here.
    if (
      !trigger.closest(
        '.reader-contents-mobile, .reader-footer-nav, .reader-highlights, #reader-highlights-slot, .reader-resume-banner'
      )
    ) {
      return;
    }
  }

  switch (action) {
    case 'toggle-topic': {
      const id = trigger.getAttribute('data-topic-id');
      const exists = state.selectedTopics.includes(id);
      if (state.onboardingComplete && exists && state.selectedTopics.length <= 1) {
        showToast('Keep at least 1 topic selected');
        return;
      }
      const nextTopics = exists
        ? state.selectedTopics.filter((t) => t !== id)
        : [...state.selectedTopics, id];
      const focusDesc = captureFocusDescriptor();
      persistTastePatch({ selectedTopics: nextTopics });
      invalidateStreamCaches();
      if (!state.onboardingComplete) {
        renderOnboarding();
        restoreFocusDescriptor(focusDesc);
      } else if (isTuneSurfaceOpen()) {
        const card = currentCard();
        await loadActiveDeck({
          restorePostId: card?.id || null,
          restoreSlide: slideIndex
        });
        renderSheet();
        restoreFocusDescriptor(focusDesc);
      } else {
        trigger.setAttribute('aria-pressed', exists ? 'false' : 'true');
        const card = currentCard();
        await loadActiveDeck({
          restorePostId: card?.id || null,
          restoreSlide: slideIndex
        });
        restoreFocusDescriptor(focusDesc);
      }
      break;
    }
    case 'finish-onboarding': {
      const skip = trigger.getAttribute('data-skip') === 'true';
      if (!skip && state.selectedTopics.length < 3 && state.importedFeeds.length === 0) return;
      persistTastePatch({ onboardingComplete: true });
      heroEnteredAt = performance.now();
      renderOnboarding();
      await installRouteRestoreAfterBoot();
      if (!scopedBlogId) await loadActiveDeck();
      break;
    }
    case 'finish-following-setup': {
      if (state.followedFeedIds.length === 0) {
        renderStream();
        break;
      }
      followingPickerOpen = false;
      invalidateStreamCaches(['following']);
      await loadActiveDeck();
      break;
    }
    case 'dismiss-insecure-notice': {
      insecureNoticeDismissed = true;
      try {
        localStorage.setItem(INSECURE_NOTICE_KEY, '1');
      } catch {}
      document.querySelectorAll('.insecure-notice').forEach((el) => el.remove());
      break;
    }
    case 'switch-stream-mode': {
      const mode = trigger.getAttribute('data-mode');
      await switchStreamMode(mode);
      break;
    }
    case 'next-post':
      goNextPost();
      break;
    case 'prev-post':
      goPrevPost();
      break;
    case 'next-slide': {
      goNextSlide();
      break;
    }
    case 'prev-slide':
      goPrevSlide();
      break;
    case 'go-to-slide': {
      const card = currentCard();
      const idx = Number(trigger.getAttribute('data-slide-index'));
      if (!card || !Number.isFinite(idx)) break;
      const slides = getSlidesForCard(card, getCachedSlideLayout());
      const clamped = Math.max(0, Math.min(slides.length, idx));
      if (clamped === slideIndex) break;
      scrollToSlide(clamped);
      announce(slideAriaLabel(slides, clamped));
      break;
    }
    case 'open-reader': {
      const triggerId = trigger.getAttribute('data-article-id');
      const target = triggerId ? articleById.get(triggerId) : currentCard();
      if (!target) break;
      if (moreSheetArticleId) {
        moreSheetArticleId = null;
        renderSheet();
      }
      const hasResume = trigger.hasAttribute('data-resume-anchor');
      const slides = getSlidesForCard(target, getCachedSlideLayout());
      const handoff = slides.find((s) => s.kind === 'reader-handoff');
      openReaderFor(target, hasResume ? (handoff?.resumeAnchorId || 'resume-anchor') : null);
      break;
    }
    case 'close-reader':
      if (aaPopoverOpen) aaPopoverOpen = false;
      closeActiveModal();
      break;
    case 'toggle-aa':
      aaPopoverOpen = !aaPopoverOpen;
      patchAaPopoverInPlace();
      break;
    case 'set-reader-font': {
      const val = trigger.getAttribute('data-value');
      applyReaderTypographyPreservingScroll({ fontFamily: val });
      if (isTuneSurfaceOpen()) renderSheet();
      break;
    }
    case 'set-reader-size': {
      const val = trigger.getAttribute('data-value');
      applyReaderTypographyPreservingScroll({ fontSize: val });
      if (isTuneSurfaceOpen()) renderSheet();
      break;
    }
    case 'set-theme': {
      const val = trigger.getAttribute('data-value');
      persistTastePatch({ theme: val });
      if (aaPopoverOpen) patchAaPopoverInPlace();
      if (isTuneSurfaceOpen()) renderSheet();
      renderStream();
      break;
    }
    case 'toggle-like':
      toggleLike(trigger.getAttribute('data-article-id'));
      break;
    case 'toggle-save':
      toggleSave(trigger.getAttribute('data-article-id'));
      break;
    case 'follow-blog':
      await toggleFollowBlog(trigger.getAttribute('data-blog-id'));
      break;
    case 'mute-blog':
      await toggleMuteBlog(trigger.getAttribute('data-blog-id'));
      break;
    case 'less-like-this':
      lessLikeThis(currentCard());
      break;
    case 'open-more-sheet': {
      const articleId = trigger.getAttribute('data-article-id') || currentCard()?.id;
      if (!articleId) return;
      captureFocusForModal();
      pushOrReplaceUiLayer('more');
      moreSheetArticleId = articleId;
      renderSheet();
      syncBackgroundInert();
      focusInsideModal(sheetMount);
      break;
    }
    case 'close-more-sheet':
      closeActiveModal();
      break;
    case 'more-less-like-this': {
      const art = articleById.get(moreSheetArticleId) || currentCard();
      moreSheetArticleId = null;
      renderSheet();
      syncBackgroundInert();
      popOverlayHistoryLayer();
      lessLikeThis(art);
      restoreFocusAfterModal();
      break;
    }
    case 'more-mute-blog': {
      const bId = trigger.getAttribute('data-blog-id');
      moreSheetArticleId = null;
      renderSheet();
      syncBackgroundInert();
      popOverlayHistoryLayer();
      await toggleMuteBlog(bId);
      restoreFocusAfterModal();
      break;
    }
    case 'more-follow-blog': {
      const bId = trigger.getAttribute('data-blog-id');
      moreSheetArticleId = null;
      renderSheet();
      syncBackgroundInert();
      popOverlayHistoryLayer();
      await toggleFollowBlog(bId);
      restoreFocusAfterModal();
      break;
    }
    case 'more-track-original': {
      const art = articleById.get(moreSheetArticleId) || currentCard();
      emitSignalOnce(art, 'open-original');
      moreSheetArticleId = null;
      renderSheet();
      syncBackgroundInert();
      popOverlayHistoryLayer();
      restoreFocusAfterModal();
      break;
    }
    case 'track-original': {
      const card = readerState ? articleById.get(readerState.articleId) : currentCard();
      emitSignalOnce(card, 'open-original');
      break;
    }
    case 'enter-blog-stream': {
      const bId = trigger.getAttribute('data-blog-id');
      const activeArtId = readerState?.articleId || currentCard()?.id || null;
      await enterBlogStream(bId, { avoidArticleId: activeArtId });
      break;
    }
    case 'exit-blog-stream':
      await exitBlogStream();
      break;
    case 'open-next-in-reader': {
      const nextArt = articleById.get(trigger.getAttribute('data-article-id'));
      if (nextArt) openReaderFor(nextArt, null);
      break;
    }
    case 'open-next-article-in-reader':
      openAdjacentArticleInReader(1);
      break;
    case 'jump-reader-heading': {
      const anchorId = trigger.getAttribute('data-anchor-id');
      const target = anchorId ? document.getElementById(anchorId) : null;
      const scroller = document.getElementById('reader-scroll');
      if (target && scroller) {
        target.setAttribute('tabindex', '-1');
        const top =
          target.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top +
          scroller.scrollTop -
          16;
        scroller.scrollTo({ top: Math.max(0, top), behavior: scrollBehavior() });
        target.focus({ preventScroll: true });
        updateReaderScrollState();
      }
      break;
    }
    case 'toggle-reader-more': {
      if (aaPopoverOpen) {
        aaPopoverOpen = false;
        patchAaPopoverInPlace();
      }
      readerMoreOpen = !readerMoreOpen;
      patchReaderMorePopover();
      if (readerMoreOpen) {
        requestAnimationFrame(() => {
          const firstItem = readerMount.querySelector('.reader-action-popover button');
          if (firstItem instanceof HTMLElement) firstItem.focus({ preventScroll: true });
        });
      }
      break;
    }
    case 'open-reader-image':
      openReaderLightbox(trigger);
      break;
    case 'close-lightbox':
      closeReaderLightbox();
      break;
    case 'copy-link': {
      const article = readerState ? articleById.get(readerState.articleId) : currentCard();
      if (!article) break;
      const ok = await copyTextToClipboard(readerArticleUrl(article));
      showToast(ok ? 'Link copied' : 'Could not copy link');
      break;
    }
    case 'share-article': {
      const article = readerState ? articleById.get(readerState.articleId) : currentCard();
      if (!article) break;
      const url = readerArticleUrl(article);
      if (typeof navigator.share === 'function') {
        try {
          await navigator.share({ title: article.title || 'Riffle article', url });
        } catch (err) {
          if (err?.name !== 'AbortError') {
            const ok = await copyTextToClipboard(url);
            showToast(ok ? 'Link copied' : 'Could not share article');
          }
        }
      } else {
        const ok = await copyTextToClipboard(url);
        showToast(ok ? 'Link copied' : 'Could not share article');
      }
      break;
    }
    case 'print-article':
      window.print();
      break;
    case 'jump-post': {
      const idx = Number(trigger.getAttribute('data-post-index'));
      if (!Number.isInteger(idx) || idx < 0 || idx >= deck.length || idx === postIndex) break;
      const direction = idx > postIndex ? 'post-next' : 'post-prev';
      postIndex = idx;
      slideIndex = 0;
      heroEnteredAt = performance.now();
      heroDwellPausedAt = null;
      pendingAnim = direction;
      saveCurrentStreamToCache();
      renderStream();
      const next = currentCard();
      if (next) announce(`Post ${postIndex + 1} of ${deck.length}: ${next.title}`);
      break;
    }
    case 'open-search':
      openSearchSheet();
      break;
    case 'open-browse':
      openBrowseHub();
      break;
    case 'retry-deck':
      await loadActiveDeck();
      break;
    case 'close-browse':
      closeActiveModal();
      break;
    case 'set-browse-topic':
      browseTopic = trigger.getAttribute('data-topic-id') || 'all';
      patchHubDynamic();
      break;
    case 'retry-browse':
      loadBrowseFeeds({ refresh: true });
      break;
    case 'retry-discovery':
      loadDiscoveryData();
      break;
    case 'retry-hub-readers':
      loadHubReaders({ refresh: true });
      break;
    case 'open-add-blog':
      openSettingsPage('feeds');
      break;
    case 'open-summary-article':
      await openSummaryArticle(trigger.getAttribute('data-article-id'), {
        feedId: trigger.getAttribute('data-blog-id') || null
      });
      break;
    case 'open-pack':
      openPackPage(trigger.getAttribute('data-pack-id'));
      break;
    case 'retry-pack':
      if (packId) loadPackData(packId);
      break;
    case 'back-to-browse':
      if (packId || discoveryDeckOpen) leaveDiscoverySubroute();
      else openBrowseHub({ replaceHistory: true });
      break;
    case 'follow-pack':
      await handleFollowPack(trigger.getAttribute('data-pack-id'));
      break;
    case 'open-discovery-deck':
      openDiscoveryDeckPage();
      break;
    case 'toggle-deck-control':
      toggleDiscoveryDeckControl(trigger.getAttribute('data-control'));
      break;
    case 'deck-follow':
      await deckFollowCurrent();
      break;
    case 'deck-dismiss':
      await deckDismissCurrent();
      break;
    case 'deck-jump':
      deckJumpTo(Number(trigger.getAttribute('data-index')));
      break;
    case 'refresh-deck':
      loadDiscoveryDeck();
      break;
    case 'reset-deck-controls':
      resetDiscoveryDeckControls();
      break;
    case 'open-reader-profile': {
      const username = trigger.getAttribute('data-username') || '';
      e.preventDefault();
      if (!username) break;
      if (String(authState.user?.username || '') === username) openProfilePage();
      else await openPublicProfile(username);
      break;
    }
    case 'close-search':
      closeActiveModal();
      break;
    case 'open-search-result':
      openSearchResult(trigger.getAttribute('data-article-id'));
      break;
    case 'load-more-search':
      await runSearch(searchQuery, { append: true });
      break;
    case 'load-more-search-blogs':
      await loadMoreSearchBlogs();
      break;
    case 'open-creator-profile':
      await openCreatorProfile(trigger.getAttribute('data-blog-id'));
      break;
    case 'retry-creator-profile':
      if (creatorFeedId) {
        const targetId = creatorFeedId;
        const tab = creatorTab;
        clearCreatorProfileState();
        renderSheet();
        await openCreatorProfile(targetId, { replaceHistory: true, initialTab: tab });
      }
      break;
    case 'set-creator-tab': {
      const next = trigger.getAttribute('data-value');
      if (['latest', 'archive', 'about', 'related'].includes(next)) {
        creatorTab = next;
        renderSheet();
        const body = sheetMount.querySelector('.creator-profile-body');
        if (body) body.scrollTop = 0;
      }
      break;
    }
    case 'read-creator-latest': {
      const articleId = trigger.getAttribute('data-article-id') || creatorArchive[0]?.id;
      if (!articleId) {
        showToast('No posts indexed from this blog yet');
        break;
      }
      const article = articleById.get(articleId);
      if (!article) {
        showToast('Could not open article');
        break;
      }
      const origin = captureReaderOrigin();
      clearCreatorProfileState();
      renderSheet();
      openReaderFor(article, null, { origin });
      break;
    }
    case 'close-creator':
      closeActiveModal();
      break;
    case 'load-more-creator-archive':
      await loadMoreCreatorArchive();
      break;
    case 'open-creator-article': {
      const articleId = trigger.getAttribute('data-article-id');
      const article = articleById.get(articleId);
      if (!article) break;
      const origin = captureReaderOrigin();
      clearCreatorProfileState();
      renderSheet();
      openReaderFor(article, null, { origin });
      break;
    }
    case 'open-more-blog':
      openMoreBlogSheet(trigger.getAttribute('data-blog-id'));
      break;
    case 'close-more-blog':
      closeActiveModal();
      break;
    case 'retry-more-blog':
      if (moreBlogId) loadMoreBlogData(moreBlogId);
      break;
    case 'more-blog-browse': {
      const blogId = trigger.getAttribute('data-blog-id') || moreBlogId;
      if (blogId) await openCreatorProfile(blogId, { initialTab: 'archive' });
      break;
    }
    case 'more-blog-article': {
      const articleId = trigger.getAttribute('data-article-id');
      const article = articleById.get(articleId);
      if (!article) {
        showToast('Could not open article');
        break;
      }
      clearMoreBlogState();
      renderSheet();
      openReaderFor(article, null);
      break;
    }
    case 'open-saved':
      openSavedPage('articles');
      break;
    case 'close-saved':
      closeActiveModal();
      break;
    case 'set-saved-filter':
      savedFilter = trigger.getAttribute('data-value') || 'all';
      refreshSavedShelf();
      break;
    case 'set-saved-view': {
      const next = trigger.getAttribute('data-value');
      savedView = ['articles', 'highlights', 'liked', 'continue', 'history'].includes(next)
        ? next
        : 'articles';
      savedQuery = '';
      updateLayerUrl(savedViewRoute(savedView));
      renderSheet();
      if (savedView === 'highlights') refreshHighlightsShelf();
      else if (savedView === 'liked') refreshLikedShelf();
      else if (savedView === 'continue') refreshContinueShelf();
      else if (savedView === 'history') refreshHistoryShelf();
      else refreshSavedShelf();
      break;
    }
    case 'clear-history': {
      if (
        typeof window !== 'undefined' &&
        typeof window.confirm === 'function' &&
        !window.confirm('Clear your viewing history? This cannot be undone.')
      ) {
        break;
      }
      if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
      try {
        await clearHistory();
        try {
          localStorage.removeItem(READER_POSITIONS_KEY);
        } catch {}
        historyItemsList = [];
        savedQuery = '';
        renderSheet();
        showToast('History cleared');
      } catch {
        if (trigger instanceof HTMLButtonElement) trigger.disabled = false;
        showToast('Could not clear history');
      }
      break;
    }
    case 'open-continue-article': {
      const articleId = trigger.getAttribute('data-article-id');
      if (!articleId) break;
      let article = articleById.get(articleId);
      if (!article || !article.readerHtml) {
        try {
          const full = await getArticle(articleId);
          if (full) {
            registerArticle(full);
            article = articleById.get(articleId);
          }
        } catch {
          showToast('Could not open article');
          break;
        }
      }
      if (!article) break;
      const origin = captureReaderOrigin();
      closeSheetSurfacesForReader();
      renderSheet();
      openReaderFor(article, null, { origin });
      break;
    }
    case 'save-highlight-selection': {
      if (highlightSaving || !pendingHighlightSelection || !readerState) break;
      const selection = pendingHighlightSelection;
      if (selection.articleId !== readerState.articleId) break;
      highlightSaving = true;
      if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
      try {
        const res = await createHighlight({
          articleId: selection.articleId,
          quote: selection.quote,
          prefix: selection.prefix,
          suffix: selection.suffix,
          blockId: selection.blockId || ''
        });
        const hl = res?.highlight;
        if (readerState?.articleId === selection.articleId && hl) {
          readerHighlights = [hl, ...readerHighlights.filter((item) => item.id !== hl.id)];
          markArticleSavedLocally(selection.articleId);
          patchReaderHighlights();
          applyReaderHighlights();
          showToast('Highlight saved · Article kept in Saved');
        }
        pendingHighlightSelection = null;
        window.getSelection?.()?.removeAllRanges?.();
        hideHighlightSelectionBar();
      } catch (err) {
        if ((!err?.status || err.status >= 500) && readerState?.articleId === selection.articleId) {
          const pending = queuePendingHighlight(selection);
          readerHighlights = [pendingToHighlight(pending), ...readerHighlights];
          markArticleSavedLocally(selection.articleId);
          patchReaderHighlights();
          applyReaderHighlights();
          showToast('Saved offline · will sync when back online');
          pendingHighlightSelection = null;
          window.getSelection?.()?.removeAllRanges?.();
          hideHighlightSelectionBar();
        } else {
          showToast(err?.status === 401 ? 'Sign in to save highlights' : 'Could not save highlight');
        }
      } finally {
        highlightSaving = false;
        if (trigger instanceof HTMLButtonElement) trigger.disabled = false;
      }
      break;
    }
    case 'edit-highlight-note': {
      const id = trigger.getAttribute('data-highlight-id');
      if (!id) break;
      readerNoteEditingId = id;
      patchReaderHighlights();
      requestAnimationFrame(() => {
        const input = document.getElementById('reader-note-input');
        if (input instanceof HTMLTextAreaElement) {
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
          input.scrollIntoView({ block: 'nearest', behavior: scrollBehavior() });
        }
      });
      break;
    }
    case 'cancel-highlight-note':
      readerNoteEditingId = null;
      patchReaderHighlights();
      break;
    case 'save-highlight-note': {
      const highlightId = trigger.getAttribute('data-highlight-id');
      const input = document.getElementById('reader-note-input');
      if (!highlightId || !(input instanceof HTMLTextAreaElement) || highlightNoteSaving) break;
      if (highlightId.startsWith('pending-')) {
        const note = input.value.trim();
        const pending = loadPendingHighlights().map((item) =>
          item.tempId === highlightId ? { ...item, note } : item
        );
        savePendingHighlights(pending);
        const patchPending = (item) => (item.id === highlightId ? { ...item, note } : item);
        readerHighlights = readerHighlights.map(patchPending);
        savedHighlights = savedHighlights.map(patchPending);
        readerNoteEditingId = null;
        patchReaderHighlights();
        patchHighlightShelfUi();
        showToast(note ? 'Note saved offline' : 'Note cleared offline');
        break;
      }
      highlightNoteSaving = true;
      if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
      try {
        const res = await updateHighlight(highlightId, { note: input.value.trim() });
        const updated = res?.highlight;
        if (updated) {
          readerHighlights = readerHighlights.map((item) =>
            item.id === highlightId ? { ...item, ...updated } : item
          );
          savedHighlights = savedHighlights.map((item) =>
            item.id === highlightId ? { ...item, ...updated } : item
          );
        }
        readerNoteEditingId = null;
        patchReaderHighlights();
        patchHighlightShelfUi();
        showToast(updated?.note ? 'Note saved' : 'Note cleared');
      } catch {
        if (trigger instanceof HTMLButtonElement) trigger.disabled = false;
        showToast('Could not save note');
      } finally {
        highlightNoteSaving = false;
      }
      break;
    }
    case 'delete-reader-highlight': {
      const highlightId = trigger.getAttribute('data-highlight-id');
      if (!highlightId) break;
      if (highlightId.startsWith('pending-')) {
        const pendingItem = loadPendingHighlights().find((item) => item.tempId === highlightId);
        const pending = loadPendingHighlights().filter((item) => item.tempId !== highlightId);
        savePendingHighlights(pending);
        if (readerNoteEditingId === highlightId) readerNoteEditingId = null;
        readerHighlights = readerHighlights.filter((item) => item.id !== highlightId);
        savedHighlights = savedHighlights.filter((item) => item.id !== highlightId);
        patchReaderHighlights();
        applyReaderHighlights();
        patchHighlightShelfUi();
        showToast('Queued highlight removed', {
          undoLabel: pendingItem ? 'Undo' : null,
          onUndo: () => restorePendingHighlight(pendingItem)
        });
        break;
      }
      const removed =
        readerHighlights.find((item) => item.id === highlightId) ||
        savedHighlights.find((item) => item.id === highlightId) ||
        null;
      if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
      try {
        await deleteHighlight(highlightId);
        if (readerNoteEditingId === highlightId) readerNoteEditingId = null;
        readerHighlights = readerHighlights.filter((item) => item.id !== highlightId);
        savedHighlights = savedHighlights.filter((item) => item.id !== highlightId);
        patchReaderHighlights();
        applyReaderHighlights();
        showToast('Highlight removed', {
          undoLabel: removed ? 'Undo' : null,
          onUndo: () => restoreDeletedHighlight(removed)
        });
      } catch {
        if (trigger instanceof HTMLButtonElement) trigger.disabled = false;
        showToast('Could not remove highlight');
      }
      break;
    }
    case 'delete-highlight': {
      const highlightId = trigger.getAttribute('data-highlight-id');
      if (!highlightId) break;
      if (highlightId.startsWith('pending-')) {
        const pendingItem = loadPendingHighlights().find((item) => item.tempId === highlightId);
        const pending = loadPendingHighlights().filter((item) => item.tempId !== highlightId);
        savePendingHighlights(pending);
        if (readerNoteEditingId === highlightId) readerNoteEditingId = null;
        savedHighlights = savedHighlights.filter((item) => item.id !== highlightId);
        readerHighlights = readerHighlights.filter((item) => item.id !== highlightId);
        if (profileOpen) renderSheetForShelfRefresh({ profile: true });
        else if (savedShelfOpen) patchSavedResultsAndCount();
        if (readerState) {
          patchReaderHighlights();
          applyReaderHighlights();
        }
        showToast('Queued highlight removed', {
          undoLabel: pendingItem ? 'Undo' : null,
          onUndo: () => restorePendingHighlight(pendingItem)
        });
        break;
      }
      const removed =
        savedHighlights.find((item) => item.id === highlightId) ||
        readerHighlights.find((item) => item.id === highlightId) ||
        null;
      if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
      try {
        await deleteHighlight(highlightId);
        savedHighlights = savedHighlights.filter((item) => item.id !== highlightId);
        readerHighlights = readerHighlights.filter((item) => item.id !== highlightId);
        if (savedShelfOpen) patchSavedResultsAndCount();
        if (readerState) {
          patchReaderHighlights();
          applyReaderHighlights();
        }
        showToast('Highlight removed', {
          undoLabel: removed ? 'Undo' : null,
          onUndo: () => restoreDeletedHighlight(removed)
        });
      } catch {
        if (trigger instanceof HTMLButtonElement) trigger.disabled = false;
        showToast('Could not remove highlight');
      }
      break;
    }
    case 'open-highlight-article': {
      const articleId = trigger.getAttribute('data-article-id');
      if (!articleId) break;
      let art = articleById.get(articleId);
      if (!art || !art.readerHtml) {
        try {
          const full = await getArticle(articleId);
          if (full) {
            registerArticle(full);
            art = articleById.get(articleId);
          }
        } catch {
          showToast('Could not open article');
          break;
        }
      }
      if (!art) break;
      const origin = captureReaderOrigin();
      closeSheetSurfacesForReader();
      renderSheet();
      openReaderFor(art, null, { origin });
      break;
    }
    case 'open-article-from-saved': {
      const art = articleById.get(trigger.getAttribute('data-article-id'));
      const origin = captureReaderOrigin();
      closeSheetSurfacesForReader();
      renderSheet();
      openReaderFor(art, null, { origin });
      break;
    }
    case 'reload-app':
      window.location.reload();
      break;
    case 'open-tune':
      openTuneDrawer();
      break;
    case 'open-topics': {
      openTuneDrawer();
      requestAnimationFrame(() => {
        const box = document.getElementById('tune-topics-box');
        if (!box) return;
        box.scrollIntoView({ block: 'center', behavior: scrollBehavior() });
        const chip = box.querySelector('.topic-chip');
        if (chip instanceof HTMLElement) chip.focus({ preventScroll: true });
      });
      break;
    }
    case 'open-account':
      openAccountSheet();
      break;
    case 'close-account':
      closeActiveModal();
      break;
    case 'open-account-settings':
      openSettingsPage('account');
      break;
    case 'open-settings':
      openSettingsPage(trigger.getAttribute('data-section') || 'reading');
      break;
    case 'close-settings':
      closeActiveModal();
      break;
    case 'set-settings-section': {
      const section = trigger.getAttribute('data-section');
      if (SETTINGS_SECTIONS.some(([id]) => id === section)) {
        settingsSection = section;
        renderSheet();
        const body = sheetMount.querySelector('.settings-body');
        if (body) body.scrollTop = 0;
      }
      break;
    }
    case 'toggle-show-card-meta': {
      const next = state.readerPrefs.showCardMeta === false;
      persistTastePatch({ readerPrefs: { ...state.readerPrefs, showCardMeta: next } });
      renderSheet();
      renderStream();
      break;
    }
    case 'toggle-reduce-motion': {
      const next = !state.readerPrefs.reduceMotion;
      persistTastePatch({ readerPrefs: { ...state.readerPrefs, reduceMotion: next } });
      if (isTuneSurfaceOpen()) renderSheet();
      break;
    }
    case 'open-profile':
      openProfilePage();
      break;
    case 'close-profile':
      closeActiveModal();
      break;
    case 'open-profile-edit':
      profileEditing = true;
      renderSheet();
      requestAnimationFrame(() => {
        const input = document.getElementById('profile-display-name');
        if (input instanceof HTMLInputElement) input.focus({ preventScroll: true });
      });
      break;
    case 'cancel-profile-edit':
      profileEditing = false;
      renderSheet();
      break;
    case 'share-profile':
      await handleShareProfile();
      break;
    case 'copy-profile-share-url': {
      const user = authState.user || {};
      const url =
        profileShareUrl || `${location.origin}/u/${encodeURIComponent(String(user.username || ''))}`;
      const ok = await copyTextToClipboard(url);
      if (ok) {
        profileShareUrl = '';
        renderSheet();
        const shareBtn = sheetMount.querySelector('[data-action="share-profile"]');
        if (shareBtn instanceof HTMLElement) shareBtn.focus({ preventScroll: true });
        showToast('Profile link copied');
      } else {
        const input = document.getElementById('profile-share-url');
        if (input instanceof HTMLInputElement) {
          input.focus({ preventScroll: true });
          input.select();
        }
        showToast('Could not copy — select the link to copy');
      }
      break;
    }
    case 'view-public-profile': {
      const user = authState.user || {};
      if (!user.username) break;
      if (!user.publicProfile) {
        showToast('Your profile is private. Turn on Public profile in Edit profile to share it.');
        break;
      }
      await openPublicProfile(user.username);
      break;
    }
    case 'set-profile-tab': {
      const next = trigger.getAttribute('data-value');
      if (PROFILE_TABS.some(([id]) => id === next)) {
        profileTab = next;
        renderSheet();
      }
      break;
    }
    case 'profile-bottom-nav': {
      const target = trigger.getAttribute('data-target');
      if (target === 'profile') {
        if (profileOpen) {
          const body = sheetMount.querySelector('.profile-body');
          if (body) body.scrollTo({ top: 0, behavior: scrollBehavior() });
          break;
        }
        openProfilePage();
        break;
      }
      if (target === 'browse') {
        if (browseOpen && !packId && !discoveryDeckOpen) {
          const body = sheetMount.querySelector('.discovery-body');
          if (body) body.scrollTo({ top: 0, behavior: scrollBehavior() });
          break;
        }
        if (packId || discoveryDeckOpen) {
          leaveDiscoverySubroute();
          break;
        }
        openBrowseHub({ replaceHistory: profileOpen || savedShelfOpen });
        break;
      }
      if (target === 'saved') {
        if (savedShelfOpen && savedView === 'articles') {
          const body = sheetMount.querySelector('.saved-page-body');
          if (body) body.scrollTo({ top: 0, behavior: scrollBehavior() });
          break;
        }
        openSavedPage('articles');
        break;
      }
      // Feed tab: clear sheet surfaces and return to the stream root.
      if (readerState) closeReaderState();
      if (savedShelfOpen) savedShelfOpen = false;
      if (accountOpen) accountOpen = false;
      if (searchOpen) {
        searchOpen = false;
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
        searchRequestToken += 1;
        searchLoading = false;
        searchLoadingMore = false;
      }
      if (creatorFeedId) clearCreatorProfileState();
      if (moreSheetArticleId) moreSheetArticleId = null;
      if (moreBlogId) clearMoreBlogState();
      if (tuneDrawerOpen || settingsOpen) closeTuneDrawerState();
      if (profileOpen) closeProfileState();
      if (publicProfileUsername) closePublicProfileState();
      clearDiscoveryPageState();
      renderSheet();
      syncBackgroundInert();
      try {
        history.replaceState({ riffleLayer: 'base' }, '', '/');
      } catch {}
      syncDocumentTitle();
      break;
    }
    case 'close-public-profile':
      closeActiveModal();
      break;
    case 'retry-public-profile': {
      const username = trigger.getAttribute('data-username') || publicProfileUsername;
      if (username) await loadPublicProfile(username);
      break;
    }
    case 'set-public-profile-tab': {
      const next = trigger.getAttribute('data-value');
      if (['saved', 'highlights', 'following'].includes(next)) {
        publicProfileTab = next;
        renderSheet();
      }
      break;
    }
    case 'toggle-follow-reader':
      await toggleFollowReader(trigger.getAttribute('data-username'));
      break;
    case 'open-public-saved-article':
      await openPublicSavedArticle(trigger.getAttribute('data-article-id'));
      break;
    case 'close-tune':
      closeActiveModal();
      break;
    case 'set-length-pref': {
      const val = trigger.getAttribute('data-value');
      const nextDials = { ...state.dials, lengthPreference: val };
      const card = currentCard();
      const restoreSlide = slideIndex;
      persistTastePatch({ dials: nextDials }, { localOnly: true });
      invalidateStreamCaches();
      sheetMount.querySelectorAll('[data-action="set-length-pref"]').forEach((btn) => {
        btn.setAttribute('aria-pressed', btn.getAttribute('data-value') === val ? 'true' : 'false');
      });
      try {
        await putTaste({ dials: nextDials });
      } catch {}
      await loadActiveDeck({
        restorePostId: card?.id || null,
        restoreSlide
      });
      break;
    }
    case 'logout':
    case 'logout-all': {
      if (
        action === 'logout-all' &&
        typeof window !== 'undefined' &&
        typeof window.confirm === 'function' &&
        !window.confirm('Sign out of Riffle on all devices?')
      ) {
        break;
      }
      try {
        if (action === 'logout-all') await logoutAllAccounts();
        else await logoutAccount();
      } catch {
        showToast('Could not sign out — server unreachable');
        break;
      }
      cacheAuthUser(null);
      writeLastUserId(null);
      authState.user = null;
      authView = 'login';
      await clearSessionLocalState();
      clearInMemorySessionState();
      window.location.reload();
      break;
    }
    case 'create-user':
      await handleCreateUser(trigger);
      break;
    case 'refresh-feeds':
      await startManualRefresh();
      break;
    case 'change-password':
      await handleChangePassword(trigger);
      break;
    case 'delete-user': {
      const userId = trigger.getAttribute('data-user-id');
      if (!userId) break;
      if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        const label = trigger.closest('.auth-admin-user-row')?.querySelector('span')?.textContent?.trim() || `account ${userId}`;
        if (!window.confirm(`Remove ${label} and their private feeds? This cannot be undone.`)) break;
      }
      if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
      try {
        await deleteUser(userId);
        showToast('Account removed');
        await refreshTuneUsers();
      } catch (err) {
        if (trigger instanceof HTMLButtonElement) trigger.disabled = false;
        showToast(err?.payload?.error || 'Could not remove account');
      }
      break;
    }
    case 'start-backfill': {
      await startBackfillForFeed(trigger.getAttribute('data-feed-id'), trigger);
      break;
    }
    case 'start-backfill-selected': {
      const select = document.getElementById('tune-admin-backfill-feed');
      const feedId = select instanceof HTMLSelectElement ? select.value : '';
      await startBackfillForFeed(feedId, trigger);
      break;
    }
    case 'discover-feed': {
      const urlInput = document.getElementById('add-feed-url');
      const titleInput = document.getElementById('add-feed-title');
      const errorEl = document.getElementById('add-feed-error');
      const statusEl = document.getElementById('add-feed-status');
      const siteUrl = urlInput instanceof HTMLInputElement ? urlInput.value.trim() : '';
      discoverCandidates = [];
      discoverCandidateIndex = 0;
      discoverSiteUrl = '';
      patchDiscoverCandidates();
      if (!siteUrl) {
        if (errorEl) {
          errorEl.textContent = 'Enter a site or feed URL first.';
          errorEl.hidden = false;
        }
        if (urlInput instanceof HTMLInputElement) urlInput.focus();
        break;
      }
      if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
      if (errorEl) errorEl.hidden = true;
      if (statusEl) statusEl.textContent = 'Looking for feeds…';
      try {
        const data = await discoverFeed(siteUrl);
        const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
        if (candidates.length === 0) {
          if (statusEl) statusEl.textContent = '';
          if (errorEl) {
            errorEl.textContent = 'No RSS, Atom, or JSON Feed link found on that page.';
            errorEl.hidden = false;
          }
        } else {
          discoverCandidates = candidates;
          discoverCandidateIndex = 0;
          discoverSiteUrl = typeof data?.url === 'string' ? data.url : '';
          const first = candidates[0];
          if (urlInput instanceof HTMLInputElement && first.feedUrl) urlInput.value = first.feedUrl;
          if (
            titleInput instanceof HTMLInputElement &&
            !titleInput.value.trim() &&
            first.title
          ) {
            titleInput.value = first.title;
          }
          patchDiscoverCandidates();
          const message =
            candidates.length === 1
              ? 'Feed found. Review and click Add feed.'
              : `Found ${candidates.length} feeds. Pick one, then click Add feed.`;
          if (statusEl) statusEl.textContent = message;
        }
      } catch (err) {
        if (statusEl) statusEl.textContent = '';
        const message = errorMessageForAction(err, 'Could not inspect that URL. Try again.');
        if (errorEl) {
          errorEl.textContent = message;
          errorEl.hidden = false;
        }
      } finally {
        if (trigger instanceof HTMLButtonElement) trigger.disabled = false;
      }
      break;
    }
    case 'choose-discover-candidate': {
      const index = Number(trigger.getAttribute('data-index'));
      const candidate = discoverCandidates[index];
      if (!candidate) break;
      discoverCandidateIndex = index;
      const urlInput = document.getElementById('add-feed-url');
      const titleInput = document.getElementById('add-feed-title');
      if (urlInput instanceof HTMLInputElement && candidate.feedUrl) {
        urlInput.value = candidate.feedUrl;
      }
      if (titleInput instanceof HTMLInputElement && candidate.title) {
        titleInput.value = candidate.title;
      }
      sheetMount.querySelectorAll('[data-action="choose-discover-candidate"]').forEach((btn) => {
        const selected = Number(btn.getAttribute('data-index')) === index;
        btn.classList.toggle('is-selected', selected);
        btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
      });
      const message = `Using ${candidate.title || candidate.feedUrl}. Review and click Add feed.`;
      const statusEl = document.getElementById('add-feed-status');
      if (statusEl) statusEl.textContent = message;
      break;
    }
    case 'add-feed': {
      const urlInput = document.getElementById('add-feed-url');
      const titleInput = document.getElementById('add-feed-title');
      const errorEl = document.getElementById('add-feed-error');
      const feedUrl = urlInput instanceof HTMLInputElement ? urlInput.value.trim() : '';
      const title = titleInput instanceof HTMLInputElement ? titleInput.value.trim() : '';
      const selectedTopics = Array.from(
        sheetMount.querySelectorAll('input[name="add-feed-topic"]:checked')
      ).map((input) => input.value);
      if (!feedUrl) {
        if (errorEl) {
          errorEl.textContent = 'Enter a feed URL first.';
          errorEl.hidden = false;
        }
        if (urlInput instanceof HTMLInputElement) urlInput.focus();
        break;
      }
      if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
      try {
        const res = await addFeed({
          feedUrl,
          title,
          topics: selectedTopics,
          siteUrl: discoverSiteUrl || ''
        });
        discoverCandidates = [];
        discoverCandidateIndex = 0;
        discoverSiteUrl = '';
        if (urlInput instanceof HTMLInputElement) urlInput.value = '';
        if (titleInput instanceof HTMLInputElement) titleInput.value = '';
        sheetMount
          .querySelectorAll('input[name="add-feed-topic"]')
          .forEach((input) => {
            if (input instanceof HTMLInputElement) input.checked = false;
          });
        patchDiscoverCandidates();
        showToast(`Added ${res?.feed?.title || 'feed'}`);
        await refreshTuneFeeds();
      } catch (err) {
        const message = errorMessageForAction(
          err,
          'Could not add feed. Check the URL and try again.'
        );
        if (errorEl) {
          errorEl.textContent = message;
          errorEl.hidden = false;
        }
        if (trigger instanceof HTMLButtonElement) trigger.disabled = false;
      }
      break;
    }
    case 'toggle-feed-pause': {
      const feedId = trigger.getAttribute('data-feed-id');
      const status = trigger.getAttribute('data-status') || 'active';
      if (!feedId) break;
      const nextStatus = status === 'paused' ? 'active' : 'paused';
      if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
      try {
        const res = await updateFeed(feedId, { status: nextStatus });
        const idx = tuneFeeds.findIndex((feed) => feed.id === feedId);
        if (idx >= 0 && res?.feed) {
          tuneFeeds[idx] = { ...tuneFeeds[idx], ...res.feed };
          registerBlog(tuneFeeds[idx]);
        }
        if (res?.feed) {
          tuneAllFeeds = tuneAllFeeds.map((feed) =>
            feed.id === feedId ? { ...feed, ...res.feed } : feed
          );
        }
        showToast(nextStatus === 'paused' ? 'Feed paused' : 'Feed resumed');
        if (isTuneSurfaceOpen()) renderSheet();
      } catch (err) {
        if (trigger instanceof HTMLButtonElement) trigger.disabled = false;
        const message = err?.payload?.error || 'Could not update feed.';
        showToast(message);
      }
      break;
    }
    case 'remove-feed': {
      const feedId = trigger.getAttribute('data-feed-id');
      if (!feedId) break;
      const feed = tuneFeeds.find((item) => item.id === feedId);
      if (
        typeof window !== 'undefined' &&
        typeof window.confirm === 'function' &&
        !window.confirm(
          `Remove ${feed?.title || 'this feed'}? Its posts and feed settings will be removed from your account.`
        )
      ) {
        break;
      }
      if (trigger instanceof HTMLButtonElement) trigger.disabled = true;
      try {
        await deleteFeed(feedId);
        tuneFeeds = tuneFeeds.filter((item) => item.id !== feedId);
        tuneAllFeeds = tuneAllFeeds.filter((item) => item.id !== feedId);
        backfillTrackedFeedIds.delete(feedId);
        if (feed) {
          state = normalizeTaste({
            ...state,
            importedFeeds: state.importedFeeds.filter((entry) => entry.feedUrl !== feed.feedUrl),
            followedFeedIds: state.followedFeedIds.filter((id) => id !== feedId),
            mutedFeedIds: state.mutedFeedIds.filter((id) => id !== feedId)
          });
          saveLocalTaste(state);
        }
        invalidateStreamCaches();
        showToast('Feed removed');
        if (isTuneSurfaceOpen()) renderSheet();
        const card = currentCard();
        loadActiveDeck({ restorePostId: card?.id || null, restoreSlide: slideIndex }).catch(() => {});
      } catch (err) {
        if (trigger instanceof HTMLButtonElement) trigger.disabled = false;
        const message = err?.payload?.error || 'Could not remove feed.';
        showToast(message);
      }
      break;
    }
    case 'import-opml':
      opmlFileInput.click();
      break;
    case 'close-backdrop':
      if (e.target === trigger) {
        closeActiveModal();
      }
      break;
    default:
      break;
  }
});

toastRegion.addEventListener('click', (e) => {
  const undoBtn = e.target.closest('[data-action="toast-undo"]');
  if (undoBtn && undoHandler) {
    const fn = undoHandler;
    undoHandler = null;
    clearTimeout(toastTimer);
    toastRegion.innerHTML = '';
    fn();
  }
});

sheetMount.addEventListener('focusin', (e) => {
  if (e.target instanceof HTMLInputElement && e.target.id === 'profile-share-url') {
    e.target.select();
  }
});

sheetMount.addEventListener('input', (e) => {
  const target = e.target;
  if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement)) return;
  if (target.id === 'search-input') {
    searchQuery = target.value;
    scheduleSearch();
    return;
  }
  if (target.id === 'saved-search') {
    savedQuery = target.value;
    patchSavedResultsAndCount();
    return;
  }
  if (target.id === 'profile-search') {
    savedQuery = target.value;
    patchProfileResults();
    return;
  }
  if (target.id === 'browse-search') {
    browseQuery = target.value;
    patchHubDynamic();
    return;
  }
  if (
    target.id === 'profile-display-name' ||
    target.id === 'profile-bio' ||
    target.id === 'profile-website'
  ) {
    updateProfileEditPreview();
    return;
  }
  if (target.id === 'add-feed-url') {
    discoverSiteUrl = '';
  }
});

sheetMount.addEventListener('change', (e) => {
  if (e.target instanceof HTMLSelectElement && e.target.id === 'tune-admin-backfill-feed') {
    const feedId = e.target.value;
    patchBackfillStatuses();
    if (feedId) {
      backfillTrackedFeedIds.add(feedId);
      refreshBackfillRuns([feedId]).catch(() => {});
    }
  }
  if (
    e.target instanceof HTMLInputElement &&
    [
      'profile-public',
      'profile-show-saved',
      'profile-show-highlights',
      'profile-show-following'
    ].includes(e.target.id)
  ) {
    updateProfileEditPreview();
  }
});

sheetMount.addEventListener('submit', (e) => {
  const form = e.target instanceof Element ? e.target.closest('form[data-account-form]') : null;
  if (!form) return;
  e.preventDefault();
  const submit = form.querySelector('button[type="submit"]');
  if (!(submit instanceof HTMLButtonElement) || submit.disabled) return;
  if (form.getAttribute('data-account-form') === 'change-password') {
    handleChangePassword(submit);
  } else if (form.getAttribute('data-account-form') === 'create-user') {
    handleCreateUser(submit);
  } else if (form.getAttribute('data-account-form') === 'profile') {
    handleProfileSave(form, submit);
  }
});

window.addEventListener('keydown', (e) => {
  const isSearchShortcut =
    (e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'k' || e.key === 'K');
  if (!isSearchShortcut) return;
  if (!isAuthenticatedStreamActive()) return;
  if (searchOpen) {
    e.preventDefault();
    closeActiveModal();
    return;
  }
  if (isModalOpen()) return;
  e.preventDefault();
  openSearchSheet();
});

window.addEventListener('keydown', (e) => {
  if (!discoveryDeckOpen || e.metaKey || e.ctrlKey || e.altKey) return;
  if (
    e.target instanceof Element &&
    e.target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
  ) {
    return;
  }
  const key = e.key.toLowerCase();
  if (key === 'f') {
    e.preventDefault();
    deckFollowCurrent();
  } else if (key === 'n') {
    e.preventDefault();
    deckDismissCurrent();
  } else if (e.key === 'Enter') {
    if (e.target instanceof Element && e.target.closest('button, a, summary')) return;
    e.preventDefault();
    deckOpenCurrentBlog();
  }
});

opmlFileInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    if (file.size > 2 * 1024 * 1024) {
      showToast('OPML file too large (max 2 MB)');
      return;
    }
    const xml = await file.text();
    const res = await importOpml(xml);
    const importedCount = Number(res?.importedCount ?? res?.added ?? res?.feeds?.length ?? 0);
    const skippedCount = Number(res?.skippedCount ?? 0);
    const skipped = Array.isArray(res?.skipped) ? res.skipped : [];
    if (Array.isArray(res?.blogs)) res.blogs.forEach(registerBlog);
    if (Array.isArray(res?.feeds)) {
      persistTastePatch({ importedFeeds: res.feeds }, { localOnly: true });
    }
    invalidateStreamCaches();
    const reasonLabels = {
      already_exists: 'already saved',
      duplicate: 'duplicate',
      unsafe_url: 'unsafe URL',
      conflict: 'conflict'
    };
    const reasonCounts = new Map();
    skipped.forEach((entry) => {
      const label = reasonLabels[entry?.reason] || 'skipped';
      reasonCounts.set(label, (reasonCounts.get(label) || 0) + 1);
    });
    const reasonText = Array.from(reasonCounts.entries())
      .map(([label, count]) => `${count} ${label}`)
      .join(', ');
    let message;
    if (importedCount > 0) {
      message = `Imported ${countLabel(importedCount, 'feed')} from OPML`;
      if (skippedCount > 0) {
        message += ` · skipped ${skippedCount}${reasonText ? ` (${reasonText})` : ''}`;
      }
    } else if (skippedCount > 0) {
      message = `No new feeds imported · skipped ${skippedCount}${reasonText ? ` (${reasonText})` : ''}`;
    } else {
      message = 'No new feeds imported';
    }
    showToast(message);
    if (!state.onboardingComplete) {
      const boot = await getBootstrap().catch(() => null);
      if (boot) ingestBootstrapPayload(boot);
      renderOnboarding();
    } else {
      await loadActiveDeck();
      if (isTuneSurfaceOpen()) await refreshTuneFeeds();
      if (browseOpen) {
        loadBrowseFeeds({ refresh: true });
        loadDiscoveryData();
      }
    }
  } catch (err) {
    const message = errorMessageForAction(err, 'Could not import that OPML file.');
    showToast(message);
  } finally {
    e.target.value = '';
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) pauseDwell();
  else if (!isModalOpen()) resumeDwell();
});

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    measuredSlideBudget = null;
    measuredSlideWidth = null;
    measuredSlideBudgetKey = '';
    slideCache.clear();
    if (isAuthenticatedStreamActive() && !isModalOpen()) {
      renderStream();
    }
  }, 150);
});

if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', syncSearchViewportHeight);
  window.visualViewport.addEventListener('scroll', syncSearchViewportHeight);
}

let slideRailDragging = false;

function seekFromSlideRail(clientX, rail) {
  if (!rail) return;
  const card = currentCard();
  if (!card) return;
  const rect = rail.getBoundingClientRect();
  if (rect.width <= 0) return;
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const slides = getSlidesForCard(card, getCachedSlideLayout());
  const target = Math.round(ratio * slides.length);
  if (target === slideIndex) return;
  scrollToSlide(target);
  announce(slideAriaLabel(slides, target));
}

appEl.addEventListener('pointerdown', (e) => {
  const rail = e.target.closest?.('[data-slide-rail]');
  if (!rail) return;
  e.preventDefault();
  slideRailDragging = true;
  try {
    rail.setPointerCapture?.(e.pointerId);
  } catch {}
  seekFromSlideRail(e.clientX, rail);
});

appEl.addEventListener('pointermove', (e) => {
  if (!slideRailDragging) return;
  const rail = document.querySelector('#card-stage [data-slide-rail]');
  if (rail) seekFromSlideRail(e.clientX, rail);
});

document.addEventListener('pointerup', () => {
  slideRailDragging = false;
});

document.addEventListener('pointercancel', () => {
  slideRailDragging = false;
});

appEl.addEventListener('keydown', (e) => {
  if (
    (e.key === 'Enter' || e.key === ' ') &&
    e.target instanceof Element &&
    e.target.matches('img[data-action="open-reader-image"]')
  ) {
    e.preventDefault();
    openReaderLightbox(e.target);
    return;
  }
  const rail = e.target.closest?.('[data-slide-rail]');
  if (!rail) return;
  const card = currentCard();
  if (!card) return;
  const slides = getSlidesForCard(card, getCachedSlideLayout());
  const maxIdx = slides.length;
  let target = null;
  if (e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'PageDown') {
    target = Math.min(maxIdx, slideIndex + 1);
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown' || e.key === 'PageUp') {
    target = Math.max(0, slideIndex - 1);
  } else if (e.key === 'Home') {
    target = 0;
  } else if (e.key === 'End') {
    target = maxIdx;
  }
  if (target === null) return;
  e.preventDefault();
  e.stopPropagation();
  if (target !== slideIndex) {
    scrollToSlide(target);
    announce(slideAriaLabel(slides, target));
  }
});

document.addEventListener('click', (e) => {
  const skip = e.target.closest?.('.skip-link');
  if (!skip) return;
  const hash = skip.getAttribute('href') || '';
  const target = hash.startsWith('#') ? document.getElementById(hash.slice(1)) : null;
  if (!target) return;
  e.preventDefault();
  if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true });
  if (typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
  }
});

function handleUnauthorized() {
  stopSessionTimers();
  cacheAuthUser(null);
  authState.user = null;
  authState.checked = true;
  if (authView === 'login') {
    syncBackgroundInert();
    return;
  }
  authError = 'Your session expired. Please sign in again.';
  renderAuthScreen('login');
  syncBackgroundInert();
}

window.addEventListener('riffle:unauthorized', handleUnauthorized);

let authStorageSyncBusy = false;
window.addEventListener('storage', (event) => {
  if (authStorageSyncBusy) return;
  if (event.key !== null && event.key !== LAST_USER_ID_KEY && event.key !== AUTH_USER_CACHE_KEY) {
    return;
  }
  const currentId = String(authState.user?.id || '');
  if (!currentId) return;
  let nextId = '';
  try {
    nextId = readLastUserId() || String(readCachedAuthUser()?.id || '');
  } catch {}
  if (nextId === currentId) return;
  authStorageSyncBusy = true;
  try {
    // Another tab logged out or switched accounts: drop live in-memory state
    // without touching the shared localStorage the other tab may have re-keyed.
    clearInMemorySessionState();
    authState.user = null;
    authState.checked = true;
    authView = 'login';
    authError = nextId
      ? 'Account changed in another tab. Sign in again to continue.'
      : 'Signed out in another tab.';
    renderAuthScreen('login');
    syncBackgroundInert();
  } finally {
    authStorageSyncBusy = false;
  }
});

onboardingMount.addEventListener('submit', handleAuthSubmit);

attachGestures({
  getStageEl: () => document.getElementById('card-stage'),
  getSlideBodyEl: () => document.getElementById('card-slides-track'),
  getSlidesTrackEl: () => document.getElementById('card-slides-track'),
  isStreamActive: () => isAuthenticatedStreamActive(),
  isModalOpen,
  isAtFirstPost: () => postIndex === 0,
  isAtFirstSlide: () => slideIndex === 0,
  isAtLastSlide: () => {
    if (isStarterFollowVisible() || isOnBlogrollCard()) return true;
    const card = currentCard();
    return card ? slideIndex >= totalSlidesFor(card) - 1 : true;
  },
  onNextPost: () => goNextPost(),
  onPrevPost: () => goPrevPost(),
  onNextSlide: () => goNextSlide(),
  onPrevSlide: () => goPrevSlide(),
  onSnapToSlide: (idx) => scrollToSlide(idx),
  onSwipePastEnd: () => {
    if (isStarterFollowVisible() || isOnBlogrollCard()) return;
    const card = currentCard();
    if (scopedBlogId) {
      goNextPost();
    } else if (card) {
      enterBlogStream(card.feedId, { avoidArticleId: card.id });
    }
  },
  onSwipeRightAtStart: () => {
    if (scopedBlogId) {
      exitBlogStream();
    }
  },
  onDoubleTapLike: () => triggerDoubleTapLike(),
  onOpenReader: () => {
    const card = currentCard();
    if (card) openReaderFor(card, null);
  },
  onCloseModal: () => closeActiveModal(),
  onToggleSave: () => {
    const c = currentCard();
    if (c) toggleSave(c.id);
  },
  onToggleLike: () => {
    const c = currentCard();
    if (c) toggleLike(c.id);
  },
  onMuteBlog: () => {
    const c = currentCard();
    if (c) toggleMuteBlog(c.feedId);
  },
  onToggleTune: () => {
    if (tuneDrawerOpen || settingsOpen) {
      closeActiveModal();
    } else {
      openTuneDrawer();
    }
  },
  onToggleTheme: () => {
    persistTastePatch({ theme: state.theme === 'dark' ? 'light' : 'dark' });
    renderStream();
  }
});

if (
  'serviceWorker' in navigator &&
  (location.protocol === 'https:' ||
    location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1')
) {
  navigator.serviceWorker
    .register('./sw.js')
    .then((registration) => {
      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            showToast('New version available', {
              undoLabel: 'Reload',
              sticky: true,
              onUndo: () => {
                const waiting = registration.waiting;
                if (waiting) waiting.postMessage({ type: 'SKIP_WAITING' });
                else window.location.reload();
              }
            });
          }
        });
      });
      let reloadingForWorker = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloadingForWorker) return;
        reloadingForWorker = true;
        window.location.reload();
      });
    })
    .catch(() => {});
}

initApp();
