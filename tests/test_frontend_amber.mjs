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
const topChrome = section(js, 'function renderTopChromeHtml', 'function scheduleUpcomingPreload');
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

// Why-this-post only shows on the cover, restores &-labels, and mobile chrome is compact.
const why = section(js, 'function resolveWhyPostLabel', 'function renderStream()');
assert.ok(why.includes('card?.reasonLabel'));
assert.ok(why.includes('topics.find'), 'why-this-post should restore curated topic labels');
assert.ok(why.includes('From your ${topic.label} pack'));
const whyLabelSrc = section(js, 'function resolveWhyPostLabel(card) {', 'function renderWhyPostNoteHtml');
const resolveWhyLabel = new Function(
  'topics',
  `${whyLabelSrc}; return resolveWhyPostLabel;`
)([{ id: 'books-lit', label: 'Books & Lit' }]);
assert.equal(
  resolveWhyLabel({ reasonLabel: 'From your Books Lit pack' }),
  'From your Books & Lit pack',
  'why-this-post restores ampersand topic labels'
);
assert.equal(
  resolveWhyLabel({ reasonLabel: 'From your Personal Essays pack' }),
  'From your Personal Essays pack'
);
assert.equal(resolveWhyLabel({ reasonLabel: 'Because you follow The Marginalian' }), 'Because you follow The Marginalian');
assert.ok(js.includes('${renderWhyPostNoteHtml(card)}'));
assert.ok(!js.includes('renderStreamTopicsRowHtml'), 'permanent mobile topics strip removed');
assert.ok(!js.includes('stream-topics-row'), 'topics row markup/classes removed from stream');
assert.ok(js.includes('id="tune-topics-box"'), 'topics remain reachable in the Tune drawer');
assert.ok(!js.includes('renderMobileGestureCueHtml'), 'permanent mobile gesture tutorial removed');
assert.ok(!js.includes('mobile-gesture-row'), 'mobile gesture tutorial markup removed');
const focusContainers = section(js, 'const FOCUS_CONTAINER_SELECTORS', 'const FOCUS_ID_ATTRS');
assert.ok(focusContainers.includes("'.card-header'"));
assert.ok(!focusContainers.includes("'.stream-topics-row'"));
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

// Settings routes/sections, Library merge, public profile and onboarding skip.
for (const marker of [
  "const url = `/settings/${nextSection}`",
  "'Settings · Riffle'",
  "pushOrReplaceUiLayer('public-profile'",
  "data-action=\"set-settings-section\"",
  "['reading', 'Reading']",
  "['feeds', 'Feeds & OPML']",
  "['appearance', 'Appearance']",
  "['profile', 'Profile & Security']",
  "['data', 'Data & Export']",
  "['admin', 'Admin']",
  "['stream', 'Stream', 'home']",
  "['discover', 'Discover', 'compass']",
  "['library', 'Library', 'bookmark']",
  "['settings', 'Settings', 'tune']",
  "data-action=\"app-nav\"",
  "data-action=\"toggle-follow-reader\"",
  "data-action=\"open-public-saved-article\"",
  "data-action=\"share-profile\"",
  "data-action=\"view-public-profile\"",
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
  "profile-show-following",
  "Show followed blogs",
  "Back to Stream",
  "Back to Discover",
  "Back to Library",
  "Back to Profile",
  "id=\"profile-share-url\"",
  "data-action=\"copy-profile-share-url\"",
  "Owner preview",
  "Saved shelf",
  "renderMobileBottomTabsHtml('stream')",
  "renderMobileBottomTabsHtml('discover')",
  "renderMobileBottomTabsHtml('library')",
  "renderMobileBottomTabsHtml('settings')",
  "renderLibraryPageHtml",
  "set-library-tab",
  "library-continue-strip",
  "/library/highlights",
  "/settings/${nextSection}",
  "/blogs/${encodeURIComponent(feedId)}",
  "Download JSON export",
  "Device-local reading positions are not included in the server export",
  "Export pack OPML",
  "open-following-blogs",
  "settingsSectionSteps",
  "data-origin=\"profile\"",
  "canonicalUrlForHistoryLayer",
  "openPublicProfile"
]) {
  assert.ok(js.includes(marker), `app.js missing ${marker}`);
}
assert.ok(!js.includes('function renderProfilePageHtml'), 'duplicated Profile render path removed');
assert.ok(!js.includes('profile-bottom-nav'), 'old profile-only bottom tabs logic removed');
assert.ok(!js.includes('renderAccountSheetHtml'), 'intermediate Account sheet removed');
assert.ok(!js.includes('renderMoreBlogSheetHtml'), 'duplicate More-from-blog modal removed');
assert.ok(!js.includes("['feed', 'Feed', 'home']"), 'old Feed tab label removed');
assert.ok(!js.includes("pushOrReplaceUiLayer('browse', '/browse'"), 'Browse route canonicalised to Discover');
for (const exported of ['updateProfile', 'getReaderProfile', 'followReader', 'unfollowReader', 'listReaders']) {
  assert.ok(api.includes(`export async function ${exported}`), `api.js missing ${exported}`);
}

// CSS primitives for the new surfaces and 44px hit areas.
for (const marker of [
  '.account-monogram',
  '.card-header',
  '.card-progress-row',
  '.is-archetype-typographic-poster',
  '.is-archetype-code-card',
  '.hero-gallery-bar',
  '.carousel-slide.is-quote-slide',
  '.carousel-slide.is-code-slide',
  '.stream-health-card',
  '.why-post-note',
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
  'html[data-reduce-motion="true"]'
]) {
  assert.ok(css.includes(marker), `app.css missing ${marker}`);
}
assert.ok(!css.includes('.river-footer'));

// Page 05 blog profile and page 06 discovery hub/pack/deck markers.
for (const marker of [
  "['posts', 'Posts']",
  "['blogroll', 'Blogroll']",
  'Blogroll',
  'Read stream',
  "pushOrReplaceUiLayer('pack'",
  "pushOrReplaceUiLayer('deck'",
  "pushOrReplaceUiLayer('browse', '/discover'",
  'Find your next favorite blog.',
  'Readers on this server',
  "renderMobileBottomTabsHtml('discover')",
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
assert.ok(!js.includes("['about', 'About']"), 'redundant About blog tab removed');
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
  '.creator-archive-thumb',
  '.library-page-panel',
  '.library-continue-strip',
  '.library-tabs',
  '.blog-page-panel',
  '.app-nav',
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
assert.ok(sw.includes("CACHE_NAME = 'riffle-web-v15'"), 'service worker cache version should bump to v15');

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

// Reading controls use the seven-step stepper + font/line/column/paper helpers.
assert.ok(!js.includes('toggle-large-reader-text'), 'binary larger-text switch should be removed');
const settingsReading = section(js, 'function renderSettingsReadingSectionHtml', 'function renderSettingsFeedsSectionHtml');
for (const marker of ['renderReaderSizeStepperHtml()', 'renderReaderFontButtonsHtml()', 'renderReaderLineHeightButtonsHtml()', 'renderReaderColumnWidthButtonsHtml()', 'renderReaderPaperTintButtonsHtml()']) {
  assert.ok(settingsReading.includes(marker), `reading settings missing ${marker}`);
}

// Library merge: identity, tabs, continue strip, unified search/filter and public links.
const libraryHtml = section(js, 'function renderLibraryPageHtml', 'function openLibrary');
for (const marker of [
  'user.publicProfile',
  'data-action="view-public-profile"',
  'data-action="share-profile"',
  'data-action="open-settings" data-section="profile" data-origin="library"',
  'renderLibraryContinueStripHtml()',
  'data-action="set-library-tab"',
  'LIBRARY_TABS',
  'id="saved-search"',
  'Long reads (5m+)'
]) {
  assert.ok(libraryHtml.includes(marker), `library page missing ${marker}`);
}
assert.ok(!libraryHtml.includes('data-action="set-saved-view"'), 'old 8-button Saved view wall removed');
assert.ok(!libraryHtml.includes('Continue & History'), 'old duplicate profile tab removed');
const publicProfileHtml = section(js, 'function renderPublicProfileBodyHtml', 'function renderPublicProfilePageHtml');
for (const marker of ['followingVisible', 'availableTabs', 'Owner preview', 'profile.isSelf']) {
  assert.ok(publicProfileHtml.includes(marker), `public profile body missing ${marker}`);
}
assert.ok(js.includes('publicProfileErrorStatus !== 404'), 'retry should show for offline/status 0 errors');
assert.ok(!js.includes('publicProfileErrorStatus && publicProfileErrorStatus !== 404'));

// Form stability: dirty fields restored and shelf refreshes re-render the Library.
for (const marker of ['captureDirtySheetFields', 'restoreDirtySheetFields', 'renderSheetForShelfRefresh', 'patchSavedResultsAndCount']) {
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
for (const marker of ['returnContext: nextOrigin', 'restoreReaderOrigin(origin)', "saved'", "public-profile'", "creator'"]) {
  assert.ok(readerOrigin.includes(marker), `reader origin helpers missing ${marker}`);
}
assert.ok(readerOrigin.includes("origin.type === 'saved'"), 'saved reader origin restores into Library');
const pushLayer = section(js, 'function pushOrReplaceUiLayer', 'function updateLayerUrl');
assert.ok(pushLayer.includes("layer === 'reader'"));
assert.ok(pushLayer.includes("['saved', 'public-profile', 'creator'].includes(cur)"));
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
assert.ok(section(js, "case 'open-creator-article'", "case 'open-discover'").includes('captureReaderOrigin()'));

// Blog profile tabs keep their height; light following contrast uses accent-strong.
const creatorTabsCss = section(css, '.creator-tabs {', '.creator-tabs::-webkit-scrollbar');
assert.ok(creatorTabsCss.includes('flex-shrink: 0'));
assert.ok(creatorTabsCss.includes('min-height: var(--size-touch)'));
for (const sel of ['.btn-secondary.is-following', '.chrome-follow-btn.is-following', '.creator-actions .btn-primary.is-following', '.creator-mute-btn.is-muted']) {
  const block = section(css, `${sel} {`, '}');
  assert.ok(block.includes('color: var(--accent-strong);'), `${sel} should use accessible foreground`);
}

// Mobile chrome budget: one-row compact top chrome, no permanent topics/gesture strips.
assert.ok(!css.includes('.mobile-gesture-row'), 'bouncing mobile gesture row CSS removed');
assert.ok(!css.includes('gestureNudge'), 'bouncing gesture keyframes removed');
assert.ok(!css.includes('.stream-topics-row'), 'permanent mobile stream topics strip CSS removed');
const cardHeaderCss = section(css, '.card-header {', '/* Slide track */');
assert.ok(cardHeaderCss.includes('height: 58px'));
assert.ok(cardHeaderCss.includes('min-height: 58px'));
assert.ok(!cardHeaderCss.includes('max-height'), 'header must not animate max-height');
assert.ok(!cardHeaderCss.includes('calc(7px'), 'header gap must stay invariant');
assert.ok(cardHeaderCss.includes('translate3d'), 'header morph is GPU transform based');
assert.ok(cardHeaderCss.includes('opacity: calc(1 - var(--header-compact))'));
assert.ok(!css.includes('.card-folio-row'), 'redundant cover/folio row removed');
assert.ok(!css.includes('.card-folio-source'), 'empty folio source pop-in removed');
assert.ok(!css.includes('.blog-more-pill'), 'duplicate More from blog pill removed');
assert.ok(!css.includes('#card-stage:not([data-slide="0"]) .card-blog-row'), 'blog identity stays tappable on every slide');
assert.ok(!js.includes('card-folio-row'));
assert.ok(!js.includes('blog-more-pill'));
assert.ok(!js.includes('card-folio-source'));
assert.ok(js.includes('class="card-header"'));
assert.ok(js.includes('<span class="card-blog-meta">${esc(blog.domain || blog.title)}</span>'), 'blog meta should not duplicate publish age');
assert.ok(js.includes('class="card-folio-counter"'));
assert.ok(!js.includes('data-action="open-more-blog"\n                           data-blog-id="${esc(blog.id)}"\n                           aria-label="More from'), 'duplicate More pill markup removed');
const progressCss = section(css, '.card-progress-row {', '.slide-rail {');
assert.ok(progressCss.includes('height: 12px'), 'progress row shrinks to 12px visual strip');
assert.ok(progressCss.includes('margin-top: -32px'), 'slide controls overlap hit area into track bottom');
assert.ok(progressCss.includes('align-items: flex-end'));
const slideBarCss = section(css, '.slide-bar {', '.slide-bar-track {');
assert.ok(slideBarCss.includes('min-height: 44px'));
const slideRailCss = section(css, '.slide-rail {', '.slide-rail-segments {');
assert.ok(slideRailCss.includes('min-height: 44px'));
assert.ok(css.includes('#card-stage:not([data-slide="0"]) + .why-post-note'));
assert.ok(css.includes('visibility: hidden'));
assert.ok(css.includes('-webkit-user-drag: none'), 'cover/slide images must not ghost-drag');
assert.ok(js.includes('draggable="false"'));
assert.ok(css.includes('height: var(--size-dock)'), 'dock stays at design height');

// Mobile stream keeps a visible Browse action in a single compact row at 390px.
assert.ok(!css.includes(".browse-pill {\n    display: none;"), 'mobile browse pill must stay visible');
const mobileTopChrome = section(
  css,
  '.top-chrome {\n    min-height: var(--size-mobile-header);\n    flex-wrap: nowrap;',
  '.slide-figure[hidden]'
);
assert.ok(mobileTopChrome.includes('flex-wrap: nowrap'));
assert.ok(css.includes('.top-brand {\n    display: none;'), 'mobile brand orb space removed');
assert.ok(!css.includes('\n.top-chrome-actions {\n    flex: 1 0 100%;'), 'reader/stream actions must not take full row');
assert.ok(css.includes('.top-chrome > .top-chrome-actions .chrome-pill'));
assert.ok(css.includes('@media (max-width: 360px)'));
const topChromeMobile = section(js, 'function renderTopChromeHtml', 'function scheduleUpcomingPreload');
assert.ok(topChromeMobile.includes('class="top-chrome-actions"'));
assert.ok(topChromeMobile.includes("renderAppNavHtml('stream')"));
for (const action of ['open-search', 'open-tune', 'open-account', 'switch-stream-mode']) {
  assert.ok(topChromeMobile.includes(`data-action="${action}"`), `top chrome missing ${action}`);
}
assert.ok(topChromeMobile.includes("'open-following-blogs'"), 'Following pill opens followed blogs management');
assert.ok(topChromeMobile.includes('aria-label="Tune stream"'));
assert.ok(topChromeMobile.includes('aria-label="${esc(accountMonogramLetter())} Account settings"'), 'account label includes visible monogram text');
assert.ok(!topChromeMobile.includes('open-browse'), 'old Browse pill removed from top chrome');
assert.ok(!topChromeMobile.includes('open-saved'), 'old Saved pill removed from top chrome');
const scopedTopChrome = section(js, 'if (scopedBlog) {', 'const isForYouActive');
assert.ok(!scopedTopChrome.includes('open-tune'), 'Tune removed from scoped blog stream');
assert.ok(!scopedTopChrome.includes('open-saved'), 'Saved removed from scoped blog stream');
assert.ok(scopedTopChrome.includes('open-creator-profile'), 'scoped header opens blog page');
// Partner images keep draggable false in hero and slide markup.
assert.ok(js.includes('data-hero-card-id="${esc(card.id)}"\n          draggable="false"'));
assert.ok(js.includes('draggable="false"\n              loading="lazy"'));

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
assert.ok(js.includes('<div class="profile-header library-header">'));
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

// Mobile reader header fits Open original + readable percent at 390/320.
assert.ok(css.includes('.reader-bar {\n  min-height: 52px;\n  min-width: 0;'));
assert.ok(css.includes('.reader-crumb {\n  flex: 1 1 0;\n  min-width: 0;'));
const readerSmall = section(css, '@media (max-width: 480px) {', '/* ============================================================\n   AMBER TIDE FOUNDATION');
assert.ok(readerSmall.includes('.reader-open-original {'));
assert.ok(readerSmall.includes('width: 44px;'));
assert.ok(readerSmall.includes('min-width: 44px;'));
assert.ok(css.includes('.reader-header .chrome-pill.reader-back-btn {'));
assert.ok(css.includes('.reader-back-short {\n    display: none;'));
assert.ok(js.includes('aria-label="Open original article (opens in new tab)"'));



// Phase 4 reader craft: Aa prefs, fonts, theme toggle, favicons and reader CSS.
const readerSource = fs.readFileSync(
  new URL('../web/src/engine/reader-prefs.js', import.meta.url),
  'utf8'
);
for (const marker of [
  "['serif', 'Newsreader']",
  "['book', 'Charter']",
  "['sans', 'Inter']",
  "['hyperlegible', 'Atkinson (sys)']",
  "['mono', 'Plex']",
  'READER_FONT_TITLES',
  "['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl']",
  "['1.52', '1.72', '1.92']",
  "['58ch', '66ch', '76ch']",
  "['paper', 'Paper']",
  "['sepia', 'Sepia']",
  "['espresso', 'Espresso']",
  'newsreader: \'serif\'',
  'charter: \'book\'',
  'atkinson: \'hyperlegible\''
]) {
  assert.ok(readerSource.includes(marker), `reader pref config missing ${marker}`);
}
const aaSource = section(js, 'function renderReaderFontButtonsHtml', 'function readerArticleUrl');
for (const marker of [
  'data-action="step-reader-size"',
  'data-direction="-1"',
  'data-direction="1"',
  'A−',
  'A+',
  'data-action="set-reader-line-height"',
  'data-action="set-reader-column-width"',
  'data-action="set-reader-paper-tint"',
  'data-action="set-theme"'
]) {
  assert.ok(aaSource.includes(marker), `Aa popover missing ${marker}`);
}
assert.ok(js.includes("html.style.setProperty('--reader-line-height'"), 'reader line height var applied');
assert.ok(js.includes("html.style.setProperty('--reader-measure'"), 'reader measure var applied');
assert.ok(js.includes("html.setAttribute('data-paper'"), 'paper tint attribute applied');
assert.ok(js.includes('function applyReaderTypographyPreservingScroll'));
assert.ok(js.includes('slideAnchorFrom') && js.includes('slideIndexForAnchor'), 'slide anchor preservation helpers missing');
assert.ok(js.includes('pendingSlideAnchor'), 'slide anchor preservation wired');
assert.ok(js.includes("data-action=\"toggle-theme\""), 'global theme toggle button missing');
assert.ok(js.includes('function applyThemePreference'));
assert.ok(js.includes('function renderFeedMark'));
assert.ok(js.includes('function feedIconSrc'));
assert.ok(js.includes('img[data-feed-icon]'), 'favicon error/load handling missing');
assert.ok(js.includes('failedImageBlockKeys'));
assert.ok(js.includes('data-image-key='));
assert.ok(js.includes('heroExcerptBlockIndexes'), 'hero excerpt duplicate skip missing');
assert.ok(js.includes('renderFeedMark(blog, { className: \'blog-monogram\' })'));
assert.ok(js.includes('renderFeedMark(blog, { className: \'blog-monogram reader-avatar\' })'));
assert.ok(js.includes('renderFeedMark(profile, { className: \'blog-monogram creator-avatar\' })'));
assert.ok(js.includes('renderFeedMark(feed, { className: \'blog-dot\' })'));
assert.ok(js.includes("className: 'saved-card-mark'"));
const iconSource = section(js, 'function feedIconSrc', 'function languageDirection');
assert.ok(iconSource.includes('safeMediaUrl(feed.iconEndpoint'));
assert.ok(iconSource.includes('proxiedMediaUrl(feed.iconUrl)'));
assert.ok(iconSource.includes('data-feed-icon="true"'));
assert.ok(iconSource.includes('class="${className} feed-mark"'));
assert.ok(iconSource.includes('feed-mark-fallback'));
// No raw favicon URL used directly as an image src.
assert.ok(!iconSource.includes('src="${esc(feed.iconUrl'));
assert.ok(iconSource.includes('draggable="false"'), 'feed icon images must not ghost-drag');
assert.ok(iconSource.includes('const iconUrl = proxiedMediaUrl(feed.iconUrl);'));
assert.ok(
  iconSource.indexOf('if (!iconUrl) return') < iconSource.indexOf('safeMediaUrl(feed.iconEndpoint'),
  'feed endpoint must not be requested when iconUrl is empty'
);
assert.ok(iconSource.includes('class="${className} feed-mark"'), 'fallback marks share squircle feed-mark styling');

// Carousel & reader CSS use reader variables/measure, tables, inline code, hr, tints.
const carouselCss = section(css, '.carousel-inner {', '.slide-figure {');
assert.ok(carouselCss.includes('max-width: var(--reader-measure)'));
assert.ok(carouselCss.includes('font-family: var(--reader-font)'));
assert.ok(carouselCss.includes('font-size: var(--reader-size)'));
assert.ok(carouselCss.includes('line-height: var(--reader-line-height)'));
assert.ok(carouselCss.includes('.slide-paragraph.has-dropcap::first-letter'));
assert.ok(!carouselCss.includes('font-size: 1.04rem'));
const readerCss = section(css, '.reader-article {', '.reader-hero-figure {');
assert.ok(readerCss.includes('max-width: var(--reader-measure)'));
assert.ok(readerCss.includes('font-optical-sizing: auto'));
assert.ok(readerCss.includes('text-wrap: pretty'));
assert.ok(readerCss.includes('text-wrap: balance'));
assert.ok(readerCss.includes('tabular-nums'));
assert.ok(readerCss.includes('.reader-article :not(pre) > code'));
assert.ok(readerCss.includes('.reader-article table'));
assert.ok(readerCss.includes('.reader-article hr'));
assert.ok(readerCss.includes('background: var(--code-frame-bg)'));
for (const marker of [
  '.feed-mark',
  '.feed-mark-img',
  'background: #FBF8F1',
  'html[data-paper="sepia"] .reader-overlay',
  'html[data-paper="espresso"] .reader-overlay',
  '.theme-toggle-pill',
  '.reader-size-stepper',
  '.aa-size-value'
]) {
  assert.ok(css.includes(marker), `app.css missing reader craft marker ${marker}`);
}
assert.ok(tokens.includes('--font-book:'));
assert.ok(tokens.includes('--font-hyperlegible:'));
assert.ok(tokens.includes('--reader-measure: 66ch;'));
assert.ok(tokens.includes('--reader-size: 1.125rem;'));
// Drop caps guard quotes/single-letter words and short paragraphs.
const dropCapSource = section(js, 'function applyReaderDropCap', 'function renderReader()');
for (const marker of ["/^[\"'“‘«(\\[]/", 'fullText.length < 40', 'wordMatch[0]).length < 2', 'reader-dropcap']) {
  assert.ok(dropCapSource.includes(marker), `drop cap guard missing ${marker}`);
}


// Server highlight-trailer slides are merged into one rebalanced pagination stream.
const trailerSource = section(js, 'function buildServerTrailerSlides', 'function pickClientPreviewBlocks');
assert.ok(trailerSource.includes('rawBlocks'));
assert.ok(trailerSource.includes('dedupedBlocks'));
assert.ok(trailerSource.includes('paginateBlocksToContentSlides(dedupedBlocks, options, card.id)'));
assert.ok(trailerSource.includes("kind: 'reader-handoff'"));
assert.ok(trailerSource.includes('resumeAnchorId'));


// Final audit regressions: history, library state, tabs, reader code, following focus, mobile chrome.
{
  const pushLayerSource = section(js, 'function pushOrReplaceUiLayer', 'function updateLayerUrl');
  const blogBranch = pushLayerSource.slice(pushLayerSource.indexOf("} else if (layer === 'blog')"));
  assert.ok(blogBranch.includes("history.pushState(payload, '', targetUrl)"), 'scoped blog stream pushes a history entry');
  assert.ok(!blogBranch.includes('replaceState'), 'entering scoped stream from blog must not replace the blog entry');
  const creatorPop = section(js, "} else if (layer === 'creator' && blogMatch)", "} else if (layer === 'saved' || libraryRoute)");
  assert.ok(creatorPop.includes('exitBlogStream()'), 'back from scoped stream leaves the scoped stream');
  assert.ok(creatorPop.includes('openCreatorProfile(feedId'), 'back from scoped stream restores the blog page');

  const openLibrarySource = section(js, 'function openLibrary(', 'async function navigateAppDestination');
  assert.ok(openLibrarySource.includes('preserveState = false'));
  assert.ok(openLibrarySource.includes("origin?.type === 'library'"));
  assert.ok(openLibrarySource.includes('savedQuery = origin.query'));
  assert.ok(openLibrarySource.includes('savedFilter = origin.filter'));
  const popstateSource = section(js, 'async function handlePopstateNavigation', 'let popstateHandling = false');
  assert.ok(popstateSource.includes('preserveState: true'), 'library popstate restores preserve query/filter');
  const closeSettingsSource = section(js, 'function closeSettingsPage()', 'function openSettingsPage');
  assert.ok(closeSettingsSource.includes('returnOrigin?.type === \'library\''));
  assert.ok(closeSettingsSource.includes('savedQuery = returnOrigin.query'));
  assert.ok(closeSettingsSource.includes('savedFilter = returnOrigin.filter'));
  const readerOriginSource = section(js, 'function captureReaderOrigin', 'function isTuneSurfaceOpen');
  assert.ok(readerOriginSource.includes('query: savedQuery'));
  assert.ok(readerOriginSource.includes('filter: savedFilter'));
  assert.ok(readerOriginSource.includes('savedQuery = origin.query'));
  assert.ok(readerOriginSource.includes('savedFilter = origin.filter'));

  const libraryHtml2 = section(js, 'function renderLibraryPageHtml', 'function openLibrary');
  assert.ok(!libraryHtml2.includes('aria-pressed="${savedView === id'), 'library tabs use aria-selected only');
  assert.ok(libraryHtml2.includes('role="tab"'));
  assert.ok(libraryHtml2.includes('aria-selected="${savedView === id'));
  assert.ok(libraryHtml2.includes('aria-controls="library-results"'));
  assert.ok(libraryHtml2.includes('tabindex="${savedView === id ? \'0\' : \'-1\'}"'));
  assert.ok(libraryHtml2.includes('role="tabpanel"'));
  const creatorHtml = section(js, 'function renderCreatorProfileSheetHtml', 'async function openSummaryArticle');
  assert.ok(!creatorHtml.includes('aria-pressed="${creatorTab === id'), 'blog tabs use aria-selected only');
  assert.ok(creatorHtml.includes('aria-controls="creator-tab-panel"'));
  assert.ok(creatorHtml.includes('tabindex="${creatorTab === id ? \'0\' : \'-1\'}"'));
  assert.ok(js.includes('<h2 class="creator-featured-title"'));
  assert.ok(js.includes('<h2 class="creator-section-title">All posts</h2>'));
  assert.ok(js.includes('<h2 class="creator-section-title">Blogroll</h2>'));
  const tabKeys = section(js, "document.addEventListener('keydown', (e) => {\n  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;", 'function setAccountAdminMessage');
  for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'role="tablist"', 'role="tab"']) {
    assert.ok(tabKeys.includes(key), `tab keyboard handler missing ${key}`);
  }
  assert.ok(css.includes('.creator-tab-btn[aria-selected="true"]'));

  const prepareBody = section(js, 'function prepareReaderBody', 'function updateReaderScrollState');
  for (const marker of ["querySelectorAll('pre')", "setAttribute('role', 'region')", "setAttribute('tabindex', '0')", "'Code block'"]) {
    assert.ok(prepareBody.includes(marker), `prepareReaderBody pre accessibility missing ${marker}`);
  }
  assert.ok(prepareBody.includes("root.querySelectorAll('table')"));
  assert.ok(prepareBody.includes("table.setAttribute('tabindex', '0')"));
  assert.ok(prepareBody.includes("root.querySelectorAll('th')"));
  const slideBlocks = section(js, 'function renderSlideBlocks', 'function renderCarouselSlide');
  assert.ok(slideBlocks.includes('<pre role="region" tabindex="0" aria-label="${codeLabel}">'));
  const aaStepper = section(js, 'function renderReaderSizeStepperHtml', 'function renderReaderLineHeightButtonsHtml');
  assert.ok(aaStepper.includes('aria-label="A− Smaller reader text"'));
  assert.ok(aaStepper.includes('aria-label="A+ Larger reader text"'));
  assert.ok(js.includes('aria-label="${esc(accountMonogramLetter())} Account settings"'));
  assert.ok(js.includes('aria-label="${esc(accountMonogramLetter())} Account settings">'));

  const followingFeeds = section(js, 'function renderSettingsFeedsSectionHtml', 'function renderSettingsAppearanceSectionHtml');
  assert.ok(followingFeeds.includes('id="settings-followed-muted" tabindex="-1"'));
  const followingAction = section(js, "case 'open-following-blogs':", "case 'open-settings':");
  assert.ok(followingAction.includes("settingsRevealTarget = 'settings-followed-muted'"));
  assert.ok(followingAction.includes('revealSettingsTarget('));
  const revealSettings = section(js, 'function revealSettingsTarget', 'function setSettingsSection');
  assert.ok(revealSettings.includes("getElementById(settingsRevealTarget)"));
  assert.ok(revealSettings.includes('scrollIntoView('));
  assert.ok(revealSettings.includes('focus({ preventScroll: true })'));
  assert.ok(js.includes("settingsRevealTarget = 'settings-followed-muted'"));
  assert.ok(css.includes('.settings-card#settings-followed-muted'));

  assert.ok(css.includes('.chrome-scoped-actions .chrome-pill {\n  min-width: 44px;'));
  assert.ok(css.includes('.reader-article pre:focus-visible'));
}


// Round 2: history stack, canonical routes, shared header, theme parity, reader & polish.
{
  const pushLayerR2 = section(js, 'function pushOrReplaceUiLayer', 'function updateLayerUrl');
  assert.ok(pushLayerR2.includes('payload.riffleUnder = cur;'), 'overlay navigation records actual prior layer');
  assert.ok(pushLayerR2.includes('prevState?.riffleUnder'), 'replace keeps existing under-layer');
  assert.ok(js.includes("return `/discover/packs/${encodeURIComponent(packId)}`"));
  assert.ok(js.includes("if (layer === 'deck') return '/discover/deck'"));
  assert.ok(js.includes("/^(?:\\/discover|\\/browse)\\/packs\\/([^/]+)$/"), 'routes accept canonical discover and legacy browse aliases');
  assert.ok(js.includes("normalizedPath === '/discover/deck' || normalizedPath === '/browse/deck'"));
  assert.ok(js.includes('function renderAppHeaderHtml'));
  assert.ok(js.includes('function renderAppHeaderUtilsHtml'));
  assert.ok(!js.includes('settings-topbar-left'));
  assert.ok(!js.includes('discovery-topbar-label'));
  assert.ok(js.includes("renderAppHeaderHtml({ active: 'library', extraClass: 'library-topbar', title: 'Library' })"));
  assert.ok(js.includes("extraClass: 'settings-topbar'"));
  assert.ok(js.includes('app-header-back'));
  assert.ok(js.includes('class="app-nav-sep"'));
  assert.ok(js.includes('discovery-hero-actions'));
  assert.ok(!js.includes('pack-breadcrumb'));
  assert.ok(!js.includes('deck-next-up'));
  assert.ok(js.includes('pick.id !== story?.leadFeed?.id'), 'Discover avoids showing the same feed twice');
  assert.ok(js.includes('Saved shelf'));
  assert.ok(js.includes('showToast(\'Could not update Mute. Try again.\')'));
  assert.ok(js.includes('readerBackUi().destination'));
  assert.ok(js.includes('class="app-header-title"'));
  assert.ok(js.includes('visibleSettingsSections'));
  assert.ok(js.includes('const isAdmin = Boolean(authState.user?.isAdmin);'));
  assert.ok(js.includes("SETTINGS_SECTIONS.filter(([id]) => id !== 'admin' || isAdmin)"), 'Admin section only for admins');
  assert.ok(js.includes('aria-label="Settings"'));
  // Theme/paper effective mapping + synced controls.
  assert.ok(js.includes('function effectiveThemeFor(theme, paperTint)'));
  assert.ok(js.includes('function isDarkUi()'));
  assert.ok(js.includes("paperTint: 'paper'"));
  // Library compact header/rows and single edit action.
  const libHtmlR2 = section(js, 'function renderLibraryPageHtml', 'function openLibrary');
  assert.ok(libHtmlR2.includes('profile-avatar-compact'));
  assert.ok(!libHtmlR2.includes('profile-topic-row'), 'library header should not repeat topic pill wall');
  assert.ok(!libHtmlR2.includes('Profile &amp; privacy'), 'duplicate profile edit action removed');
  assert.ok(libHtmlR2.includes('class="saved-card-info"') || js.includes('class="saved-card-info"'));
  // Mobile settings single scroll row + tune not clipped.
  assert.ok(css.includes('.tune-compact-actions {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 8px;\n  padding-top: 10px;\n  position: sticky;'));
  // Paper palettes define full surfaces for both tints.
  assert.ok(tokens.includes('html[data-paper="sepia"] {\n  color-scheme: light;\n  --bg-canvas:'));
  assert.ok(tokens.includes('html[data-paper="espresso"] {\n  color-scheme: dark;\n  --bg-canvas:'));
  // Reader/Aa parity CSS.
  assert.ok(css.includes('max-width: min(var(--reader-measure), 780px)'));
  const quoteCss = section(css, '.carousel-slide.is-quote-slide .slide-blockquote {', '.carousel-slide.is-code-slide');
  assert.ok(quoteCss.includes('font-family: var(--reader-font)'));
  assert.ok(quoteCss.includes('background: var(--accent-soft)'));
  assert.ok(quoteCss.includes('padding: 14px 16px'));
  assert.ok(section(css, '.segmented-row.is-font-grid {', '.seg-btn {').includes('repeat(5'));
  assert.ok(section(css, '#card-stage:not([data-slide="0"]) + .why-post-note {', '/* Reader shell polish */').includes('display: none'));
  assert.ok(css.includes('.search-input:focus-visible {\n  outline: 2px solid var(--accent);\n  outline-offset: 0;\n  border-radius: var(--radius-pill);'));
  // max-height queries stay descending and tighten on shorter screens.
  const idx820 = css.indexOf('@media (max-height: 820px)');
  const idx720 = css.indexOf('@media (max-height: 720px) and (max-width: 599px)');
  const idx700 = css.indexOf('@media (max-height: 700px)');
  const idx640 = css.indexOf('@media (max-height: 640px) and (max-width: 899px)');
  assert.ok(idx820 >= 0 && idx820 < idx720 && idx720 < idx700 && idx700 < idx640);
  assert.ok(section(css, '@media (max-height: 700px) {', '@media (min-width: 600px)').includes('max-height: 112px'));
  // Core key copy changes.
  assert.ok(!js.includes('Esc to return to stream'));
  assert.ok(!js.includes('OPML file too large (max 2 MB)'));
  assert.ok(js.includes('OPML file too large (max 4 MB)'));
  assert.ok(!js.includes('Download server export'));
}

// Round 2 reading/pagination/filter/copy polish.
{
  const folioSrc = section(js, 'function slideContentPageNumber', 'function slideAriaLabel');
  const folioLabel = new Function('slides', 'idx', `${folioSrc}; return folioCounterLabel(slides, idx);`);
  const slides = [
    { kind: 'content', blocks: [] },
    { kind: 'content', blocks: [] },
    { kind: 'content', blocks: [] },
    { kind: 'outtro', blocks: [] }
  ];
  assert.equal(folioLabel(slides, 0), 'COVER · 00/03');
  assert.equal(folioLabel(slides, 1), 'PAGE 1 OF 3');
  assert.equal(folioLabel(slides, 3), 'PAGE 3 OF 3');
  assert.equal(folioLabel(slides, 4), 'FINISHED');
  const single = [{ kind: 'content', blocks: [] }, { kind: 'outtro', blocks: [] }];
  assert.equal(folioLabel(single, 0), 'COVER · 00/01');
  assert.equal(folioLabel(single, 1), 'PAGE 1 OF 1');
  assert.equal(folioLabel(single, 0).split('/')[1], folioLabel(single, 1).split(' OF ')[1].padStart(2, '0'));

  assert.ok(js.includes('function renderLibraryFilterChipHtml()'));
  assert.ok(js.includes('Filtered by “${esc(query)}”'));
  assert.ok(js.includes('data-action="clear-saved-query"'));
  assert.ok(js.includes("case 'clear-saved-query':"));
  assert.ok(js.includes('id="library-filter-chip"'));
  assert.ok(css.includes('.saved-filter-chip'));

  assert.ok(!js.includes('Tune sheet'));
  assert.ok(js.includes("['T', 'Tune drawer']"));
  assert.ok(!js.includes('Amber Tide interface'));
  assert.ok(js.includes('Archival Paper and Espresso themes.'));
  assert.ok(!js.includes('Open blog page'));
  assert.ok(!js.includes('Nothing shared on this shelf yet.'));
}

console.log('frontend amber foundation tests passed');
