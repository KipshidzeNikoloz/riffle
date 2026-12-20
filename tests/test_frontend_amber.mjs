import assert from 'node:assert/strict';
import fs from 'node:fs';

const tokens = fs.readFileSync(new URL('../web/styles/tokens.css', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../web/styles/app.css', import.meta.url), 'utf8');
const js = fs.readFileSync(new URL('../web/src/app.js', import.meta.url), 'utf8');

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
  'Swipe for gallery',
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
assert.ok(topicsRow.includes('aria-pressed="true"'));
assert.ok(js.includes('class="mobile-gesture-row" aria-hidden="true"'));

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
  'min-height: var(--size-chip-hit)'
]) {
  assert.ok(css.includes(marker), `app.css missing ${marker}`);
}
assert.ok(!css.includes('.river-footer'));

console.log('frontend amber foundation tests passed');
