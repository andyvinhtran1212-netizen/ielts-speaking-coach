import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildWaterfallByHolding,
  evaluateRedFlags,
  findDuplicateApiCalls,
  isNextPrefetchRequest,
  medianAndRange,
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
