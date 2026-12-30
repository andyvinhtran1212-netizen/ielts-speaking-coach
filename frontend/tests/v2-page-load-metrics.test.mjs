import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import {
  assertNotLoginPage,
  assertRouteStayedPut,
  detectUnmeasuredPage,
  isPageSettled,
  buildFixtureApiResponse,
  buildFixtureAuthMe,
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
} from '../tooling/v2-page-load-metrics.mjs';
import { buildFullTestResult } from '../lib/speaking-full-test-result-model.mjs';
import { normalizeSessionDetail, normalizeSessionHistory } from '../lib/session-wire-model.mjs';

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

test('a first frame that comes late counts as blank time, and the table says run 2 has no HTTP cache', () => {
  let frame = null;
  const window = {};
  vm.runInNewContext(buildPageLoadObserverInitScript(), {
    window,
    document: { body: { innerText: 'Nội dung đã có sẵn' }, querySelector: (s) => (s === '.av2-root' ? {} : null) },
    performance: { now: () => 1500 },
    requestAnimationFrame: (fn) => { frame = fn; },
  });
  frame();
  const surface = summarizeSurfaceTimeline(window.__m, 2000);
  assert.deepEqual([surface.blankMs, surface.firstNewTextMs], [1500, 1500]);
  assert.match(formatPageLoadMarkdownTable([]), /Lần 2 .*KHÔNG dùng bộ đệm HTTP/);
});

test('self-test (861 A-E + seeded slow bug): settledMs comparison, /sessions intercept, redirect HỎNG, 3-hop chain, median KB & max CLS', () => {
  // Seeded bug (Fix A): new page looks faster on early .av2-root contentMs (90 vs 540),
  // but settledMs is ACTUALLY 450ms slower (1200 vs 750) -> MUST flag "chậm hơn 450ms".
  const seededFlags = evaluateRedFlags({
    oldRow: { contentMs: medianAndRange([540]), settledMs: medianAndRange([750, 740, 760]), transferKb: medianFloat([400, 410, 420]) },
    newRow: { contentMs: medianAndRange([90]), settledMs: medianAndRange([1200, 1190, 1210]), transferKb: medianFloat([420, 430, 440]), cls: maxValue([0.02, 0.05]) },
  });
  assert.equal(seededFlags.some((f) => f.includes('chậm hơn 450ms')), true);

  // Fix B: /sessions/* intercepted, real fixture paths populated, redirect flagged HỎNG
  assert.equal(shouldInterceptApiOrAuth('http://127.0.0.1:3112/sessions/p1/full-test-summary'), true);
  assert.equal(shouldInterceptApiOrAuth('http://127.0.0.1:3112/sessions/sp-sample-861'), true);
  assert.equal(buildFixtureApiResponse('/api/quiz/banks/sample-bank-861').bank.id, 'sample-bank-861');
  assert.equal(buildFixtureApiResponse('/api/grammar/lessons/items/sample-item-861').assignment_item_id, 'sample-item-861');
  assert.equal(buildFixtureApiResponse('/sessions/p1-sample-861/full-test-summary').result_status, 'ready');
  assert.equal(buildFixtureApiResponse('/api/mock-exams/sittings/sit-sample-861/result').final_bands.overall, 6.5);
  assert.equal(buildFixtureApiResponse('/api/writing/my-essays/essay-sample-861').status, 'delivered');
  assert.equal(assertRouteStayedPut({ finalUrl: 'http://127.0.0.1:3112/tests/mock', route: '/tests/mock/result?sitting=sit-sample-861' })[0].startsWith('HỎNG:'), true);
  assert.equal(assertRouteStayedPut({ finalUrl: 'http://127.0.0.1:3112/tests/mock/result?sitting=sit-sample-861', route: '/tests/mock/result?sitting=sit-sample-861' }).length, 0);

  // Fix C: multi-hop causal chain from holding each API one at a time
  const wf3 = buildWaterfallByHolding([
    { from: '/auth/me', to: '/auth/check-active' },
    { from: '/auth/check-active', to: '/api/mock-exams/sittings/sit-sample-861/result' },
  ]);
  assert.equal(wf3.length, 3);
  assert.deepEqual(wf3.chain, ['/auth/me', '/auth/check-active', '/api/mock-exams/sittings/sit-sample-861/result']);

  // Fix D: median KB and max CLS trigger red flags consistently
  const dFlags = evaluateRedFlags({
    oldRow: { settledMs: medianAndRange([500]), transferKb: medianFloat([900, 910, 920]) },
    newRow: { settledMs: medianAndRange([510]), transferKb: medianFloat([960, 980, 990]), cls: maxValue([0.01, 0.1494, 0.02]) },
  });
  assert.equal(dFlags.some((f) => f.includes('nặng hơn')), true);
  assert.equal(dFlags.some((f) => f.includes('CLS 0.149')), true);

  // Table includes Trống (ms) & Chớp cũ (ms)
  const tbl = formatPageLoadMarkdownTable([{
    route: '/quiz/progress', viewport: '390px@300ms', lan: 1,
    blankMs: 120, oldFlashMs: 80,
    oldSettled: medianAndRange([750]), newSettled: medianAndRange([1200]),
    deltaMs: 450, apiCount: 3, duplicates: '0', waterfall: '3: a → b → c',
    transferKb: '910→980', prefetchCount: 0, cls: 0.1494,
    redFlags: seededFlags, suspect: 'quiz-progress-switch.tsx:13',
  }]);
  assert.equal(tbl.includes('Trống (ms)'), true);
  assert.equal(tbl.includes('Chớp cũ (ms)'), true);
  assert.equal(tbl.includes('chậm hơn 450ms'), true);
});

test('self-test: a loading text that stays still while a call runs is not a settled page', () => {
  const quiet = { now: 5000, textSince: 1000, lastActivityAt: 1000, inFlight: 0 };
  assert.equal(isPageSettled(quiet), true);
  assert.equal(isPageSettled({ ...quiet, inFlight: 1 }), false);
  assert.equal(isPageSettled({ ...quiet, lastActivityAt: 4500 }), false);
  assert.equal(isPageSettled({ ...quiet, textSince: 4500 }), false);
});

test('self-test: an error page is reported as CHƯA ĐO, never OK', () => {
  assert.equal(detectUnmeasuredPage('LỖI\nChưa tải được trang Listening.\nThử lại'), 'Chưa tải được trang Listening');
  assert.equal(detectUnmeasuredPage('e is not iterable'), 'e is not iterable');
  assert.equal(detectUnmeasuredPage('Bài tập theo buổi\nCâu 1'), null);
  const row = { route: '/listening', viewport: '390px@300ms', oldSettled: medianAndRange([900]), newSettled: medianAndRange([950]), redFlags: [] };
  assert.equal(formatPageLoadMarkdownTable([{ ...row, unmeasured: 'Chưa tải được' }]).includes('CHƯA ĐO'), true);
  assert.equal(formatPageLoadMarkdownTable([row]).includes('| OK |'), true);
});

test('self-test (thư 2245 §3): fixtures pass the same readers the pages use', () => {
  const session = '/sessions/sp-sample-861';
  assert.ok(normalizeSessionDetail(buildFixtureApiResponse(session)));
  assert.equal(normalizeSessionHistory(buildFixtureApiResponse('/sessions')).sessions.length, 1);
  assert.equal(buildFullTestResult(buildFixtureApiResponse('/sessions/p1-sample-861/full-test-summary')).ready, true);
  assert.equal(buildFixtureApiResponse('/topics', true, '?part=2')[0].part, 2);
  for (const skill of ['listening', 'writing', 'speaking']) {
    assert.equal(buildFixtureApiResponse('/api/student/skill-hub', true, `?skill=${skill}`).skill, skill);
  }
});

test('self-test: /topics and /sessions without an id are answered by the fixture too', () => {
  for (const path of ['/topics?part=1', '/sessions?page=1', '/sessions', '/sessions/a', '/api/x', '/auth/me']) {
    assert.equal(shouldInterceptApiOrAuth(`http://127.0.0.1:3112${path}`), true, path);
  }
  assert.equal(shouldInterceptApiOrAuth('http://127.0.0.1:3112/speaking?tab=history'), false);
});

test('self-test: a locked or empty page is CHƯA ĐO', () => {
  assert.ok(detectUnmeasuredPage('CẦN KHOÁ HỌC\nThi thử Speaking 3 Part chưa mở cho bạn'));
  assert.ok(detectUnmeasuredPage('Lượt thi này không có nhận xét Speaking.'));
});

test('self-test (861): waterfall column prints only on first load (lan 1) and "không đo" on second load (lan 2)', () => {
  const base = {
    route: '/tests', viewport: '390px@300ms',
    blankMs: 10, oldFlashMs: 0,
    oldSettled: medianAndRange([500]), newSettled: medianAndRange([520]),
    deltaMs: 20, apiCount: 2, duplicates: '0',
    waterfall: '2: /auth/me → /api/tests',
    transferKb: '100→105', prefetchCount: 0, cls: 0,
    redFlags: [], suspect: '—',
  };
  const lines = formatPageLoadMarkdownTable([
    { ...base, lan: 1 },
    { ...base, lan: 2 },
  ]).split('\n');
  const dataLines = lines.slice(2);
  const lan1Line = dataLines.find((l) => l.split('|')[3]?.trim() === '1');
  const lan2Line = dataLines.find((l) => l.split('|')[3]?.trim() === '2');
  assert.ok(lan1Line && lan1Line.split('|')[9]?.trim() === '2: /auth/me → /api/tests');
  assert.ok(lan2Line && lan2Line.split('|')[9]?.trim() === 'không đo');
});
