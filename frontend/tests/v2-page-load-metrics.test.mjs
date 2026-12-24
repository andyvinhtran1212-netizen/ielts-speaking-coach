import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertNotLoginPage,
  buildFixtureApiResponse,
  buildFixtureAuthMe,
  buildPageLoadObserverInitScript,
  buildSupabaseSessionInitScript,
  buildWaterfallByHolding,
  evaluateRedFlags,
  findDuplicateApiCalls,
  isNextPrefetchRequest,
  isTelemetryRequest,
  medianAndRange,
  shouldInterceptApiOrAuth,
  summarizeSurfaceTimeline,
} from '../tooling/v2-page-load-metrics.mjs';

test('self-test: catches intentionally chained waterfall and duplicate /auth/me', () => {
  const requests = [
    { method: 'GET', url: '/auth/me', isPrefetch: false, navId: 0 },
    { method: 'GET', url: '/auth/me', isPrefetch: false, navId: 0 },
    { method: 'GET', url: '/api/home/summary', isPrefetch: false, navId: 0 },
  ];
  const duplicates = findDuplicateApiCalls(requests);
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].key, 'GET /auth/me');
  assert.equal(duplicates[0].count, 2);

  // Causal waterfall from holding /auth/me -> /api/home/summary never fired
  const wf = buildWaterfallByHolding([{ from: '/auth/me', to: '/api/home/summary' }]);
  assert.equal(wf.length, 2);
  assert.deepEqual(wf.chain, ['/auth/me', '/api/home/summary']);

  const flags = evaluateRedFlags({
    oldRow: { contentMs: medianAndRange([600, 620, 610]), transferKb: 100 },
    newRow: { contentMs: medianAndRange([960, 980, 950]), duplicates, transferKb: 175, cls: 0.18 },
  });
  assert.equal(flags.length, 4);
});

test('self-test: clean parallel page excludes Next prefetch, analytics beacons and cross-redirect loads', () => {
  const prefetch = isNextPrefetchRequest({ headers: { 'Next-Router-Prefetch': '1' }, url: '/home?_rsc=abc' });
  assert.equal(prefetch, true);
  assert.equal(isNextPrefetchRequest({ headers: {}, url: '/api/home/summary' }), false);
  assert.equal(isTelemetryRequest('/api/analytics/events'), true);
  assert.equal(isTelemetryRequest('/api/error-logs'), true);
  assert.equal(isTelemetryRequest('/api/quiz/progress'), false);

  const requests = [
    { method: 'GET', url: '/auth/me', isPrefetch: false, navId: 0 },
    { method: 'GET', url: '/auth/me', isPrefetch: false, navId: 1 }, // separate redirect navigation
    { method: 'POST', url: '/api/analytics/events', isPrefetch: false, navId: 0 },
    { method: 'POST', url: '/api/analytics/events', isPrefetch: false, navId: 0 },
    { method: 'GET', url: '/api/home/summary', isPrefetch: false, navId: 0 },
    { method: 'GET', url: '/home?_rsc=1', isPrefetch: true, navId: 0 },
    { method: 'GET', url: '/home?_rsc=1', isPrefetch: true, navId: 0 },
  ];
  const duplicates = findDuplicateApiCalls(requests);
  assert.equal(duplicates.length, 0);

  const flags = evaluateRedFlags({
    oldRow: { contentMs: medianAndRange([600, 610, 620]), transferKb: 100 },
    newRow: { contentMs: medianAndRange([640, 650, 660]), duplicates, transferKb: 112, cls: 0.02 },
  });
  assert.equal(flags.length, 0);
});

test('self-test: open-page /login guard, full /auth/me wire shape, and surface timeline summary', async () => {
  assert.equal(assertNotLoginPage({ finalUrl: 'http://127.0.0.1:3112/login', route: '/tests' }).length, 1);
  assert.equal(assertNotLoginPage({ finalUrl: 'http://127.0.0.1:3112/login?next=/tests', route: '/tests' }).length, 1);
  assert.equal(assertNotLoginPage({ finalUrl: 'http://127.0.0.1:3112/tests', route: '/tests' }).length, 0);

  const fakeWin = {};
  new Function('window', buildSupabaseSessionInitScript({ apiBase: 'http://127.0.0.1:3112', signedIn: true }))(fakeWin);
  assert.equal((await fakeWin.__AVER_SUPABASE_CLIENT__.auth.getSession()).data.session.access_token, 'fixture-861-token');

  const fakeWinOut = {};
  new Function('window', buildSupabaseSessionInitScript({ apiBase: 'http://127.0.0.1:3112', signedIn: false }))(fakeWinOut);
  assert.equal((await fakeWinOut.__AVER_SUPABASE_CLIENT__.auth.getSession()).data.session, null);

  assert.equal(shouldInterceptApiOrAuth('http://127.0.0.1:3112/auth/me'), true);
  assert.equal(shouldInterceptApiOrAuth('http://127.0.0.1:3112/auth/check-active'), true);
  assert.equal(shouldInterceptApiOrAuth('http://127.0.0.1:3112/api/home/summary'), true);
  assert.equal(shouldInterceptApiOrAuth('http://127.0.0.1:3112/tests'), false);

  const me = buildFixtureAuthMe(true);
  assert.equal(me.is_active, true);
  assert.equal(me.learner_v2_enabled, true);
  assert.equal(me.onboarding_completed, true);
  assert.equal(Array.isArray(me.permissions), true);
  assert.equal(buildFixtureApiResponse('/auth/check-active').is_active, true);
  assert.equal(buildFixtureApiResponse('/api/writing/essays/essay-sample-861').status, 'delivered');

  const timeline = summarizeSurfaceTimeline([['trống', 0], ['cũ', 300], ['mới', 450]], 1200);
  assert.equal(timeline.blankMs, 300);
  assert.equal(timeline.oldFlashMs, 150);
  assert.equal(timeline.firstNewTextMs, 450);

  const obs = buildPageLoadObserverInitScript();
  assert.equal(obs.includes('layout-shift'), true);
  assert.equal(obs.includes('buffered:true'), true);
});
