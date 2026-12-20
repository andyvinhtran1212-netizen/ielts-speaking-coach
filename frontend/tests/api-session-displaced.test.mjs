// ENROLL-0060 G05-T20 (FR-052): the shared transport announces a 401
// `session_displaced` instead of bouncing to /login; other 401s are unchanged.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { DISPLACED_LOGIN_PATH, SESSION_DISPLACED_EVENT } from '../lib/auth/session-claim.mjs';

const source = readFileSync(new URL('../public/js/api.js', import.meta.url), 'utf8');
const DISPLACED = { error_code: 'session_displaced', displaced_at: '2026-11-23T02:05:00Z' };

function load({ detail = DISPLACED, claim = false, raw = null, customFetch = null } = {}) {
  const nav = { replaced: [], href: [], events: [] };
  const window = {
    location: {
      hostname: 'displaced-fixture.invalid', pathname: '/writing', search: '',
      replace(value) { nav.replaced.push(value); },
      set href(value) { nav.href.push(value); },
    },
    __AVER_RUNTIME_CONFIG__: { apiBase: 'https://displaced-fixture.invalid' },
    __AVER_SUPABASE_CLIENT__: { auth: { getSession: async () => ({ data: { session: { access_token: 'fixture-token' } } }) } },
    dispatchEvent(event) {
      nav.events.push({ type: event.type, cancelable: event.cancelable, detail: event.detail });
      if (claim) {
        event.preventDefault();
        // what SessionExpiredGate does while it is mounted
        if (event.type === 'aver:session-expired') window.__averSessionExpiredOpen = true;
      }
      return !event.defaultPrevented;
    },
  };
  const fetch = customFetch || (async () => (raw !== null
    ? new Response(raw, { status: 401, headers: { 'content-type': 'text/html' } })
    : new Response(JSON.stringify({ detail }), { status: 401, headers: { 'content-type': 'application/json' } })));
  vm.runInNewContext(source, { window, fetch, console, CustomEvent: globalThis.CustomEvent });
  return { api: window.api, nav, window };
}

test('claimed: one cancelable event with displaced_at, no navigation, the call resolves null', async () => {
  const { api, nav } = load({ claim: true });
  assert.equal(await api.get('/api/me/courses'), null);
  assert.equal(await api.get('/api/me/credits'), null);
  assert.equal(nav.events.length, 1);
  assert.equal(nav.events[0].type, SESSION_DISPLACED_EVENT);
  assert.equal(nav.events[0].cancelable, true);
  assert.equal(nav.events[0].detail.displacedAt, DISPLACED.displaced_at);
  assert.deepEqual([...nav.replaced, ...nav.href], []);
});

test('unclaimed (no AuthProvider on the page): straight to the 8c notice', async () => {
  const { api, nav } = load();
  await api.get('/api/me/courses');
  assert.deepEqual(nav.replaced, [DISPLACED_LOGIN_PATH]);
  assert.deepEqual(nav.href, []);
});

test('any other 401 is announced as session-expired; unclaimed keeps the old bounce to /login (PUBLICSITE-0059 FR-018)', async () => {
  for (const detail of ['Not authenticated', { error_code: 'token_expired' }, null]) {
    const { api, nav } = load({ detail });
    await api.get('/api/me/courses');
    assert.deepEqual(nav.href, ['/login']);
    assert.deepEqual(nav.replaced, []);
    assert.deepEqual(nav.events.map((e) => [e.type, e.cancelable]), [['aver:session-expired', true]]);
  }
});

test('a plain 401 claimed by the learner shell: no navigation, one announcement per page', async () => {
  const { api, nav } = load({ detail: 'Not authenticated', claim: true });
  assert.equal(await api.get('/api/me/courses'), null);
  assert.equal(await api.get('/api/me/credits'), null);
  assert.deepEqual(nav.events.map((e) => e.type), ['aver:session-expired']);
  assert.deepEqual([...nav.replaced, ...nav.href], []);
});

test('a claimed 401 is announced again once the gate that claimed it is gone, and then falls back to /login', async () => {
  const { api, nav, window } = load({ detail: 'Not authenticated', claim: true });
  assert.equal(await api.get('/api/me/courses'), null);
  delete window.__averSessionExpiredOpen; // the gate unmounted
  await api.get('/api/me/courses');
  assert.deepEqual(nav.events.map((e) => e.type), ['aver:session-expired', 'aver:session-expired']);
});

test('a 401 whose body is not JSON (a proxy page, or empty) keeps the old bounce', async () => {
  for (const raw of ['<html><body>401 Unauthorized</body></html>', '']) {
    const { api, nav } = load({ raw });
    await api.get('/api/me/courses');
    assert.deepEqual(nav.href, ['/login']);
    assert.deepEqual(nav.replaced, []);
    assert.deepEqual(nav.events.map((e) => [e.type, e.cancelable]), [['aver:session-expired', true]]);
  }
});

test('api.js mirrors the model constants it cannot import', () => {
  assert.ok(source.includes(`'${SESSION_DISPLACED_EVENT}'`));
  assert.ok(source.includes(`'${DISPLACED_LOGIN_PATH}'`));
});

test('aborted displaced 401 (during body read or before 401 check) emits no event and does not navigate', async () => {
  // 1. Aborted while awaiting _displacedDetail(response)
  {
    const controller = new AbortController();
    const { api, nav } = load({
      customFetch: async () => ({
        ok: false,
        status: 401,
        clone: () => ({
          json: async () => {
            controller.abort('user-navigated');
            return { detail: DISPLACED };
          },
        }),
        json: async () => ({ detail: DISPLACED }),
      }),
    });
    await assert.rejects(
      api.getWith('/api/me/courses', undefined, { signal: controller.signal }),
      (err) => err === 'user-navigated',
    );
    assert.deepEqual([...nav.events, ...nav.replaced, ...nav.href], []);
  }

  // 2. Aborted before 401 check (after fetch settled)
  {
    const controller = new AbortController();
    const { api, nav } = load({
      customFetch: async () => {
        controller.abort();
        return new Response(JSON.stringify({ detail: DISPLACED }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await assert.rejects(
      api.getWith('/api/me/courses', undefined, { signal: controller.signal }),
      { status: 401 },
    );
    assert.deepEqual([...nav.events, ...nav.replaced, ...nav.href], []);
  }
});

test('displaced 401 honors rejectUnauthorized: true consistently (claimed and unclaimed)', async () => {
  for (const claim of [false, true]) {
    const { api, nav } = load({ claim });
    await assert.rejects(
      api.postWith('/api/vocabulary/bank/', { headword: 'pivotal' }, undefined, { rejectUnauthorized: true }),
      (err) => err && err.status === 401,
    );
    assert.equal(nav.events.length, 1);
    assert.equal(nav.events[0].type, SESSION_DISPLACED_EVENT);
    if (claim) {
      assert.deepEqual(nav.replaced, []);
    } else {
      assert.deepEqual(nav.replaced, [DISPLACED_LOGIN_PATH]);
    }
  }
});

test('displaced 401 runs signal check + assertSessionOwner synchronously before _announceDisplaced and aborts cleanly during getSession()', async () => {
  function setupAsyncSession(getSession) {
    const trace = [];
    const nav = { replaced: [], href: [], events: [] };
    const window = {
      location: {
        hostname: 'displaced-fixture.invalid', pathname: '/writing', search: '',
        replace(value) { nav.replaced.push(value); trace.push(`replace:${value}`); },
        set href(value) { nav.href.push(value); trace.push(`href:${value}`); },
      },
      __AVER_RUNTIME_CONFIG__: { apiBase: 'https://displaced-fixture.invalid' },
      __AVER_SUPABASE_CLIENT__: { auth: { getSession } },
      dispatchEvent(event) {
        nav.events.push(event.type);
        trace.push(`event:${event.type}`);
        return true;
      },
    };
    const fetch = async () => new Response(JSON.stringify({ detail: DISPLACED }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
    vm.runInNewContext(source, { window, fetch, console, CustomEvent: globalThis.CustomEvent });
    return { api: window.api, nav, trace };
  }

  // 1. Active owner: assertSessionOwner and _announceDisplaced execute in the exact same microtask turn.
  {
    const { api, trace } = setupAsyncSession(async () => ({
      data: { session: { access_token: 'tok-a', user: { id: 'learner-a' } } },
    }));
    let assertCount = 0;
    await assert.rejects(
      api.postWith('/api/vocabulary/bank/', { headword: 'pivotal' }, undefined, {
        rejectUnauthorized: true,
        assertSessionOwner(owner) {
          assertCount += 1;
          trace.push(`assert:${assertCount}:${owner}`);
          if (assertCount === 2) Promise.resolve().then(() => trace.push('next-microtask'));
        },
      }),
      { status: 401 },
    );
    assert.deepEqual(trace, [
      'assert:1:learner-a',
      'assert:2:learner-a',
      'event:aver:session-displaced',
      `replace:${DISPLACED_LOGIN_PATH}`,
      'next-microtask',
    ]);
  }

  // 2. Aborted between getSession() resolution and 401 handling -> rejects with abort reason, 0 events/redirects.
  {
    const controller = new AbortController();
    let assertCalls = 0;
    let getSessionCalls = 0;
    const { api, nav } = setupAsyncSession(async () => {
      getSessionCalls += 1;
      if (getSessionCalls === 2) controller.abort('cancelled-in-getSession');
      return { data: { session: { access_token: 'tok-a', user: { id: 'learner-a' } } } };
    });
    await assert.rejects(
      api.postWith('/api/vocabulary/bank/', { headword: 'pivotal' }, undefined, {
        signal: controller.signal,
        rejectUnauthorized: true,
        assertSessionOwner() { assertCalls += 1; },
      }),
      (err) => err === 'cancelled-in-getSession',
    );
    // Called once before fetch (not aborted yet), zero times after abort during 401 getSession().
    assert.equal(assertCalls, 1);
    assert.deepEqual([...nav.events, ...nav.replaced, ...nav.href], []);
  }

  // 3. Switched session owner during getSession() -> rejects on assertSessionOwner, 0 events/redirects.
  {
    let currentOwner = 'learner-a';
    const { api, nav } = setupAsyncSession(async () => ({
      data: { session: currentOwner ? { access_token: `tok-${currentOwner}`, user: { id: currentOwner } } : null },
    }));
    const pending = api.postWith('/api/vocabulary/bank/', { headword: 'pivotal' }, undefined, {
      rejectUnauthorized: true,
      assertSessionOwner(owner) {
        if (owner !== 'learner-a') throw new Error(`owner:${owner}`);
        currentOwner = 'learner-b';
      },
    });
    await assert.rejects(pending, { message: 'owner:learner-b' });
    assert.deepEqual([...nav.events, ...nav.replaced, ...nav.href], []);
  }

  // 4. Direct await _sb.auth.getSession() (0 extra async wrapper microtask) runs abort/assert + _announceDisplaced
  //    immediately in getSession()'s first continuation, and catches an account switch/abort on getSession resolution.
  function setupSameRealmAsyncSession(getSession) {
    const trace = [];
    const nav = { replaced: [], href: [], events: [] };
    const window = {
      location: {
        hostname: 'displaced-fixture.invalid', pathname: '/writing', search: '',
        replace(value) { nav.replaced.push(value); trace.push(`replace:${value}`); },
        set href(value) { nav.href.push(value); trace.push(`href:${value}`); },
      },
      __AVER_RUNTIME_CONFIG__: { apiBase: 'https://displaced-fixture.invalid' },
      __AVER_SUPABASE_CLIENT__: { auth: { getSession } },
      dispatchEvent(event) {
        nav.events.push(event.type);
        trace.push(`event:${event.type}`);
        return true;
      },
    };
    const fetch = async () => new Response(JSON.stringify({ detail: DISPLACED }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
    const context = { window, fetch, console, CustomEvent: globalThis.CustomEvent };
    vm.runInNewContext(`${source}\nthis.__vmPromise = Promise;`, context);
    return { api: window.api, nav, trace, VmPromise: context.__vmPromise };
  }

  {
    let getSessionCalls = 0;
    let releaseSecond;
    let VmPromiseRef;
    const { api, trace, VmPromise } = setupSameRealmAsyncSession(() => {
      getSessionCalls += 1;
      if (getSessionCalls === 1) {
        return VmPromiseRef.resolve({ data: { session: { access_token: 'tok-a', user: { id: 'learner-a' } } } });
      }
      return new VmPromiseRef((resolve) => {
        releaseSecond = resolve;
      });
    });
    VmPromiseRef = VmPromise;
    const pending = api.postWith('/api/vocabulary/bank/', { headword: 'pivotal' }, undefined, {
      rejectUnauthorized: true,
      assertSessionOwner(owner) { trace.push(`assert:${getSessionCalls}:${owner}`); },
    });
    while (!releaseSecond) await Promise.resolve();
    releaseSecond({ data: { session: { access_token: 'tok-a', user: { id: 'learner-a' } } } });
    VmPromise.resolve().then(() => { trace.push('after-resolve-microtask'); });
    await assert.rejects(pending, { status: 401 });
    assert.deepEqual(trace, [
      'assert:1:learner-a',
      'assert:2:learner-a',
      'event:aver:session-displaced',
      `replace:${DISPLACED_LOGIN_PATH}`,
      'after-resolve-microtask',
    ]);
  }

  {
    let getSessionCalls = 0;
    let activeReactOwner = 'learner-a';
    let VmPromiseRef;
    const { api, nav, VmPromise } = setupSameRealmAsyncSession(() => {
      getSessionCalls += 1;
      const p = VmPromiseRef.resolve({
        data: { session: { access_token: 'tok-a', user: { id: 'learner-a' } } },
      });
      if (getSessionCalls === 2) {
        p.then(() => { activeReactOwner = 'learner-b'; });
      }
      return p;
    });
    VmPromiseRef = VmPromise;
    await assert.rejects(
      api.postWith('/api/vocabulary/bank/', { headword: 'pivotal' }, undefined, {
        rejectUnauthorized: true,
        assertSessionOwner(owner) {
          if (owner !== activeReactOwner) throw new Error(`react-owner:${activeReactOwner}`);
        },
      }),
      { message: 'react-owner:learner-b' },
    );
    assert.deepEqual([...nav.events, ...nav.replaced, ...nav.href], []);
  }
});
