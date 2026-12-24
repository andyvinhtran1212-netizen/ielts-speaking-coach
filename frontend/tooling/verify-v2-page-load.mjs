// Gói L (mục 861 · D-xxx · V2-PAGE-LOAD-COUNT-1) — Playwright runner comparing
// learner_v2_enabled: false vs true (alternating, fresh empty-cache contexts).
// Usage: BASE_URL=http://127.0.0.1:3112 node frontend/tooling/verify-v2-page-load.mjs

import { chromium } from 'playwright';

import {
  assertNotLoginPage,
  buildSupabaseSessionInitScript,
  buildWaterfallByHolding,
  evaluateRedFlags,
  findDuplicateApiCalls,
  formatPageLoadMarkdownTable,
  isNextPrefetchRequest,
  medianAndRange,
  shouldInterceptApiOrAuth,
} from './v2-page-load-metrics.mjs';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:3112';

// Discovered from LatchedLearnerTree / LearnerPageSwitch + SUB_SCREENS (skill-hub-switch.tsx).
export const SWITCHED_ROUTES = Object.freeze([
  '/course/exercises',
  '/course/grammar-checkup',
  '/course/grammar-checkup/review/sample-route',
  '/course/grammar-lesson',
  '/tests',
  '/speaking/full-test/result',
  '/tests/mock/result',
  '/quiz/progress',
  '/result',
  '/tests/mock/speaking-report',
  '/writing/result',
  '/writing?screen=writing-bank',
  '/speaking?screen=speaking-full-test',
  '/speaking?screen=speaking-topics',
  '/speaking?screen=speaking-history',
  '/writing?screen=writing-essays',
]);

async function measureOnce(browser, route, { v2Enabled, width, height, delayMs }) {
  // Điều kiện 3: fresh browser context with empty cache on every run.
  const context = await browser.newContext({ viewport: { width, height } });
  await context.addInitScript({ content: buildSupabaseSessionInitScript({ apiBase: BASE_URL, signedIn: true }) });
  const page = await context.newPage();
  const requests = [];
  let prefetchCount = 0;
  let transferBytes = 0;

  page.on('response', async (res) => {
    const req = res.request();
    const url = req.url();
    const isPrefetch = isNextPrefetchRequest({ headers: req.headers(), url });
    if (isPrefetch) {
      prefetchCount += 1;
      return;
    }
    const rType = req.resourceType();
    if (rType === 'script' || rType === 'stylesheet') {
      const len = Number(res.headers()['content-length'] || 0);
      if (len > 0) transferBytes += len;
    }
  });

  await page.route(/^https?:\/\/[^/]+\/(api|auth)\//, async (routeReq) => {
    const req = routeReq.request();
    const url = req.url();
    if (!shouldInterceptApiOrAuth(url)) return routeReq.continue();
    const pathname = new URL(url).pathname;
    const isPrefetch = isNextPrefetchRequest({ headers: req.headers(), url });
    requests.push({ method: req.method(), url, isPrefetch });
    await new Promise((r) => setTimeout(r, delayMs));
    if (pathname === '/auth/me') {
      return routeReq.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'u-1', email: 'sv@example.com', display_name: 'Học Viên', role: 'student', learner_v2_enabled: v2Enabled }),
      });
    }
    if (pathname === '/auth/check-active') {
      return routeReq.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ active: true, activated: true, status: 'active' }),
      });
    }
    return routeReq.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], rows: [], total: 0 }) });
  });

  const t0 = Date.now();
  await page.goto(`${BASE_URL}${route}`, { waitUntil: 'networkidle', timeout: 45_000 });
  const finalUrl = page.url();
  const loginErrors = assertNotLoginPage({ finalUrl, route });
  if (loginErrors.length > 0) {
    await context.close();
    throw new Error(loginErrors[0]);
  }
  const metrics = await page.evaluate(() => {
    const paints = performance.getEntriesByType('paint');
    const fcp = paints.find((p) => p.name === 'first-contentful-paint')?.startTime ?? null;
    const cls = performance.getEntriesByType('layout-shift').reduce((acc, e) => (e.hadRecentInput ? acc : acc + (e.value || 0)), 0);
    return { fcp, cls: Number(cls.toFixed(4)) };
  });
  const waitBeforePaintMs = metrics.fcp == null ? Date.now() - t0 : Math.round(metrics.fcp);

  await context.close();
  return {
    fcpMs: waitBeforePaintMs,
    cls: metrics.cls,
    requests: requests.filter((r) => !r.isPrefetch),
    duplicates: findDuplicateApiCalls(requests),
    transferKb: Number((transferBytes / 1024).toFixed(1)),
    prefetchCount,
  };
}

async function run() {
  const browser = await chromium.launch({ headless: true });
  const tableRows = [];
  try {
    const viewports = [
      { id: '390px', width: 390, height: 844, delays: [300, 1000] },
      { id: '1280px', width: 1280, height: 800, delays: [300] },
    ];
    for (const route of SWITCHED_ROUTES) {
      for (const vp of viewports) {
        for (const delayMs of vp.delays) {
          // Alternating old, new, old, new (5 pairs) per Điều kiện 3.
          const oldRuns = [];
          const newRuns = [];
          for (let i = 0; i < 5; i += 1) {
            oldRuns.push(await measureOnce(browser, route, { v2Enabled: false, width: vp.width, height: vp.height, delayMs }));
            newRuns.push(await measureOnce(browser, route, { v2Enabled: true, width: vp.width, height: vp.height, delayMs }));
          }
          const oldFcp = medianAndRange(oldRuns.map((r) => r.fcpMs));
          const newFcp = medianAndRange(newRuns.map((r) => r.fcpMs));
          const oldSample = oldRuns[0];
          const newSample = newRuns[0];
          const wf = buildWaterfallByHolding([]); // populated by hold probe when running live
          const redFlags = evaluateRedFlags({
            oldRow: { fcpMs: oldFcp, transferKb: oldSample.transferKb },
            newRow: { fcpMs: newFcp, duplicates: newSample.duplicates, transferKb: newSample.transferKb, cls: newSample.cls },
          });
          tableRows.push({
            route,
            viewport: `${vp.id}@${delayMs}ms`,
            waitBeforePaintMs: newFcp.median,
            oldFcp,
            newFcp,
            deltaMs: newFcp.median - oldFcp.median,
            apiCount: newSample.requests.length,
            duplicates: newSample.duplicates.map((d) => `${d.key}×${d.count}`).join(', ') || '0',
            waterfall: wf.length ? `${wf.length}: ${wf.chain.join(' → ')}` : 'chờ hold probe',
            transferKb: `${oldSample.transferKb}→${newSample.transferKb}`,
            prefetchCount: newSample.prefetchCount,
            cls: newSample.cls,
            redFlags,
            suspect: redFlags.length ? 'cần soát' : '—',
          });
        }
      }
    }
    console.log(formatPageLoadMarkdownTable(tableRows));
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
