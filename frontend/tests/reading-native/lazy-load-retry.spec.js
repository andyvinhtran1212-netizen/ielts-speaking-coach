// LAZY-LOAD-RETRY-1 (#463 / D-525) — production Next.js ChunkLoadError recovery
// on the Reading native exam room using `reading-native-harness.js`.
//
// Run via `playwright.reading-native.config.js` against a production build
// (`npm run build && npx playwright test -c playwright.reading-native.config.js tests/reading-native/lazy-load-retry.spec.js`).
//
// Optional env var:
//   LAZY_RETRY_SCREENSHOT_DIR  Directory to save 390px and 1280px error screenshots.
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const {
  ATTEMPT,
  installReadingHarness,
  resumeTest,
} = require('./reading-native-harness');

const ROUTE = '/reading/exam/session?test_id=RD-NATIVE-1';
const CHUNK_RE = /\/_next\/static\/chunks\/.*\.js(?:\?|$)/i;
const READING_CHUNK_RE = /\/_next\/static\/chunks\/.*(reading|exam|session).*\.js(?:\?|$)/i;
const SCREENSHOT_DIR = process.env.LAZY_RETRY_SCREENSHOT_DIR || '';

test('blocks Reading route JS chunk -> shows RouteError -> unblocks -> reload restores existing attempt without creating a new attempt', async ({ page }) => {
  const seenChunks = new Set();
  const blockedChunkUrls = [];
  const reloadedChunkStatuses = new Map();
  let reloadPhase = false;

  page.on('response', (res) => {
    const url = res.url();
    if (!reloadPhase && CHUNK_RE.test(url)) {
      seenChunks.add(url);
    }
    if (reloadPhase && blockedChunkUrls.includes(url)) {
      reloadedChunkStatuses.set(url, res.status());
    }
  });

  const started = new Date(Date.now() - 10_000).toISOString();
  const { calls } = await installReadingHarness(page, {
    route: ROUTE,
    inProgress: {
      attempt_id: ATTEMPT,
      started_at: started,
      time_limit_minutes: 60,
      answers: [{ q_num: 1, user_answer: 'saved draft' }],
    },
  });

  // Prefer Reading-named route chunks; fall back to matching any non-empty chunk URL seen on boot.
  const readingChunks = [...seenChunks].filter((url) => READING_CHUNK_RE.test(url));
  const targetChunkSet = new Set(readingChunks.length > 0 ? readingChunks : []);
  const chunkMatcher = (url) => {
    const href = typeof url === 'string' ? url : url.toString();
    if (targetChunkSet.size > 0) return targetChunkSet.has(href);
    return READING_CHUNK_RE.test(href);
  };

  const chunkAbortHandler = (route) => {
    blockedChunkUrls.push(route.request().url());
    return route.abort('failed');
  };
  await page.route(chunkMatcher, chunkAbortHandler);

  await page.goto(ROUTE, { waitUntil: 'domcontentloaded' });

  const errorHeading = page.getByRole('heading', { name: 'Chưa tải được trang này' });
  const reloadButton = page.getByRole('button', { name: 'Tải lại trang' });
  await expect(errorHeading).toBeVisible();
  await expect(reloadButton).toBeVisible();
  expect(blockedChunkUrls.length).toBeGreaterThan(0);

  if (SCREENSHOT_DIR) {
    for (const vp of [
      { name: '390', width: 390, height: 844 },
      { name: '1280', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, `lazy-load-retry-463-${vp.name}.png`),
        fullPage: true,
      });
    }
  }

  // Unblock Reading chunks and click "Tải lại trang".
  await page.unroute(chunkMatcher, chunkAbortHandler);
  reloadPhase = true;
  await Promise.all([
    page.waitForEvent('load'),
    reloadButton.click(),
  ]);

  const afterUrl = new URL(page.url());
  expect(afterUrl.pathname).toBe('/reading/exam/session');
  expect(afterUrl.search).toBe('?test_id=RD-NATIVE-1');
  await expect(errorHeading).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Native Reading fixture' })).toBeVisible();

  await resumeTest(page);
  await expect(page.getByLabel('Answer 1')).toHaveValue('saved draft');

  // Reloading must resume the existing attempt and never POST a new /attempts row.
  expect(calls.some((call) => call.method === 'POST' && call.path.endsWith('/attempts'))).toBe(false);
  for (const status of reloadedChunkStatuses.values()) {
    expect(status).toBe(200);
  }
});
