// Focused Playwright E2E smoke against a fresh isolated server (see tests/e2e_seed.py).
//
// CI (ubuntu-latest / Node 22):
//   npm install --no-save --no-package-lock playwright@1.66.0
//   npx playwright install --with-deps chromium
//   RIFFLE_DATA_DIR=/tmp/riffle-e2e PYTHONPATH=. python tests/e2e_seed.py
//   RIFFLE_DATA_DIR=/tmp/riffle-e2e RIFFLE_DISABLE_STARTUP_SYNC=1 PYTHONPATH=. \
//     python -m uvicorn backend.app:app --host 127.0.0.1 --port 8877 &
//   E2E_BASE_URL=http://127.0.0.1:8877 node tests/e2e_smoke.mjs
//
// Local dev without a repo package.json:
//   NODE_PATH=/path/to/playwright/node_modules \
//   PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/chrome \
//   E2E_BASE_URL=http://127.0.0.1:8877 node tests/e2e_smoke.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch (err) {
  console.error(
    'Could not load "playwright". In CI run `npm install --no-save --no-package-lock playwright@1.66.0`; locally set NODE_PATH to a playwright node_modules directory.'
  );
  throw err;
}

const BASE_URL = (process.env.E2E_BASE_URL || 'http://127.0.0.1:8877').replace(/\/+$/, '');
const EXECUTABLE_PATH = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined;
const PASSWORD = 'e2e-password-123';
const SEED_TITLES = [
  'A Quiet Walk Through the Small Web',
  'Reading the River After Rain',
  'Notes on Slow City Streets',
  'The Practice of Keeping a Notebook',
  'Mending the Everyday'
];

const errors = [];
const externalRequests = [];

function normalizeText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function collectErrors(page, label) {
  page.on('pageerror', (err) => errors.push(`${label}: pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`${label}: console.error: ${msg.text()}`);
  });
}

async function guardNetwork(context) {
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith(BASE_URL) || url.startsWith('data:') || url.startsWith('blob:')) {
      return route.continue();
    }
    externalRequests.push(url);
    return route.abort();
  });
}

async function step(name, fn) {
  process.stdout.write(`- ${name}\n`);
  await fn();
}

async function waitForSeedCard(page) {
  await page.waitForFunction(
    (titles) => {
      const stage = document.getElementById('card-stage');
      if (!stage) return false;
      const headline = stage.querySelector('.hero-headline-btn');
      const blog = stage.querySelector('.card-blog-title');
      if (!headline || !blog) return false;
      const title = (headline.textContent || '').replace(/\s+/g, ' ').trim();
      return titles.includes(title) && (blog.textContent || '').trim().length > 0;
    },
    SEED_TITLES,
    { timeout: 20000 }
  );
}

async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth
  }));
  assert.ok(
    metrics.documentWidth <= metrics.innerWidth + 1 && metrics.bodyWidth <= metrics.innerWidth + 1,
    `${label} horizontal overflow: ${JSON.stringify(metrics)}`
  );
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: EXECUTABLE_PATH
  });
  try {
    const desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await guardNetwork(desktopContext);
    const page = await desktopContext.newPage();
    collectErrors(page, 'desktop');

    await step('first-run setup', async () => {
      await page.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#auth-form[data-auth-mode="setup"]', { timeout: 15000 });
      assert.equal(await page.locator('#auth-setup-token').count(), 0);
      await page.fill('#auth-username', 'admin');
      await page.fill('#auth-display-name', 'E2E Admin');
      await page.fill('#auth-password', PASSWORD);
      await page.fill('#auth-confirm', PASSWORD);
      await page.click('#auth-form button[type="submit"]');
      await page.waitForSelector('#onboarding-title', { timeout: 15000 });
    });

    await step('onboarding + seeded stream card', async () => {
      await page.click('#view-onboarding [data-action="finish-onboarding"][data-skip="true"]');
      await page.waitForSelector('#card-stage', { state: 'visible', timeout: 15000 });
      await waitForSeedCard(page);
    });

    await step('card save + carousel slide', async () => {
      const saveResponse = page.waitForResponse((response) => {
        if (response.url() !== `${BASE_URL}/api/events` || response.request().method() !== 'POST') {
          return false;
        }
        try {
          const body = response.request().postDataJSON();
          return body?.signal === 'save' && response.ok();
        } catch {
          return false;
        }
      });
      await page.click('.card-dock [data-action="toggle-save"]');
      await saveResponse;
      await page.waitForSelector('.card-dock [data-action="toggle-save"][aria-pressed="true"]');

      const slideBar = page.locator('#card-stage .slide-bar[data-slide-index="1"]');
      const slideRail = page.locator('#card-stage .slide-rail');
      if (await slideBar.count()) {
        await slideBar.click();
      } else {
        assert.ok((await slideRail.count()) > 0, 'expected a slide bar or rail');
        await slideRail.focus();
        await page.keyboard.press('ArrowRight');
      }
      await page.waitForFunction(
        () => document.getElementById('card-stage')?.getAttribute('data-slide') === '1',
        null,
        { timeout: 5000 }
      );
    });

    await step('library route, tabs, reader origin', async () => {
      await page.click('.top-chrome [data-action="app-nav"][data-destination="library"]');
      await page.waitForURL((url) => url.pathname === '/library');
      await page.waitForSelector('.library-page-panel');
      assert.equal(await page.locator('.library-tab-btn').count(), 4);
      await page.waitForSelector('.saved-open-btn', { state: 'visible', timeout: 10000 });

      await page.click('.library-tab-btn[data-value="history"]');
      await page.waitForURL((url) => url.pathname === '/library/history');
      await page.waitForSelector('#library-tab-history[aria-selected="true"]');

      await page.click('.library-tab-btn[data-value="articles"]');
      await page.waitForURL((url) => url.pathname === '/library');
      await page.waitForSelector('.saved-open-btn', { state: 'visible', timeout: 10000 });

      const savedTitle = normalizeText(await page.locator('.saved-card-title').first().textContent());
      assert.ok(SEED_TITLES.includes(savedTitle), `unexpected saved card title: ${savedTitle}`);
      await page.click('.saved-open-btn');
      await page.waitForURL((url) => /^\/articles\/[^/]+$/.test(url.pathname));
      await page.waitForSelector('.reader-overlay', { state: 'visible' });
      assert.equal(normalizeText(await page.locator('#reader-article-title').textContent()), savedTitle);
      const backLabel = normalizeText(await page.locator('.reader-back-btn').textContent());
      assert.ok(backLabel.includes('Back to Library'), `reader back label was "${backLabel}"`);

      await page.click('.reader-back-btn');
      await page.waitForSelector('.library-page-panel', { state: 'visible' });
      await page.waitForURL((url) => url.pathname === '/library');
      assert.equal(await page.locator('.reader-overlay').count(), 0);
    });

    await step('settings route + section switching', async () => {
      await page.goto(`${BASE_URL}/settings/reading`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.settings-page-panel', { timeout: 15000 });
      await page.waitForSelector('#settings-reading-title', { state: 'visible' });
      assert.equal(await page.locator('.settings-nav-btn').count(), 6);
      await page.click('.settings-nav-btn[data-section="feeds"]');
      await page.waitForSelector('#settings-feeds-title', { state: 'visible' });
      assert.equal(new URL(page.url()).pathname, '/settings/feeds');
      await page.click('.settings-nav-btn[data-section="profile"]');
      await page.waitForSelector('#settings-profile-title', { state: 'visible' });
      assert.equal(new URL(page.url()).pathname, '/settings/profile');
    });

    await step('discover hub, pack, and deck routes', async () => {
      await page.goto(`${BASE_URL}/discover`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.discovery-page-panel', { timeout: 15000 });
      await page.waitForSelector('#discovery-page-title', { state: 'visible' });
      await page.waitForSelector('.hub-pack-card', { state: 'visible', timeout: 10000 });

      await page.locator('.hub-pack-btn').first().click();
      await page.waitForURL((url) => /^\/discover\/packs\/[^/]+$/.test(url.pathname));
      await page.waitForFunction(
        () => {
          const title = document.getElementById('pack-page-title');
          const list = document.querySelector('.pack-feeds-list');
          return title && !/Loading pack/i.test(title.textContent || '') && list && list.children.length > 0;
        },
        null,
        { timeout: 10000 }
      );

      await page.goto(`${BASE_URL}/discover/deck`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.discovery-subpage-panel', { timeout: 15000 });
      await page.waitForFunction(
        () => {
          const title = document.getElementById('deck-page-title');
          return title && !/Shuffling today/i.test(title.textContent || '');
        },
        null,
        { timeout: 10000 }
      );
      assert.equal(await page.locator('.deck-controls .deck-control-btn').count(), 3);
      await page.waitForSelector('.deck-card', { state: 'visible', timeout: 10000 });
      assert.equal(await page.locator('.hub-error-card').count(), 0);
    });

    await step('blog page + scoped stream', async () => {
      await page.goto(`${BASE_URL}/blogs/low-tech-magazine`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.blog-page-panel', { timeout: 15000 });
      await page.waitForFunction(
        () => (document.getElementById('blog-page-title')?.textContent || '').includes('Low-Tech Magazine'),
        null,
        { timeout: 10000 }
      );
      assert.equal(await page.locator('.creator-tabs .creator-tab-btn').count(), 2);
      await page.click('.creator-tab-btn[data-value="blogroll"]');
      await page.waitForSelector('#creator-tab-blogroll[aria-selected="true"]');
      await page.click('.creator-tab-btn[data-value="posts"]');
      await page.waitForSelector('#creator-tab-posts[aria-selected="true"]');

      await page.click('.creator-actions [data-action="enter-blog-stream"]');
      await page.waitForURL(
        (url) => url.pathname === '/feeds/low-tech-magazine' && url.searchParams.get('stream') === '1'
      );
      await page.waitForSelector('.top-chrome.is-scoped', { state: 'visible', timeout: 15000 });
      await page.waitForSelector('#card-stage', { state: 'visible', timeout: 15000 });
      await page.waitForFunction(
        () =>
          (document.querySelector('.card-blog-title')?.textContent || '')
            .replace(/\s+/g, ' ')
            .trim() === 'Low-Tech Magazine',
        null,
        { timeout: 10000 }
      );
    });

    await step('mobile bottom nav + no horizontal overflow', async () => {
      const storageState = await desktopContext.storageState();
      const mobileContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 1,
        storageState
      });
      await guardNetwork(mobileContext);
      const mobilePage = await mobileContext.newPage();
      collectErrors(mobilePage, 'mobile');

      await mobilePage.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
      await mobilePage.waitForSelector('#card-stage', { state: 'visible', timeout: 15000 });
      await mobilePage.waitForSelector('.stream-shell > .mobile-bottom-tabs', { state: 'visible' });
      const tabs = await mobilePage
        .locator('.stream-shell > .mobile-bottom-tabs .mobile-bottom-tab')
        .evaluateAll((nodes) =>
          nodes.map((node) => {
            const rect = node.getBoundingClientRect();
            return { label: (node.textContent || '').trim(), width: rect.width, height: rect.height };
          })
        );
      assert.equal(tabs.length, 4);
      for (const tab of tabs) {
        assert.ok(tab.height >= 43.5, `mobile tab ${tab.label} is only ${tab.height}px tall`);
      }
      await assertNoHorizontalOverflow(mobilePage, 'mobile stream');

      await mobilePage.click('.stream-shell > .mobile-bottom-tabs [data-destination="discover"]');
      await mobilePage.waitForURL((url) => url.pathname === '/discover');
      await mobilePage.waitForSelector('.discovery-page-panel', { state: 'visible' });
      await mobilePage.waitForSelector('.discovery-page-panel .mobile-bottom-tabs', { state: 'visible' });
      await mobilePage.waitForSelector('.hub-pack-card', { state: 'visible', timeout: 10000 });
      await assertNoHorizontalOverflow(mobilePage, 'mobile discover');
      await mobileContext.close();
    });

    await page.waitForTimeout(200);
    assert.deepEqual(externalRequests, [], `unexpected external requests: ${externalRequests.join(', ')}`);
    assert.deepEqual(errors, [], `browser errors:\n${errors.join('\n')}`);
    console.log('E2E smoke passed (desktop + mobile)');
  } catch (err) {
    if (errors.length) console.error(`Browser errors:\n${errors.join('\n')}`);
    if (externalRequests.length) console.error(`External requests:\n${externalRequests.join('\n')}`);
    throw err;
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exitCode = 1;
});
