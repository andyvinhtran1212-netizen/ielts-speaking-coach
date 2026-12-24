// Gói L (mục 861 · D-xxx · V2-PAGE-LOAD-COUNT-1) — Playwright runner comparing
// learner_v2_enabled: false vs true (alternating, 2 loads per browser context).
// Usage: BASE_URL=http://127.0.0.1:3112 node frontend/tooling/verify-v2-page-load.mjs

import { chromium } from 'playwright';

import {
  assertNotLoginPage,
  buildFixtureApiResponse,
  buildPageLoadObserverInitScript,
  buildSupabaseSessionInitScript,
  buildWaterfallByHolding,
  evaluateRedFlags,
  findDuplicateApiCalls,
  formatPageLoadMarkdownTable,
  isNextPrefetchRequest,
  isTelemetryRequest,
  medianAndRange,
  shouldInterceptApiOrAuth,
  summarizeSurfaceTimeline,
} from './v2-page-load-metrics.mjs';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:3112';

// Sample query IDs so the 5 result routes and course detail routes render instead of redirecting.
export const SWITCHED_ROUTES = Object.freeze([
  '/course/exercises?unit=sample-unit-861',
  '/course/grammar-checkup',
  '/course/grammar-checkup/review/sample-route',
  '/course/grammar-lesson?lesson=sample-lesson-861',
  '/tests',
  '/speaking/full-test/result?id=ft-sample-861',
  '/tests/mock/result?sitting_id=sit-sample-861',
  '/quiz/progress',
  '/result?session_id=sp-sample-861',
  '/tests/mock/speaking-report?sitting_id=sit-sample-861',
  '/writing/result?essay_id=essay-sample-861',
  '/writing?screen=writing-bank',
  '/speaking?screen=speaking-full-test',
  '/speaking?screen=speaking-topics',
  '/speaking?screen=speaking-history',
  '/writing?screen=writing-essays',
]);

// Known switch/suspense locations from 861-ket-qua-chay.md.
export const ROUTE_SUSPECT_SOURCES = Object.freeze({
  '/course/exercises?unit=sample-unit-861': 'course-exercises-switch.tsx:11',
  '/tests': 'tests-tree-switch.tsx:8',
  '/quiz/progress': 'quiz-progress-switch.tsx:8',
  '/writing?screen=writing-bank': 'skill-hub-switch.tsx:23',
  '/writing?screen=writing-essays': 'skill-hub-switch.tsx:23',
  '/speaking?screen=speaking-full-test': 'skill-hub-switch.tsx:23',
  '/speaking?screen=speaking-topics': 'skill-hub-switch.tsx:23',
  '/speaking?screen=speaking-history': 'skill-hub-switch.tsx:23',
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
    holdAuthMe: false,
    releaseAuthMe: null,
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

  await page.route(/^https?:\/\/[^/]+\/(api|auth)\//, async (routeReq) => {
    const req = routeReq.request();
    const url = req.url();
    if (!shouldInterceptApiOrAuth(url)) return routeReq.continue();
    const pathname = new URL(url).pathname;
    const isPrefetch = isNextPrefetchRequest({ headers: req.headers(), url });
    if (!isPrefetch && !isTelemetryRequest(url)) {
      state.requests.push({ method: req.method(), url: pathname, isPrefetch, navId: state.navId });
    }
    if (state.holdAuthMe && pathname === '/auth/me') {
      await new Promise((resolve) => {
        state.releaseAuthMe = resolve;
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

async function navigateAndMeasure(page, state, route) {
  state.requests = [];
  state.prefetchCount = 0;
  state.transferBytes = 0;
  state.navId = 0;

  const t0 = Date.now();
  await page.goto(`${BASE_URL}${route}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.waitForTimeout(3500);
  const finalUrl = page.url();
  const loginErrors = assertNotLoginPage({ finalUrl, route });
  if (loginErrors.length > 0) throw new Error(loginErrors[0]);

  const metrics = await page.evaluate(() => ({
    timeline: window.__m || [],
    cls: Number((window.__cls || 0).toFixed(4)),
    settledMs: Number(window.__t?.[1] || 0),
  }));
  const elapsed = Date.now() - t0;
  const surface = summarizeSurfaceTimeline(metrics.timeline, elapsed);
  const contentMs = surface.firstNewTextMs ?? metrics.settledMs ?? elapsed;

  return {
    contentMs,
    settledMs: metrics.settledMs,
    blankMs: surface.blankMs,
    oldFlashMs: surface.oldFlashMs,
    cls: metrics.cls,
    requests: state.requests.filter((r) => !r.isPrefetch),
    duplicates: findDuplicateApiCalls(state.requests),
    transferKb: Number((state.transferBytes / 1024).toFixed(1)),
    prefetchCount: state.prefetchCount,
  };
}

/** Causal waterfall probe: hold `/auth/me` and record which API paths wait until release. */
async function probeWaterfallByHolding(browser, route, { v2Enabled, width, height, delayMs }) {
  const { context, page, state } = await createMeasuredContext(browser, { v2Enabled, width, height, delayMs });
  try {
    state.holdAuthMe = true;
    const navPromise = page.goto(`${BASE_URL}${route}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForTimeout(800);
    const beforeRelease = new Set(state.requests.map((r) => r.url));
    state.holdAuthMe = false;
    if (state.releaseAuthMe) state.releaseAuthMe();
    await navPromise;
    await page.waitForTimeout(2000);
    const edges = [];
    for (const r of state.requests) {
      if (r.url !== '/auth/me' && !beforeRelease.has(r.url)) {
        edges.push({ from: '/auth/me', to: r.url });
      }
    }
    return buildWaterfallByHolding(edges);
  } finally {
    await context.close();
  }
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
                  const res = await navigateAndMeasure(page, state, route);
                  (v2Enabled ? newByLan : oldByLan)[lan].push(res);
                }
              } finally {
                await context.close();
              }
            }
          }
          const wf = await probeWaterfallByHolding(browser, route, { v2Enabled: true, width: vp.width, height: vp.height, delayMs });
          for (const lan of [1, 2]) {
            const oldRuns = oldByLan[lan];
            const newRuns = newByLan[lan];
            const oldContent = medianAndRange(oldRuns.map((r) => r.contentMs));
            const newContent = medianAndRange(newRuns.map((r) => r.contentMs));
            const oldSample = oldRuns[0];
            const newSample = newRuns[0];
            const redFlags = evaluateRedFlags({
              oldRow: { contentMs: oldContent, transferKb: oldSample.transferKb },
              newRow: { contentMs: newContent, duplicates: newSample.duplicates, transferKb: newSample.transferKb, cls: newSample.cls },
            });
            tableRows.push({
              route,
              viewport: `${vp.id}@${delayMs}ms`,
              lan,
              waitBeforePaintMs: newContent.median,
              settledMs: medianAndRange(newRuns.map((r) => r.settledMs)).median,
              oldFcp: oldContent,
              newFcp: newContent,
              deltaMs: newContent.median - oldContent.median,
              apiCount: newSample.requests.length,
              duplicates: newSample.duplicates.map((d) => `${d.key}×${d.count}`).join(', ') || '0',
              waterfall: wf.length ? `${wf.length}: ${wf.chain.join(' → ')}` : '0',
              transferKb: `${oldSample.transferKb}→${newSample.transferKb}`,
              prefetchCount: newSample.prefetchCount,
              cls: Math.max(...newRuns.map((r) => r.cls)),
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
