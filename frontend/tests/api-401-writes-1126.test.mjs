// 1126 PR 2 · WRITE-401-NOT-SAVED-1 (D-1461)
// Exercises real public/js/api.js, public/js/error-reporter.js, and public/js/course-runner.js.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { createRunner } from '../public/js/course-runner.js';

const API_SRC = readFileSync(new URL('../public/js/api.js', import.meta.url), 'utf8');
const REPORTER_SRC = readFileSync(new URL('../public/js/error-reporter.js', import.meta.url), 'utf8');
const EXPIRED_COPY = 'Phiên đăng nhập đã hết hạn, nội dung chưa được lưu.';

function loadApi({
  status = 401,
  payload = { detail: { code: 'token_expired', message: 'Invalid or expired token' } },
  claimExpired = true,
  claimDisplaced = true,
  getSessionSeq = null,
} = {}) {
  const events = [];
  const nav = [];
  let sessionCall = 0;
  const window = {
    location: { hostname: 'fixture.invalid', pathname: '/profile', search: '', set href(v) { nav.push(v); } },
    __AVER_RUNTIME_CONFIG__: { apiBase: 'https://fixture.invalid' },
    __AVER_SUPABASE_CLIENT__: {
      auth: {
        getSession: async () => {
          if (getSessionSeq) {
            const idx = Math.min(sessionCall++, getSessionSeq.length - 1);
            return getSessionSeq[idx];
          }
          return { data: { session: { access_token: 'tok-1', user: { id: 'u-1' } } } };
        },
      },
    },
    __averSessionExpiredOpen: false,
    dispatchEvent(evt) {
      events.push(evt.type);
      if (evt.type === 'aver:session-expired' && claimExpired) {
        window.__averSessionExpiredOpen = true;
        return false;
      }
      if (evt.type === 'aver:session-displaced' && claimDisplaced) return false;
      return true;
    },
  };
  const fetch = async () => new Response(
    status === 204 ? null : JSON.stringify(payload),
    { status, headers: { 'content-type': 'application/json' } },
  );
  const ctx = { window, fetch, console, CustomEvent: globalThis.CustomEvent, FormData: globalThis.FormData };
  vm.runInNewContext(API_SRC, ctx);
  window.initSupabase('https://sb.invalid', 'anon');
  return { api: window.api, events, nav };
}

test('POST, PATCH, DELETE, upload, uploadWith all throw Vietnamese 401 copy and announce expired once', async () => {
  const { api, events, nav } = loadApi();
  const calls = [
    () => api.post('/items', { a: 1 }),
    () => api.patch('/items/1', { a: 2 }),
    () => api.delete('/items/1'),
    () => api.upload('/items/upload', new FormData()),
    () => api.uploadWith('/items/upload', new FormData()),
  ];
  for (const run of calls) {
    await assert.rejects(
      run(),
      (err) => err.status === 401
        && err.message === EXPIRED_COPY
        && err.code === 'token_expired'
        && err.detail?.message === 'Invalid or expired token'
        && typeof err.request_id === 'string' && err.request_id.length > 0,
    );
  }
  assert.deepEqual(events.filter((e) => e === 'aver:session-expired'), ['aver:session-expired']);
  assert.deepEqual(nav, []);
});

test('GET 401 and 204 writes still return null; noRedirect rejects without announcing', async () => {
  const get401 = loadApi();
  assert.equal(await get401.api.get('/items'), null);
  assert.deepEqual(get401.events, ['aver:session-expired']);

  const ok204 = loadApi({ status: 204 });
  assert.equal(await ok204.api.post('/items', {}), null);
  assert.equal(await ok204.api.delete('/items/1'), null);
  assert.deepEqual(ok204.events, []);

  const anon = loadApi();
  await assert.rejects(
    anon.api.postWith('/items', {}, undefined, { noRedirect: true }),
    (err) => err.status === 401,
  );
  assert.deepEqual(anon.events, []);
});

test('session_displaced 401 on write preserves the server message and announces displaced once', async () => {
  const displacedMsg = 'Tài khoản vừa đăng nhập ở thiết bị khác.';
  const { api, events } = loadApi({
    status: 401,
    payload: { detail: { error_code: 'session_displaced', message: displacedMsg } },
  });
  await assert.rejects(
    api.post('/items', { text: 'hello' }),
    (err) => err.status === 401 && err.message === displacedMsg && err.detail?.error_code === 'session_displaced',
  );
  assert.deepEqual(events, ['aver:session-displaced']);
});

test('account switch mid-flight throws session-owner error before 401 side effects', async () => {
  const { api, events } = loadApi({
    status: 401,
    getSessionSeq: [
      { data: { session: { access_token: 'tok-a', user: { id: 'u-a' } } } },
      { data: { session: { access_token: 'tok-b', user: { id: 'u-b' } } } },
    ],
  });
  await assert.rejects(
    api.patchWith('/items/1', { a: 1 }, undefined, {
      assertSessionOwner(owner) {
        if (owner !== 'u-a') throw new Error('phiên đã thay đổi');
      },
    }),
    (err) => err.message === 'phiên đã thay đổi' && err.status === undefined,
  );
  assert.deepEqual(events, []);
});

test('error-reporter ignores unhandledrejection errors with status 401', async () => {
  const listeners = {};
  const fetches = [];
  const window = {
    location: { hostname: 'fixture.invalid', pathname: '/profile', href: 'https://fixture.invalid/profile' },
    navigator: { userAgent: 'node-test' },
    __AVER_RUNTIME_CONFIG__: { apiBase: 'https://fixture.invalid' },
    addEventListener(type, fn) { listeners[type] = fn; },
  };
  const ctx = {
    window,
    navigator: window.navigator,
    location: window.location,
    fetch: async (url, init) => { fetches.push({ url, init }); return new Response('{}', { status: 200 }); },
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
  };
  vm.runInNewContext(REPORTER_SRC, ctx);
  assert.equal(typeof listeners.unhandledrejection, 'function');
  const err401 = Object.assign(new Error(EXPIRED_COPY), { status: 401 });
  listeners.unhandledrejection({ reason: err401 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fetches.length, 0);
});

function memoryStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test('course-runner timed 401 jumps straight to 4000ms retry and keeps outbox on finishStage PATCH 401', async () => {
  const delays = [];
  const store = memoryStorage();
  let clock = 1_000_000;
  const cutoffAt = clock + 30_000; // < 60s near-end window triggers eager /progress on answer 1, > 4s allows 4000ms retry
  const questions = [{
    qid: 'Q1', item_key: 'k1', skill: 'B01', type: 'mcq', subtype: 'B1', prompt: 'Câu 1', options: ['a', 'b'],
  }];
  const timer = () => ({
    is_timed: true,
    expires_at: null,
    time_remaining_seconds: Math.max(0, cutoffAt - clock) / 1000,
  });
  const err401 = () => Object.assign(new Error(EXPIRED_COPY), { status: 401 });
  const api = {
    async get(path) {
      if (path.includes('/course-timer')) return { item_id: 'item-t', timer: timer() };
      if (path.includes('/course-resume')) {
        return { session_id: null, completed: [], item_id: 'item-t', answers_sealed: true, timer: timer(), answered: [] };
      }
      return {
        bank: { id: 'b1', title: 'FINAL' },
        questions,
        mastery: { item_id: 'item-t', completion_mode: 'single_attempt', answers_sealed: true, answers_withheld: true, ...timer() },
      };
    },
    async post(path) {
      if (path === '/api/quiz/sessions') return { id: 'sess-1', timer: timer() };
      throw err401();
    },
    async postWith() { throw err401(); },
    async patch() { throw err401(); },
  };
  const runner = createRunner({
    api,
    storage: store,
    userId: 'u-1',
    now: () => clock,
    random: () => 0.99,
    schedule: (_fn, ms) => { delays.push(ms); },
  });
  await runner.load('b1', { assignmentItemId: 'item-t' });
  runner.show();
  await runner.answer(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(delays, [4000]);

  const verdict = await runner.finishStage('time_cap');
  assert.equal(verdict.persisted, false);
  assert.equal(verdict.retryable, true);
  assert.equal(verdict.error, EXPIRED_COPY);
  const outboxKeys = Array.from({ length: store.length }, (_, i) => store.key(i)).filter((k) => k?.startsWith('cx-outbox:'));
  assert.equal(outboxKeys.length > 0, true);
});
