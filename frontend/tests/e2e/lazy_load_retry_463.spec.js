// LAZY-LOAD-RETRY-1 (#463 / D-525) — production Next.js build chunk-failure recovery.
//
// NOTE: This spec targets a REAL production Next.js build (`next build && next start`
// or a staging/preview deployment) and MUST NOT run against the static `http.server`
// fixture harness in `playwright.config.js`.
//
// Status: written inside a sandbox that blocks `next/font/google` (no network) and has
// no `ms-playwright` browser cache; NOT executed against a real production build yet.
// Run on a production build / preview by Phản biện or Thanh tra:
//
//   PLAYWRIGHT_BASE_URL=http://127.0.0.1:3000 \
//   LAZY_RETRY_TARGET_PATH='/reading/exam/session?attempt_id=<existing-attempt-id>' \
//   npx playwright test tests/e2e/lazy_load_retry_463.spec.js --project=chromium
//
// Optional env vars:
//   LAZY_RETRY_CHUNK_REGEX   Regex matching the route chunk URL(s) to abort
//                            (default: /_next\/static\/chunks\/.*(reading|exam|session|quiz|practice)/i)
//   LAZY_RETRY_SCREENSHOT_DIR  Directory to save 390px and 1280px error screenshots.
const path = require('node:path');
const { test, expect } = require('@playwright/test');

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || '';
const TARGET_PATH = process.env.LAZY_RETRY_TARGET_PATH || '/reading/exam/session?attempt_id=demo-463';
const CHUNK_PATTERN = new RegExp(
  process.env.LAZY_RETRY_CHUNK_REGEX || '_next/static/chunks/.*(reading|exam|session|quiz|practice)',
  'i',
);
const SCREENSHOT_DIR = process.env.LAZY_RETRY_SCREENSHOT_DIR || '';
const ATTEMPT_CREATE_RE = /\/(sessions|attempts|start)(\?|$)/i;

test.describe('LAZY-LOAD-RETRY-1 (#463) production ChunkLoadError recovery', () => {
  test.skip(
    !BASE_URL,
    'Requires PLAYWRIGHT_BASE_URL pointing at a real production Next.js build (next build && next start).',
  );

  test('blocks route JS chunk -> shows RouteError -> unblocks -> reload restores exact URL without creating a new attempt', async ({ page }) => {
    const blockedChunkUrls = [];
    const postAttemptRequests = [];
    let reloadPhase = false;
    const reloadedChunkStatuses = [];

    page.on('request', (req) => {
      if (reloadPhase && req.method() === 'POST' && ATTEMPT_CREATE_RE.test(req.url())) {
        postAttemptRequests.push(req.url());
      }
    });
    page.on('response', (res) => {
      if (reloadPhase && blockedChunkUrls.includes(res.url())) {
        reloadedChunkStatuses.push({ url: res.url(), status: res.status() });
      }
    });

    const chunkRouteHandler = (route) => {
      blockedChunkUrls.push(route.request().url());
      return route.abort('failed');
    };
    await page.route(CHUNK_PATTERN, chunkRouteHandler);

    const targetUrl = new URL(TARGET_PATH, BASE_URL);
    await page.goto(targetUrl.toString(), { waitUntil: 'domcontentloaded' });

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
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow).toBeLessThanOrEqual(0);
        await page.screenshot({
          path: path.join(SCREENSHOT_DIR, `lazy-load-retry-463-${vp.name}.png`),
          fullPage: true,
        });
      }
    }

    // Unblock route chunks and click "Tải lại trang".
    await page.unroute(CHUNK_PATTERN, chunkRouteHandler);
    reloadPhase = true;
    await Promise.all([
      page.waitForEvent('load'),
      reloadButton.click(),
    ]);

    const afterUrl = new URL(page.url());
    expect(afterUrl.pathname).toBe(targetUrl.pathname);
    expect(afterUrl.search).toBe(targetUrl.search);
    await expect(errorHeading).toHaveCount(0);
    expect(postAttemptRequests).toEqual([]);
    for (const entry of reloadedChunkStatuses) {
      expect(entry.status).toBe(200);
    }
  });
});
