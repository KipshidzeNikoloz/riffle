import assert from 'node:assert/strict';
import fs from 'node:fs';

const tokens = fs.readFileSync(new URL('../web/styles/tokens.css', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../web/styles/app.css', import.meta.url), 'utf8');
const js = fs.readFileSync(new URL('../web/src/app.js', import.meta.url), 'utf8');
const api = fs.readFileSync(new URL('../web/src/engine/api.js', import.meta.url), 'utf8');
const sw = fs.readFileSync(new URL('../web/sw.js', import.meta.url), 'utf8');

function section(source, start, end) {
  const startIdx = source.indexOf(start);
  assert.notEqual(startIdx, -1, `missing ${start}`);
  const endIdx = source.indexOf(end, startIdx + start.length);
  assert.notEqual(endIdx, -1, `missing ${end}`);
  return source.slice(startIdx, endIdx);
}

// Shipped token values/semantics stay canonical; Amber Tide sizing aliases exist.
for (const line of [
  '--bg-canvas: #F4EEE3;',
  '--bg-card: #FBF8F1;',
  '--accent: #A9502A;',
  '--bg-canvas: #17130F;',
  '--accent: #E8956C;',
  '--radius-card: 28px;',
  '--size-topbar: 54px;',
  '--size-mobile-header: 50px;',
  '--size-dock: 52px;',
  '--size-touch: 44px;',
  '--size-chip-hit: 44px;'
]) {
  assert.ok(tokens.includes(line), `tokens.css missing ${line}`);
}

// Top chrome: one account monogram button, no duplicate user icon; following label context.
const topChrome = section(js, 'function renderTopChromeHtml', 'function renderStreamTopicsRowHtml');
assert.ok(topChrome.includes('account-monogram'));
assert.ok(topChrome.includes('data-action="open-account"'));
assert.ok(!topChrome.includes("icon('user'"), 'account button should not render a duplicate user icon');
assert.ok(topChrome.includes('followingTopicPillText'));
assert.ok(js.includes("return `Following · ${countLabel(count, 'blog')}`"));

// Four hero archetypes keep the headline action, cover error hook, and distinct treatments.
const hero = section(js, 'function renderHeroSlide', 'function renderSlideBlocks');
for (const marker of [
  'is-archetype-${archetype}',
  'data-archetype="${archetype}"',
  'hero-cover-frame',
  'hero-gallery-bar',
  'swipe to flip',
  'Gallery · ',
  'hero-poster-quote',
  'hero-code-frame',
  'hero-meta-chips',
  'data-action="open-reader"',
  'data-hero-card-id='
]) {
  assert.ok(hero.includes(marker), `hero slide missing ${marker}`);
}

// Carousel variants stay in-prose button free and do not reintroduce readerHtml.
const carousel = section(js, 'function renderCarouselSlide', 'function starterFollowSubcopy');
for (const marker of ['is-quote-slide', 'is-code-slide', 'is-handoff-slide', 'is-outtro-slide', 'data-action="open-reader"']) {
  assert.ok(carousel.includes(marker), `carousel missing ${marker}`);
}
assert.ok(!carousel.includes('readerHtml'));

// Stream health reads live status + local deck count, never the server cachedArticleCount.
const health = section(js, 'function streamHealthPresentation', 'function patchStreamHealthCard');
assert.ok(health.includes('Refresh now'));
assert.ok(health.includes('completedCount'));
assert.ok(health.includes('cachedPosts'));
assert.ok(!health.includes('cachedArticleCount'));
assert.ok(!health.includes('getCachedCardCount'));
assert.ok(health.includes('healthCachedCountLabel'));
assert.ok(js.includes('patchStreamHealthCard();'));
const river = section(js, 'function renderRiverPanel', 'function healthCachedCountLabel');
assert.ok(!river.includes('river-footer'));

// Why-this-post + mobile topics + gesture cues.
const why = section(js, 'function renderWhyPostNoteHtml', 'function renderMobileGestureCueHtml');
assert.ok(why.includes('card?.reasonLabel'));
assert.ok(js.includes('${renderWhyPostNoteHtml(card)}'));
assert.ok(js.includes('${renderStreamTopicsRowHtml(scopedBlog)}'));
const topicsRow = section(js, 'function renderStreamTopicsRowHtml', 'function renderRiverPanel');
assert.ok(topicsRow.includes('data-action="toggle-topic"'));
assert.ok(topicsRow.includes('aria-pressed="${active ? \'true\' : \'false\'}"'));
assert.ok(topicsRow.includes('topics\n        .map'), 'stream topics row should render all topics');
assert.ok(js.includes('class="mobile-gesture-row" aria-hidden="true"'));
assert.ok(js.includes('Tap to read'), 'gesture cue should describe center tap to read');
assert.ok(!js.includes('> Read post<'), 'gesture cue should not say Read post');
const focusContainers = section(js, 'const FOCUS_CONTAINER_SELECTORS', 'const FOCUS_ID_ATTRS');
assert.ok(focusContainers.includes("'.stream-topics-row'"));
const healthMarkup = section(js, 'function renderStreamHealthHtml', 'function renderRightRailHtml');
assert.ok(!healthMarkup.includes('aria-live="polite"'), 'health card must not duplicate top sync live region');
const topSyncPill = section(js, 'function renderSyncPillHtml', 'function renderSyncStatusCardHtml');
assert.ok(topSyncPill.includes('aria-live="polite"'));
// showCardMeta gates hero meta chips and reduceMotion applies a root attribute.
const heroMeta = section(js, 'function renderHeroSlide', 'function renderSlideBlocks');
assert.ok(heroMeta.includes('state.readerPrefs?.showCardMeta !== false'));
assert.ok(heroMeta.includes('hero-meta-chips'));
assert.ok(js.includes("html.setAttribute('data-reduce-motion'"));
assert.ok(js.includes('if (state?.readerPrefs?.reduceMotion) return true;'));

// Settings route, sections, profile/public profile routes and onboarding skip.
for (const marker of [
  "pushOrReplaceUiLayer('settings', '/settings'",
  "'Settings · Riffle'",
  "pushOrReplaceUiLayer('profile', '/profile'",
  "pushOrReplaceUiLayer('public-profile'",
  "data-action=\"set-settings-section\"",
  "'Reading & Stream'",
  "'Feeds & Blogs'",
  "'Data & Privacy'",
  "data-action=\"profile-bottom-nav\"",
  "['feed', 'Feed', 'home']",
  "['profile', 'Profile', 'user']",
  "data-action=\"toggle-follow-reader\"",
  "data-action=\"open-public-saved-article\"",
  "data-action=\"share-profile\"",
  "data-action=\"view-public-profile\"",
  "data-action=\"open-profile-edit\"",
  "id=\"profile-display-name\"",
  "id=\"profile-bio\"",
  "id=\"profile-website\"",
  "'profile-public'",
  "'profile-show-saved'",
  "'profile-show-highlights'",
  "This reader profile is private or doesn’t exist.",
  "data-action=\"finish-onboarding\" data-skip=\"true\"",
  "data-action=\"toggle-reduce-motion\"",
  "data-action=\"toggle-show-card-meta\"",
  "id=\"profile-save-btn\"",
  "id=\"create-user-submit-btn\"",
  "renderProfileFormHtml({ surface: 'profile' })",
  "profile-show-following",
  "Show followed blogs",
  "aria-label=\"Back to stream\"",
  "id=\"profile-share-url\"",
  "data-action=\"copy-profile-share-url\"",
  "Owner preview",
  "Hub navigation",
  "renderMobileBottomTabsHtml('saved')",
  "Shared shelf",
  "Continue & History"
]) {
  assert.ok(js.includes(marker), `app.js missing ${marker}`);
}
for (const exported of ['updateProfile', 'getReaderProfile', 'followReader', 'unfollowReader', 'listReaders']) {
  assert.ok(api.includes(`export async function ${exported}`), `api.js missing ${exported}`);
}

// CSS primitives for the new surfaces and 44px hit areas.
for (const marker of [
  '.account-monogram',
  '.stream-topics-row',
  '.is-archetype-typographic-poster',
  '.is-archetype-code-card',
  '.hero-gallery-bar',
  '.carousel-slide.is-quote-slide',
  '.carousel-slide.is-code-slide',
  '.stream-health-card',
  '.why-post-note',
  '.mobile-gesture-row',
  'min-height: var(--size-topbar)',
  'min-height: var(--size-dock)',
  'min-height: var(--size-touch)',
  'min-height: var(--size-chip-hit)',
  '.hero-headline-btn',
  '.settings-page-panel',
  '.settings-layout',
  '.settings-card',
  '.settings-nav-btn',
  '.settings-switch',
  '.profile-page-panel',
  '.profile-header',
  '.profile-tab-btn',
  '.mobile-bottom-tabs',
  '.mobile-bottom-tab',
  '.rhythm-chart',
  '.following-avatar',
  'html[data-reduce-motion="true"]',
  '.stream-topics-row .stream-topic-chip[aria-pressed="false"]'
]) {
  assert.ok(css.includes(marker), `app.css missing ${marker}`);
}
assert.ok(!css.includes('.river-footer'));

// Page 05 blog profile and page 06 discovery hub/pack/deck markers.
for (const marker of [
  "['latest', 'Latest']",
  "['archive', 'Archive']",
  "['about', 'About']",
  "['related', 'Related']",
  'Linked by this blog',
  'Reading relationship',
  'Browse all posts',
  'data-action="open-more-blog"',
  'More from this blog',
  "pushOrReplaceUiLayer('pack'",
  "pushOrReplaceUiLayer('deck'",
  "pushOrReplaceUiLayer('browse', '/browse'",
  'Find your next favorite blog.',
  'Readers on this server',
  "renderMobileBottomTabsHtml('browse')",
  'data-action="deck-follow"',
  'data-action="deck-dismiss"',
  'data-action="toggle-deck-control"',
  'data-action="follow-pack"',
  '/api/packs/',
  'data-action="open-discovery-deck"',
  'data-action="open-reader-profile"',
  'discoveryDeckControls'
]) {
  assert.ok(js.includes(marker), `app.js missing discovery/blog marker ${marker}`);
}
for (const exported of [
  'getPacks',
  'getPack',
  'followPack',
  'getDiscovery',
  'getDiscoveryDeck',
  'dismissDiscoveryFeed',
  'undismissDiscoveryFeed'
]) {
  assert.ok(api.includes(`export async function ${exported}`), `api.js missing ${exported}`);
}
for (const marker of [
  '.creator-tab-btn',
  '.creator-featured-card',
  '.creator-about-card',
  '.more-blog-panel',
  '.is-more-blog',
  '.discovery-page-panel',
  '.discovery-topbar',
  '.hub-editorial-grid',
  '.hub-packs-grid',
  '.hub-story-card',
  '.deck-card',
  '.deck-queue-list',
  '.pack-feeds-list'
]) {
  assert.ok(css.includes(marker), `app.css missing discovery/blog ${marker}`);
}
// Discovery surfaces do not display follower counts.
const discoveryBlock = section(js, 'function filteredBrowseFeeds()', 'function captureTuneUiState()');
assert.ok(!/follower/i.test(discoveryBlock), 'discovery UI must not show follower counts');
assert.ok(!discoveryBlock.includes('readerHtml'), 'discovery hub/pack/deck should not rely on readerHtml');
assert.ok(sw.includes("CACHE_NAME = 'riffle-web-v11'"), 'service worker cache version should bump to v11');

// Share profile one-click only shares the profile card; shelves/following stay private.
const shareProfileFn = section(js, 'async function handleShareProfile()', 'async function openPublicSavedArticle');
for (const marker of ['publicProfile: true', 'showSaved: false', 'showHighlights: false', 'showFollowing: false', 'profileShareUrl']) {
  assert.ok(shareProfileFn.includes(marker), `handleShareProfile missing ${marker}`);
}

// Public shared snapshot opens via sanitized blocks fallback and rejects truly empty bodies.
const publicSavedFn = section(js, 'async function openPublicSavedArticle', 'function renderPublicHighlightCardHtml');
for (const marker of ['sharedBlocks.length === 0', 'localBlocks.length === 0', 'sharedBlocks.length > 0 ? sharedBlocks : localBlocks']) {
  assert.ok(publicSavedFn.includes(marker), `openPublicSavedArticle missing ${marker}`);
}

// Reading size is a three-way segmented control backed by readerPrefs.fontSize.
assert.ok(!js.includes('toggle-large-reader-text'), 'binary larger-text switch should be removed');
const settingsReading = section(js, 'function renderSettingsReadingSectionHtml', 'function renderSettingsFeedsSectionHtml');
for (const marker of ["['sm', 'Small']", "['md', 'Medium']", "['lg', 'Large']", 'data-action="set-reader-size"']) {
  assert.ok(settingsReading.includes(marker), `reading settings missing ${marker}`);
}

// Public profile privacy UI: following toggle, retry offline, owner preview, no private View button.
const profileHtml = section(js, 'function renderProfilePageHtml', 'function deriveReaderTopics');
assert.ok(profileHtml.includes('user.publicProfile'), 'profile page should gate public actions on visibility');
assert.ok(profileHtml.includes('data-action="view-public-profile"'), 'public profile link should remain for public profiles');
const publicProfileHtml = section(js, 'function renderPublicProfileBodyHtml', 'function renderPublicProfilePageHtml');
for (const marker of ['followingVisible', 'availableTabs', 'Owner preview', 'profile.isSelf']) {
  assert.ok(publicProfileHtml.includes(marker), `public profile body missing ${marker}`);
}
assert.ok(js.includes('publicProfileErrorStatus !== 404'), 'retry should show for offline/status 0 errors');
assert.ok(!js.includes('publicProfileErrorStatus && publicProfileErrorStatus !== 404'));

// Form stability: dirty fields restored and profile edit skips full shelf re-renders.
for (const marker of ['captureDirtySheetFields', 'restoreDirtySheetFields', 'isProfileFormEditing', 'renderSheetForShelfRefresh', 'patchProfileResultsAndCounts']) {
  assert.ok(js.includes(marker), `form stability helper missing ${marker}`);
}

// Skip link targets active modal surfaces and reader submodal history restores canonical URL.
assert.ok(js.includes('skipLinkTargetElement'), 'skip link should resolve active dialog target');
assert.ok(js.includes("canonicalUrlForHistoryLayer(remainingLayer)"), 'submodal history should use canonical URL');
const canonicalFn = section(js, 'function canonicalUrlForHistoryLayer', 'function pushOrReplaceUiLayer');
assert.ok(canonicalFn.includes('/articles/${encodeURIComponent(readerState.articleId)}'));

// Deep links restore after onboarding and don't wait for deck load.
assert.ok(js.includes('await Promise.all([installRouteRestoreAfterBoot(), loadActiveDeck()])'));
assert.ok(section(js, "case 'finish-onboarding':", "case 'finish-following-setup':").includes('installRouteRestoreAfterBoot()'));
assert.ok(section(js, "sheetMount.addEventListener('change'", "sheetMount.addEventListener('submit'").includes('refreshBackfillRuns([feedId])'));

// requestJson dispatches unauthorized for authenticated auth endpoints only.
const events = [];
globalThis.CustomEvent = globalThis.CustomEvent || class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };
globalThis.window = { dispatchEvent(ev) { events.push(ev.type); return true; } };
globalThis.fetch = async () => ({
  ok: false,
  status: 401,
  async json() { return { error: 'nope' }; },
  async text() { return JSON.stringify({ error: 'nope' }); }
});
const apiModule = await import('../web/src/engine/api.js');
for (const call of [
  () => apiModule.updateProfile({ bio: 'x' }),
  () => apiModule.changePassword({ currentPassword: 'old', newPassword: 'newpassword' })
]) {
  await assert.rejects(call(), (err) => err.status === 401);
}
assert.equal(events.filter((e) => e === 'riffle:unauthorized').length, 2, 'profile/password 401 should dispatch unauthorized');
for (const call of [
  () => apiModule.loginAccount({ username: 'u', password: 'p' }),
  () => apiModule.setupAccount({ username: 'u', password: 'password1' }),
  () => apiModule.getAuthStatus(),
  () => apiModule.logoutAccount()
]) {
  await assert.rejects(call(), (err) => err.status === 401);
}
assert.equal(events.filter((e) => e === 'riffle:unauthorized').length, 2, 'public auth endpoints must not dispatch unauthorized');


// Live UX audit fixes: reader origin, contrast, mobile browse, health honesty, settings scroll, offline, packs.
const readerOrigin = section(js, 'function captureReaderOrigin', 'function isTuneSurfaceOpen');
for (const marker of ['returnContext: nextOrigin', 'restoreReaderOrigin(origin)', 'saved\'', 'profile\'', 'public-profile\'', 'creator\'']) {
  assert.ok(readerOrigin.includes(marker), `reader origin helpers missing ${marker}`);
}
const pushLayer = section(js, 'function pushOrReplaceUiLayer', 'function updateLayerUrl');
assert.ok(pushLayer.includes("layer === 'reader'"));
assert.ok(pushLayer.includes("['saved', 'profile', 'public-profile', 'creator'].includes(cur)"));
assert.ok(js.includes('readerBackUi().full'), 'reader back label should reflect origin');
assert.ok(js.includes('returnToSearchQuery: nextReturnToSearchQuery'), 'search return should be preserved');
for (const marker of [
  "case 'open-article-from-saved'",
  "case 'open-continue-article'",
  "case 'open-highlight-article'",
  'async function openPublicSavedArticle',
]) {
  const block = section(js, marker, marker === 'async function openPublicSavedArticle' ? 'function renderPublicHighlightCardHtml' : 'case ');
  assert.ok(block.includes('const origin = captureReaderOrigin();'), `${marker} should capture reader origin`);
}
assert.ok(section(js, "case 'read-creator-latest'", "case 'close-creator'").includes('captureReaderOrigin()'));
assert.ok(section(js, "case 'open-creator-article'", "case 'open-more-blog'").includes('captureReaderOrigin()'));

// Blog profile tabs keep their height; light following contrast uses accent-strong.
const creatorTabsCss = section(css, '.creator-tabs {', '.creator-tabs::-webkit-scrollbar');
assert.ok(creatorTabsCss.includes('flex-shrink: 0'));
assert.ok(creatorTabsCss.includes('min-height: var(--size-touch)'));
for (const sel of ['.btn-secondary.is-following', '.chrome-follow-btn.is-following', '.creator-actions .btn-primary.is-following', '.creator-mute-btn.is-muted']) {
  const block = section(css, `${sel} {`, '}');
  assert.ok(block.includes('color: var(--accent-strong);'), `${sel} should use accessible foreground`);
}

// Mobile stream keeps a visible Browse action; top chrome wraps instead of hiding it.
assert.ok(!css.includes(".browse-pill {\n    display: none;"), 'mobile browse pill must stay visible');
const mobileTopChrome = section(
  css,
  '.top-chrome {\n    min-height: var(--size-mobile-header);\n    flex-wrap: wrap;',
  '.slide-figure[hidden]'
);
assert.ok(mobileTopChrome.includes('flex-wrap: wrap'));
assert.ok(css.includes('.top-chrome-actions {\n    flex: 1 0 100%;'));
const topChromeMobile = section(js, 'function renderTopChromeHtml', 'function renderStreamTopicsRowHtml');
assert.ok(topChromeMobile.includes('class="top-chrome-actions"'));
assert.ok(topChromeMobile.indexOf('data-action="open-browse"') > topChromeMobile.indexOf('class="top-chrome-actions"'));

// Refresh health stays indeterminate until a real activeJob arrives.
const healthPresentation = section(js, 'function streamHealthPresentation', 'function renderStreamHealthHtml');
assert.ok(!healthPresentation.includes('?? syncStatus?.completedCount'));
assert.ok(!healthPresentation.includes('?? syncStatus?.totalCount'));
assert.ok(healthPresentation.includes('getLocalCachedPostCount'));
const syncSummary = section(js, 'function formatSyncSummary', 'function patchSyncStatusBox');
assert.ok(!syncSummary.includes('syncStatus.completedCount'));
assert.ok(js.includes('function getLocalCachedPostCount'));
const syncCard = section(js, 'function renderSyncStatusCardHtml', 'function renderToggleRowHtml');
assert.ok(syncCard.includes('getLocalCachedPostCount'));
assert.ok(syncCard.includes('data-sync-cached'));

// Settings scroll resets when opened from Tune.
assert.ok(section(js, 'function openSettingsPage', 'function renderSettingsTopbarHtml').includes('sheetMount.innerHTML = \'\''));
assert.ok(section(js, 'function openSettingsPage', 'function renderSettingsTopbarHtml').includes('settingsBody.scrollTop = 0'));

// Offline transition patches status immediately; online clears it.
assert.ok(js.includes("window.addEventListener('offline'"));
assert.ok(js.includes("isOffline = true;\n  patchSyncStatusBox();"));
assert.ok(section(js, "window.addEventListener('online'", 'document.addEventListener(\'keydown\'').includes('isOffline = false;'));

// Pack follow is reversible with undo and unfollow.
const packFollow = section(js, 'function packVisibleFeedIds', 'function discoveryDeckCurrentItem');
for (const marker of ['Following · Unfollow', "undoLabel: 'Undo'", 'Unfollowed ', 'restorePackTaste', 'putTaste({ followedFeedIds: nextFollowed })']) {
  assert.ok(packFollow.includes(marker), `pack follow missing ${marker}`);
}

// Banner landmarks, heading order, pluralization, nav wrap, touch nits and polish.
assert.ok(!js.includes('<header class="pack-header">'));
assert.ok(!js.includes('<header class="profile-header">'));
assert.ok(js.includes('<div class="pack-header">'));
assert.ok(js.includes('<div class="profile-header">'));
assert.ok(js.includes('<h2 class="sr-only">${esc(tabLabel)}</h2>'));
assert.ok(js.includes("const highlightsStatLabel = highlightCount === 1 ? 'highlight' : 'highlights';"));
assert.ok(js.includes("const followingStatLabel = followingCount === 1 ? 'blog followed' : 'blogs followed';"));
assert.ok(css.includes('/* Mobile settings section nav wraps'));
assert.ok(section(css, '.skip-link {', '.skip-link:focus').includes('min-height: var(--size-touch)'));
assert.ok(section(css, '.chrome-scope-meta {', '.chrome-scope-title').includes('min-width: var(--size-touch)'));
assert.ok(section(css, '.chrome-scope-meta {', '.chrome-scope-title').includes('min-height: var(--size-touch)'));
assert.ok(!js.includes('tune-dot'), 'decorative tune dot should be removed');
assert.ok(!css.includes('.tune-dot'), 'decorative tune dot CSS should be removed');
assert.ok(!js.includes('<span class="deck-progress" role="status">'), 'duplicate deck progress removed');
assert.ok(js.includes('Highlights will appear when online.'));

console.log('frontend amber foundation tests passed');
