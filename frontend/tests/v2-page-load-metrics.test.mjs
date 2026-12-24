import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertNotLoginPage,
  buildSupabaseSessionInitScript,
  buildWaterfallByHolding,
  evaluateRedFlags,
  findDuplicateApiCalls,
  isNextPrefetchRequest,
  medianAndRange,
  shouldInterceptApiOrAuth,
} from '../tooling/v2-page-load-metrics.mjs';

test('self-test: catches intentionally chained waterfall and duplicate /auth/me', () => {
  const requests = [
    { method: 'GET', url: '/auth/me', isPrefetch: false },
    { method: 'GET', url: '/auth/me', isPrefetch: false },
    { method: 'GET', url: '/api/home/summary', isPrefetch: false },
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
    oldRow: { fcpMs: medianAndRange([600, 620, 610]), transferKb: 100 },
    newRow: { fcpMs: medianAndRange([960, 980, 950]), duplicates, transferKb: 175, cls: 0.18 },
  });
  assert.equal(flags.length, 4);
});

test('self-test: clean parallel page produces 0 red flags and excludes Next prefetch', () => {
  const prefetch = isNextPrefetchRequest({ headers: { 'Next-Router-Prefetch': '1' }, url: '/home?_rsc=abc' });
  assert.equal(prefetch, true);
  assert.equal(isNextPrefetchRequest({ headers: {}, url: '/api/home/summary' }), false);

  const requests = [
    { method: 'GET', url: '/auth/me', isPrefetch: false },
    { method: 'GET', url: '/api/home/summary', isPrefetch: false },
    { method: 'GET', url: '/home?_rsc=1', isPrefetch: true },
    { method: 'GET', url: '/home?_rsc=1', isPrefetch: true },
  ];
  const duplicates = findDuplicateApiCalls(requests);
  assert.equal(duplicates.length, 0);

  const flags = evaluateRedFlags({
    oldRow: { fcpMs: medianAndRange([600, 610, 620]), transferKb: 100 },
    newRow: { fcpMs: medianAndRange([640, 650, 660]), duplicates, transferKb: 112, cls: 0.02 },
  });
  assert.equal(flags.length, 0);
});

test('self-test: open-page /login guard fails red and session script matches /auth/*', async () => {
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
});
