// Gói L (mục 861 · D-xxx · V2-PAGE-LOAD-COUNT-1) — Playwright runner comparing
// learner_v2_enabled: false vs true (alternating, 2 loads per browser context).
// Includes all 5 audit fixes A-E from 861-ket-qua-chay-lan-2.md.
// Usage: BASE_URL=http://127.0.0.1:3112 node frontend/tooling/verify-v2-page-load.mjs
//   ROUTES=/tests,/quiz/progress   only routes starting with one of these
//   CHROMIUM_EXECUTABLE=/path      browser to use when Playwright's own is missing

import { chromium } from 'playwright';

import {
  API_URL,
  assertRouteStayedPut,
  detectUnmeasuredPage,
  isPageSettled,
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
  '/course/grammar-checkup/review/sample-route?session=ses-sample-861',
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
  '/course/grammar-checkup/review/sample-route?session=ses-sample-861': 'app/(authed)/course/grammar-checkup/review/[routeId]/review-route-switch.tsx:13',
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
    heldReleases: [],
    inFlight: 0,
    heldNow: 0,
    lastActivityAt: Date.now(),
  };

  cdp.on('Network.responseReceived', (e) => {
    state.kindByReqId.set(e.requestId, e.type);
  });
  cdp.on('Network.loadingFinished', (e) => {
    if (/Script|Stylesheet/.test(state.kindByReqId.get(e.requestId) || '')) {
      state.transferBytes += Number(e.encodedDataLength || 0);
    }
  });
  page.on('request', (req) => {
    // A new document only: history.replaceState also fires "framenavigated" and
    // would split one load in two, hiding a real duplicate call.
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) state.navId += 1;
    if (isNextPrefetchRequest({ headers: req.headers(), url: req.url() })) {
      state.prefetchCount += 1;
    }
  });

  // Fix B: intercept /api/, /auth/ AND /sessions/
  await page.route(API_URL, async (routeReq) => {
    const req = routeReq.request();
    const url = req.url();
    if (!shouldInterceptApiOrAuth(url)) return routeReq.continue();
    const { pathname, search } = new URL(url);
    const address = pathname + search;
    const isPrefetch = isNextPrefetchRequest({ headers: req.headers(), url });
    const counted = !isPrefetch && !isTelemetryRequest(url);
    if (counted) {
      state.requests.push({ method: req.method(), url: address, isPrefetch, navId: state.navId });
      state.inFlight += 1;
      state.lastActivityAt = Date.now();
    }
    try {
      if (state.holdPath && address === state.holdPath) {
        state.heldNow += 1;
        await new Promise((resolve) => { state.heldReleases.push(resolve); });
        state.heldNow -= 1;
      } else {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      await routeReq.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(buildFixtureApiResponse(pathname, v2Enabled, search)),
      }).catch(() => {});
    } finally {
      if (counted) {
        state.inFlight -= 1;
        state.lastActivityAt = Date.now();
      }
    }
  });

  return { context, page, state };
}

/**
 * Wait until the page is done: text unchanged AND no API call still running, both
 * for `quietMs`. Text alone is not enough: "Đang mở…" also stays unchanged while a
 * slow call runs. Calls held by the waterfall probe do not count as running.
 * Returns false when the page never settled within `maxWaitMs`.
 */
async function waitUntilSettled(page, state, { quietMs = 1000, pollMs = 100, maxWaitMs = 20_000 } = {}) {
  const start = Date.now();
  let lastKey = null;
  let textSince = start;
  while (Date.now() - start < maxWaitMs) {
    const cur = await page.evaluate(() => (window.__t ? String(window.__t[0] || '') : '')).catch(() => '');
    const now = Date.now();
    if (cur !== lastKey) {
      lastKey = cur;
      textSince = now;
    } else if (isPageSettled({
      now, textSince, lastActivityAt: state.lastActivityAt, inFlight: state.inFlight - state.heldNow, quietMs,
    })) {
      return true;
    }
    await page.waitForTimeout(pollMs);
  }
  return false;
}

async function navigateAndMeasure(page, state, route, delayMs) {
  state.requests = [];
  state.prefetchCount = 0;
  state.transferBytes = 0;
  state.navId = 0;

  const t0 = Date.now();
  await page.goto(`${BASE_URL}${route}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  const settled = await waitUntilSettled(page, state, { maxWaitMs: Math.max(15_000, delayMs * 15) });
  const finalUrl = page.url();
  // Fix B: fail loudly (HỎNG) if final pathname differs from opened route pathname.
  const routeErrors = assertRouteStayedPut({ finalUrl, route });
  if (routeErrors.length > 0) throw new Error(routeErrors[0]);

  const metrics = await page.evaluate(() => ({
    timeline: window.__m || [],
    cls: Number((window.__cls || 0).toFixed(4)),
    settledMs: Number(window.__t?.[1] || 0),
    text: document.body?.innerText || '',
  }));
  const elapsed = Date.now() - t0;
  const surface = summarizeSurfaceTimeline(metrics.timeline, elapsed);

  return {
    unmeasured: settled ? detectUnmeasuredPage(metrics.text) : 'trang không đứng yên',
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
 * Causal waterfall probe: hold ONE API call and let everything else finish. What
 * still has not been sent when the rest of the page is quiet was waiting for it.
 * No fixed hold time: a deep chain that does not depend on the held call would
 * otherwise still be running when the hold ends and be counted by mistake.
 */
async function probeWaterfallByHolding(browser, route, apiUrls, { v2Enabled, width, height, delayMs }) {
  const targets = [...new Set(apiUrls)].filter((p) => !isTelemetryRequest(p));
  const edges = [];
  const maxWaitMs = Math.max(15_000, delayMs * 15);

  for (const target of targets) {
    const { context, page, state } = await createMeasuredContext(browser, { v2Enabled, width, height, delayMs });
    try {
      state.holdPath = target;
      await page.goto(`${BASE_URL}${route}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await waitUntilSettled(page, state, { maxWaitMs });
      const beforeRelease = new Set(state.requests.map((r) => r.url));
      state.holdPath = null;
      for (const release of state.heldReleases.splice(0)) release();
      await waitUntilSettled(page, state, { maxWaitMs });
      for (const r of state.requests) {
        if (r.url !== target && !beforeRelease.has(r.url)) edges.push({ from: target, to: r.url });
      }
    } finally {
      for (const release of state.heldReleases.splice(0)) release();
      await context.close();
    }
  }
  return buildWaterfallByHolding(edges);
}

async function run() {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
  });
  const tableRows = [];
  const broken = [];
  const only = (process.env.ROUTES || '').split(',').map((x) => x.trim()).filter(Boolean);
  const routes = SWITCHED_ROUTES.filter((x) => only.length === 0 || only.some((prefix) => x.startsWith(prefix)));
  if (routes.length === 0) throw new Error(`ROUTES="${process.env.ROUTES}" không khớp trang nào.`);
  try {
    const viewports = [
      { id: '390px', width: 390, height: 844, delays: [300, 1000] },
      { id: '1280px', width: 1280, height: 800, delays: [300] },
    ];
    for (const route of routes) {
     try {
      for (const vp of viewports) {
        for (const delayMs of vp.delays) {
          // Alternating old, new, old, new (3 pairs), each context opened twice. Lan 2 keeps the
          // context but not the HTTP cache: page.route() turns that off, so it is not a warm load.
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
            // The run with the most duplicates: one clean run must not hide them.
            const newSample = newRuns.reduce((a, b) => (b.duplicates.length > a.duplicates.length ? b : a));
            const unmeasured = [...oldRuns, ...newRuns].map((r) => r.unmeasured).find(Boolean) || null;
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
              waterfall: lan === 1 ? (wf.length ? `${wf.length}: ${wf.chain.join(' → ')}` : '0') : 'không đo',
              transferKb: `${oldKb}→${newKb}`,
              prefetchCount: newSample.prefetchCount,
              cls: newClsMax,
              redFlags,
              unmeasured,
              suspect: ROUTE_SUSPECT_SOURCES[route] || (redFlags.length ? 'cần soát' : '—'),
            });
          }
        }
      }
     } catch (err) {
       // One bad route must not throw away the other pages' numbers.
       broken.push(`${route}: ${err?.message || err}`);
       console.error(`HỎNG ${route}: ${err?.message || err}`);
     }
    }
    console.log(formatPageLoadMarkdownTable(tableRows));
    const unmeasured = [...new Set(tableRows.filter((row) => row.unmeasured).map((row) => `${row.route}: ${row.unmeasured}`))];
    if (unmeasured.length > 0) console.log(`\nCHƯA ĐO (trang hiện lỗi, không phải bài):\n- ${unmeasured.join('\n- ')}`);
    if (broken.length > 0) console.log(`\nHỎNG:\n- ${broken.join('\n- ')}`);
    if (unmeasured.length > 0 || broken.length > 0) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
