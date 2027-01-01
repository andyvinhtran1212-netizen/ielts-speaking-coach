import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_JS_PATH = path.resolve(__dirname, '../public/js/api.js');
const API_SRC = fs.readFileSync(API_JS_PATH, 'utf8');

function loadApiWithFakeTimers({ fetchImpl, sessionImpl, loc } = {}) {
  const timers = [];
  const cleared = new Set();
  const events = [];
  const location = loc || { hostname: 'x.invalid', pathname: '/', search: '', href: '/' };
  const windowObj = {
    location,
    __AVER_RUNTIME_CONFIG__: { apiBase: 'https://x.invalid' },
    __AVER_SUPABASE_CLIENT__: {
      auth: {
        getSession: sessionImpl || (async () => ({ data: { session: null } })),
      },
    },
    localStorage: { getItem() { return null; } },
    dispatchEvent(ev) { events.push(ev && ev.type); return true; },
  };
  let nextId = 1;
  vm.runInNewContext(API_SRC, {
    window: windowObj,
    fetch: fetchImpl || (() => new Promise(() => {})),
    console,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    AbortController,
    TypeError,
    Date,
    Math,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.push({ id, ms, fn });
      return id;
    },
    clearTimeout: (id) => {
      cleared.add(id);
    },
  });
  return { api: windowObj.api, timers, cleared, events, location };
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

test('972: non-POST defaults to 60s, POST defaults to 300s, opts.timeoutMs wins, request_id attached', async () => {
  const cases = [
    ['GET /api/x', (a) => a.get('/api/x'), 60000],
    ['PATCH /api/review-notes', (a) => a.patchWith('/api/review-notes', {}), 60000],
    ['DELETE /api/x', (a) => a.delete('/api/x'), 60000],
    ['POST /sessions', (a) => a.post('/sessions', {}), 300000],
    ['POST /instructor/prompts', (a) => a.post('/instructor/prompts', {}), 300000],
    ['POST with opts.timeoutMs=60000', (a) => a.postWith('/api/mock-exams/x/submit', {}, null, { timeoutMs: 60000 }), 60000],
    ['POST with opts.timeoutMs=15000', (a) => a.postWith('/api/x', {}, null, { timeoutMs: 15000 }), 15000],
  ];

  for (const [name, call, expectedMs] of cases) {
    let seenSignal;
    let seenHeaderId;
    const { api, timers } = loadApiWithFakeTimers({
      fetchImpl: (_url, init) => {
        seenSignal = init.signal;
        seenHeaderId = init.headers['X-Request-ID'];
        return new Promise(() => {});
      },
    });
    let outcome = 'pending';
    let caughtErr = null;
    call(api).then(
      () => { outcome = 'resolved'; },
      (err) => { outcome = 'rejected'; caughtErr = err; },
    );
    await flush();

    // Must NOT time out 1ms before deadline
    const early = timers.filter((t) => t.ms < expectedMs);
    for (const t of early) t.fn();
    await flush();
    assert.equal(outcome, 'pending', `${name} timed out before ${expectedMs}ms`);

    // Must time out AT deadline with TypeError('Failed to fetch'), timeout=true, matching request_id
    const due = timers.filter((t) => t.ms === expectedMs);
    assert.equal(due.length, 1, `${name} should register one ${expectedMs}ms timer`);
    due[0].fn();
    await flush();

    assert.equal(outcome, 'rejected', `${name} must reject at ${expectedMs}ms`);
    assert.equal(caughtErr.name, 'TypeError', name);
    assert.equal(caughtErr.message, 'Failed to fetch', name);
    assert.equal(caughtErr.timeout, true, name);
    assert.ok(caughtErr.request_id, `${name} must attach request_id`);
    assert.equal(caughtErr.request_id, seenHeaderId, `${name} request_id must match X-Request-ID`);
    assert.equal(Boolean(seenSignal && seenSignal.aborted), true, `${name} must abort fetch signal`);
  }
});

test('972: nhap-v2 AI POST paths are NOT cut at 240s', async () => {
  const aiPaths = [
    '/sessions/x/questions/generate',
    '/api/speaking/finalize-full-test',
    '/api/pronunciation/full',
    '/api/course/writing',
    '/api/course/verdict',
    '/api/sentence-lab',
    '/api/vocabulary/complete',
    '/api/controlled-rewrite/complete',
    '/api/cuecard/generate',
  ];
  for (const p of aiPaths) {
    const { api, timers } = loadApiWithFakeTimers();
    let outcome = 'pending';
    api.post(p, {}).then(() => { outcome = 'resolved'; }, () => { outcome = 'rejected'; });
    await flush();
    for (const t of timers.filter((x) => x.ms <= 240000)) t.fn();
    await flush();
    assert.equal(outcome, 'pending', `${p} must NOT be cut at 240s`);
    for (const t of timers.filter((x) => x.ms === 300000)) t.fn();
    await flush();
    assert.equal(outcome, 'rejected', `${p} must time out at 300s`);
  }
});

test('972: bypasses upload (FormData), keepalive, /admin/, and /api/admin/', async () => {
  const skipped = [
    ['upload', (a) => a.upload('/sessions/x/responses', {})],
    ['keepalive', (a) => a.patchWith('/api/x', {}, null, { keepalive: true })],
    ['/admin/', (a) => a.post('/admin/x', {})],
    ['/api/admin/feedback', (a) => a.get('/api/admin/feedback?status=new')],
  ];
  for (const [name, call] of skipped) {
    const { api, timers } = loadApiWithFakeTimers();
    let outcome = 'pending';
    call(api).then(() => { outcome = 'resolved'; }, () => { outcome = 'rejected'; });
    await flush();
    assert.equal(timers.length, 0, `${name} must NOT register a default deadline timer`);
    assert.equal(outcome, 'pending', name);
  }
});

test('972: signal-honoring fetch late-401, stalled-body, ok, caller-abort, hung-session, 0 unhandled', async () => {
  let mode = '';
  let hits = [];
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(String(err));
  process.on('unhandledRejection', onUnhandled);

  function signalHonoringFetch(url, init = {}) {
    const signal = init.signal;
    if (signal && signal.aborted) {
      return Promise.reject(signal.reason !== undefined ? signal.reason : new Error('Aborted'));
    }
    hits.push(`${init.method || 'GET'} ${url}`);
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason !== undefined ? signal.reason : new Error('Aborted'));
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      if (mode === 'late401') {
        setTimeout(() => {
          if (signal && signal.aborted) return;
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve({
            status: 401,
            ok: false,
            headers: { get: () => 'application/json' },
            text: async () => '{}',
            json: async () => ({}),
          });
        }, 400);
      } else if (mode === 'half') {
        resolve({
          status: 200,
          ok: true,
          headers: { get: () => 'application/json' },
          text: () => new Promise((_r, rej) => {
            if (signal && signal.aborted) {
              rej(signal.reason !== undefined ? signal.reason : new Error('Aborted'));
              return;
            }
            if (signal) signal.addEventListener('abort', () => rej(signal.reason), { once: true });
          }),
        });
      } else if (mode === 'ok') {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve({
          status: 200,
          ok: true,
          headers: { get: () => 'application/json' },
          text: async () => '{"a":1}',
          json: async () => ({ a: 1 }),
        });
      }
    });
  }

  async function runCase(m, call, { session, abortAt } = {}) {
    mode = m;
    hits = [];
    const events = [];
    const live = new Set();
    const loc = { hostname: 'x', pathname: '/', search: '', href: '/' };
    const windowObj = {
      location: loc,
      __AVER_RUNTIME_CONFIG__: { apiBase: 'https://x.invalid' },
      __AVER_SUPABASE_CLIENT__: {
        auth: {
          getSession: session || (async () => ({ data: { session: null } })),
        },
      },
      localStorage: { getItem() { return null; } },
      dispatchEvent(e) { events.push(e.type); return true; },
    };
    vm.runInNewContext(API_SRC, {
      window: windowObj,
      fetch: signalHonoringFetch,
      console,
      CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
      AbortController,
      TypeError,
      Date,
      Math,
      setTimeout: (f, t) => {
        const id = setTimeout(() => { live.delete(id); f(); }, t / 300);
        live.add(id);
        return id;
      },
      clearTimeout: (i) => {
        live.delete(i);
        clearTimeout(i);
      },
    });
    const controller = new AbortController();
    if (abortAt) setTimeout(() => controller.abort(new Error('CUA-TOI')), abortAt);
    let result = { kind: 'pending', value: null };
    call(windowObj.api, controller.signal).then(
      (v) => { result = { kind: 'ok', value: v }; },
      (e) => { result = { kind: 'err', value: e }; },
    );
    await new Promise((r) => setTimeout(r, 850));
    return { result, href: loc.href, events, hits: [...hits], liveTimers: live.size };
  }

  try {
    const late401 = await runCase('late401', (a) => a.get('/api/x'));
    assert.equal(late401.result.kind, 'err');
    assert.equal(late401.result.value.timeout, true);
    assert.ok(late401.result.value.request_id);
    assert.equal(late401.href, '/');
    assert.deepEqual(late401.events, []);
    assert.equal(late401.liveTimers, 0);

    const half = await runCase('half', (a) => a.get('/api/x'));
    assert.equal(half.result.kind, 'err');
    assert.equal(half.result.value.timeout, true);
    assert.ok(half.result.value.request_id);
    assert.equal(half.liveTimers, 0);

    const ok = await runCase('ok', (a) => a.get('/api/x'));
    assert.equal(ok.result.kind, 'ok');
    assert.deepEqual({ ...ok.result.value }, { a: 1 });
    assert.equal(ok.liveTimers, 0);

    const callerAbort = await runCase(
      'late401',
      (a, s) => a.getWith('/api/x', null, { signal: s }),
      { abortAt: 50 },
    );
    assert.equal(callerAbort.result.kind, 'err');
    assert.equal(callerAbort.result.value.message, 'CUA-TOI');
    assert.equal(callerAbort.liveTimers, 0);

    const hungSession = await runCase(
      'ok',
      (a) => a.patch('/api/x', { a: 1 }),
      { session: () => new Promise((r) => setTimeout(() => r({ data: { session: null } }), 500)) },
    );
    assert.equal(hungSession.result.kind, 'err');
    assert.equal(hungSession.result.value.timeout, true);
    assert.ok(hungSession.result.value.request_id);
    assert.equal(hungSession.hits.length, 0, 'must NOT send request after session hangs past deadline');
    assert.equal(hungSession.liveTimers, 0);

    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('972: POST /sessions/{id}/pronunciation/full stays in long-POST group (300s, not cut at 60s/90s)', async () => {
  const { api, timers } = loadApiWithFakeTimers();
  let outcome = 'pending';
  let caughtErr = null;
  api.post('/sessions/sess-1/pronunciation/full', { extra_session_ids: ['sess-2', 'sess-3'] }).then(
    () => { outcome = 'resolved'; },
    (err) => { outcome = 'rejected'; caughtErr = err; },
  );
  await flush();

  for (const t of timers.filter((x) => x.ms <= 90000)) t.fn();
  await flush();
  assert.equal(outcome, 'pending', 'POST /sessions/{id}/pronunciation/full must NOT be cut at 60s or 90s');

  const due = timers.filter((x) => x.ms === 300000);
  assert.equal(due.length, 1, 'should register one 300s default POST deadline timer');
  due[0].fn();
  await flush();
  assert.equal(outcome, 'rejected');
  assert.equal(caughtErr.timeout, true);
  assert.ok(caughtErr.request_id);
});
