// Gói L (mục 861 · D-xxx · V2-PAGE-LOAD-COUNT-1) — Playwright runner comparing
// learner_v2_enabled: false vs true (alternating, 2 loads per browser context).
// Includes all 5 audit fixes A-E from 861-ket-qua-chay-lan-2.md.
// Usage: BASE_URL=http://127.0.0.1:3112 node frontend/tooling/verify-v2-page-load.mjs

import { chromium } from 'playwright';

import {
  assertRouteStayedPut,
  buildFixtureApiResponse,
  buildPageLoadObserverInitScript,
  buildSupabaseSessionInitScript,
  buildWaterfallByHolding,
  evaluateRedFlags,
  findDuplicateApiCalls,
  formatPageLoadMarkdownTable,
  isNextPrefetchRequest,
  isTelemetryRequest,
  maxValue,
  medianAndRange,
  medianFloat,
  shouldInterceptApiOrAuth,
  summarizeSurfaceTimeline,
} from './v2-page-load-metrics.mjs';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:3112';

// Fix B: real query parameter names matching 861-ket-qua-chay-lan-2.md so pages stay put.
export const SWITCHED_ROUTES = Object.freeze([
  '/course/exercises?bank=sample-bank-861',
  '/course/grammar-checkup',
  '/course/grammar-checkup/review/sample-route',
  '/course/grammar-lesson?assignment_item=sample-item-861',
  '/tests',
  '/speaking/full-test/result?p1=p1-sample-861&p2=p2-sample-861&p3=p3-sample-861',
  '/tests/mock/result?sitting=sit-sample-861',
  '/quiz/progress',
  '/result?session_id=sp-sample-861',
  '/tests/mock/speaking-report?sitting=sit-sample-861',
  '/writing/result?essay_id=essay-sample-861',
  '/listening',
  '/speaking',
  '/speaking?tab=fulltest',
  '/speaking?tab=practice',
  '/speaking?tab=history',
  '/writing/dashboard',
  '/writing/dashboard?tab=prompt-bank',
  '/writing/dashboard?tab=essays',
]);

// Known switch/suspense locations.
export const ROUTE_SUSPECT_SOURCES = Object.freeze({
  '/course/exercises?bank=sample-bank-861': 'app/(authed)/course/exercises/course-exercises-switch.tsx:25',
  '/course/grammar-checkup': 'app/(authed)/course/grammar-checkup/grammar-checkup-switch.tsx:20',
  '/course/grammar-checkup/review/sample-route': 'app/(authed)/course/grammar-checkup/review/[routeId]/review-route-switch.tsx:13',
  '/tests': 'app/(authed-full-test)/tests/tests-tree-switch.tsx:13',
  '/quiz/progress': 'app/(authed-quiz-progress)/quiz/progress/quiz-progress-switch.tsx:13',
  '/listening': 'components/learner/skill-hub/skill-hub-switch.tsx:79',
  '/speaking': 'components/learner/skill-hub/skill-hub-switch.tsx:79',
  '/speaking?tab=fulltest': 'components/learner/skill-hub/skill-hub-switch.tsx:30',
  '/speaking?tab=practice': 'components/learner/skill-hub/skill-hub-switch.tsx:33',
  '/speaking?tab=history': 'components/learner/skill-hub/skill-hub-switch.tsx:36',
  '/writing/dashboard': 'components/learner/skill-hub/skill-hub-switch.tsx:79',
  '/writing/dashboard?tab=prompt-bank': 'components/learner/skill-hub/skill-hub-switch.tsx:29',
  '/writing/dashboard?tab=essays': 'components/learner/skill-hub/skill-hub-switch.tsx:39',
});

async function createMeasuredContext(browser, { v2Enabled, width, height, delayMs }) {
  const context = await browser.newContext({ viewport: { width, height } });
  await context.addInitScript({ content: buildSupabaseSessionInitScript({ apiBase: BASE_URL, signedIn: true }) });
  await context.addInitScript({ content: buildPageLoadObserverInitScript() });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');

  const state = {
    requests: [],
    prefetchCount: 0,
    transferBytes: 0,
    navId: 0,
    kindByReqId: new Map(),
    holdPath: null,
    releaseHold: null,
  };

  cdp.on('Network.responseReceived', (e) => {
    state.kindByReqId.set(e.requestId, e.type);
  });
  cdp.on('Network.loadingFinished', (e) => {
    if (/Script|Stylesheet/.test(state.kindByReqId.get(e.requestId) || '')) {
      state.transferBytes += Number(e.encodedDataLength || 0);
    }
  });
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) state.navId += 1;
  });
  page.on('request', (req) => {
    if (isNextPrefetchRequest({ headers: req.headers(), url: req.url() })) {
      state.prefetchCount += 1;
    }
  });

  // Fix B: intercept /api/, /auth/ AND /sessions/
  await page.route(/^https?:\/\/[^/]+\/(api|auth|sessions)\//, async (routeReq) => {
    const req = routeReq.request();
    const url = req.url();
    if (!shouldInterceptApiOrAuth(url)) return routeReq.continue();
    const pathname = new URL(url).pathname;
    const isPrefetch = isNextPrefetchRequest({ headers: req.headers(), url });
    if (!isPrefetch && !isTelemetryRequest(url)) {
      state.requests.push({ method: req.method(), url: pathname, isPrefetch, navId: state.navId });
    }
    if (state.holdPath && pathname === state.holdPath) {
      await new Promise((resolve) => {
        state.releaseHold = resolve;
      });
    } else {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    return routeReq.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(buildFixtureApiResponse(pathname, v2Enabled)),
    }).catch(() => {});
  });

  return { context, page, state };
}

/** Fix E: wait until page text & aria-busy stay unchanged for `quietMs` (1000 ms). */
async function waitUntilTextStable(page, { quietMs = 1000, pollMs = 100, maxWaitMs = 12_000 } = {}) {
  const start = Date.now();
  let lastKey = null;
  let stableSince = start;
  while (Date.now() - start < maxWaitMs) {
    const cur = await page.evaluate(() => (window.__t ? String(window.__t[0] || '') : '')).catch(() => '');
    const now = Date.now();
    if (cur !== lastKey) {
      lastKey = cur;
      stableSince = now;
    } else if (now - stableSince >= quietMs) {
      return;
    }
    await page.waitForTimeout(pollMs);
  }
}

async function navigateAndMeasure(page, state, route, delayMs) {
  state.requests = [];
  state.prefetchCount = 0;
  state.transferBytes = 0;
  state.navId = 0;

  const t0 = Date.now();
  await page.goto(`${BASE_URL}${route}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await waitUntilTextStable(page, { quietMs: 1000, maxWaitMs: Math.max(10_000, delayMs * 10) });
  const finalUrl = page.url();
  // Fix B: fail loudly (HỎNG) if final pathname differs from opened route pathname.
  const routeErrors = assertRouteStayedPut({ finalUrl, route });
  if (routeErrors.length > 0) throw new Error(routeErrors[0]);

  const metrics = await page.evaluate(() => ({
    timeline: window.__m || [],
    cls: Number((window.__cls || 0).toFixed(4)),
    settledMs: Number(window.__t?.[1] || 0),
  }));
  const elapsed = Date.now() - t0;
  const surface = summarizeSurfaceTimeline(metrics.timeline, elapsed);

  return {
    settledMs: metrics.settledMs || elapsed,
    blankMs: surface.blankMs,
    oldFlashMs: surface.oldFlashMs,
    cls: metrics.cls,
    requests: state.requests.filter((r) => !r.isPrefetch),
    duplicates: findDuplicateApiCalls(state.requests),
    transferKb: Number((state.transferBytes / 1024).toFixed(1)),
    prefetchCount: state.prefetchCount,
  };
}

/**
 * Fix C: causal waterfall probe — hold EACH API path ONE AT A TIME for `delayMs * 3`,
 * record which other API paths only fire after release, then build longest chain.
 */
async function probeWaterfallByHolding(browser, route, apiPaths, { v2Enabled, width, height, delayMs }) {
  const uniquePaths = [...new Set(apiPaths)].filter((p) => !isTelemetryRequest(p));
  const holdMs = delayMs * 3;
  const edges = [];

  for (const target of uniquePaths) {
    const { context, page, state } = await createMeasuredContext(browser, { v2Enabled, width, height, delayMs });
    try {
      state.holdPath = target;
      const navPromise = page.goto(`${BASE_URL}${route}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(holdMs);
      const beforeRelease = new Set(state.requests.map((r) => r.url));
      state.holdPath = null;
      if (state.releaseHold) state.releaseHold();
      await navPromise;
      await waitUntilTextStable(page, { quietMs: 1000, maxWaitMs: Math.max(8000, delayMs * 8) });
      for (const r of state.requests) {
        if (r.url !== target && !beforeRelease.has(r.url)) {
          edges.push({ from: target, to: r.url });
        }
      }
    } finally {
      await context.close();
    }
  }
  return buildWaterfallByHolding(edges);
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
          // Alternating old, new, old, new (3 pairs), each context opened twice (lan 1 cold, lan 2 warm).
          const oldByLan = { 1: [], 2: [] };
          const newByLan = { 1: [], 2: [] };
          for (let i = 0; i < 3; i += 1) {
            for (const v2Enabled of [false, true]) {
              const { context, page, state } = await createMeasuredContext(browser, { v2Enabled, width: vp.width, height: vp.height, delayMs });
              try {
                for (const lan of [1, 2]) {
                  const res = await navigateAndMeasure(page, state, route, delayMs);
                  (v2Enabled ? newByLan : oldByLan)[lan].push(res);
                }
              } finally {
                await context.close();
              }
            }
          }
          const observedPaths = newByLan[1][0]?.requests.map((r) => r.url) || [];
          const wf = await probeWaterfallByHolding(browser, route, observedPaths, { v2Enabled: true, width: vp.width, height: vp.height, delayMs });
          for (const lan of [1, 2]) {
            const oldRuns = oldByLan[lan];
            const newRuns = newByLan[lan];
            // Fix A: compare settledMs vs settledMs
            const oldSettled = medianAndRange(oldRuns.map((r) => r.settledMs));
            const newSettled = medianAndRange(newRuns.map((r) => r.settledMs));
            // Fix D: use median for transferKb and max for CLS in BOTH columns and red flags
            const oldKb = medianFloat(oldRuns.map((r) => r.transferKb));
            const newKb = medianFloat(newRuns.map((r) => r.transferKb));
            const newClsMax = maxValue(newRuns.map((r) => r.cls));
            const newSample = newRuns[0];
            const redFlags = evaluateRedFlags({
              oldRow: { settledMs: oldSettled, transferKb: oldKb },
              newRow: { settledMs: newSettled, duplicates: newSample.duplicates, transferKb: newKb, cls: newClsMax },
            });
            tableRows.push({
              route,
              viewport: `${vp.id}@${delayMs}ms`,
              lan,
              blankMs: medianAndRange(newRuns.map((r) => r.blankMs)).median,
              oldFlashMs: medianAndRange(newRuns.map((r) => r.oldFlashMs)).median,
              oldSettled,
              newSettled,
              deltaMs: newSettled.median - oldSettled.median,
              apiCount: newSample.requests.length,
              duplicates: newSample.duplicates.map((d) => `${d.key}×${d.count}`).join(', ') || '0',
              waterfall: wf.length ? `${wf.length}: ${wf.chain.join(' → ')}` : '0',
              transferKb: `${oldKb}→${newKb}`,
              prefetchCount: newSample.prefetchCount,
              cls: newClsMax,
              redFlags,
              suspect: ROUTE_SUSPECT_SOURCES[route] || (redFlags.length ? 'cần soát' : '—'),
            });
          }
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
