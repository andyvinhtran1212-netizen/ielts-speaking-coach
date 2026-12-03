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

test('stale-epoch 401 session_displaced after session switch is ignored without blocking current-session displaced notice', async () => {
  let callIndex = 0;
  let winRef;
  const { api, nav, window: win } = load({
    claim: true,
    customFetch: async () => {
      callIndex += 1;
      if (callIndex === 1) {
        // Active session switches from A (epoch 1) to B (epoch 2) while request 1 is in flight.
        winRef.__averAuthSessionState = { epoch: 2, accountId: 'B' };
      }
      return new Response(JSON.stringify({ detail: DISPLACED }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  winRef = win;
  win.__averAuthSessionState = { epoch: 1, accountId: 'A' };
  assert.equal(await api.get('/api/trial/status'), null);
  assert.equal(nav.events.length, 0);
  assert.deepEqual([...nav.replaced, ...nav.href], []);

  // Subsequent 401 session_displaced on Account B (epoch 2) still fires normally with origin metadata.
  assert.equal(await api.get('/api/trial/status'), null);
  assert.equal(nav.events.length, 1);
  assert.equal(nav.events[0].detail.authEpoch, 2);
  assert.equal(nav.events[0].detail.accountId, 'B');
});

function fakeJwt(claims) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.sig`;
}

test('M1: displaced announcement scope resets across sessions while still deduping within the same session', async () => {
  const { api, nav, window: win } = load({
    claim: false,
    customFetch: async () => new Response(JSON.stringify({ detail: DISPLACED }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    }),
  });
  const owner = {};
  win.__averAuthSessionState = { owner, epoch: 1, accountId: 'A', sessionId: 'sid-a' };
  await api.get('/api/me');
  // Same-session duplicate is still suppressed.
  await api.get('/api/me');
  assert.equal(nav.replaced.length, 1);

  // Switch to B (both via explicit switch or just new session state): B still gets announced once.
  win.__averAuthSessionState = { owner, epoch: 2, accountId: 'B', sessionId: 'sid-b' };
  await api.get('/api/me');
  await api.get('/api/me');
  assert.equal(nav.replaced.length, 2);
});

test('M2: stale 401 from same account with prior session_id or prior provider owner is rejected', async () => {
  let callIndex = 0;
  let winRef;
  const owner1 = { id: 1 };
  const owner2 = { id: 2 };
  const sid1Token = fakeJwt({ sub: 'same-user', session_id: 'sid-1' });
  const sid2Token = fakeJwt({ sub: 'same-user', session_id: 'sid-2' });
  let currentToken = sid1Token;

  const { api, nav, window: win } = load({
    claim: true,
    customFetch: async () => {
      callIndex += 1;
      if (callIndex === 1) {
        // Same user re-logs in -> new JWT session_id while request 1 was in flight.
        currentToken = sid2Token;
        winRef.__averAuthSessionState = { owner: owner1, epoch: 2, accountId: 'same-user', sessionId: 'sid-2' };
      } else if (callIndex === 2) {
        // Provider remounted -> new owner object even for same account & session.
        winRef.__averAuthSessionState = { owner: owner2, epoch: 3, accountId: 'same-user', sessionId: 'sid-2' };
      }
      return new Response(JSON.stringify({ detail: DISPLACED }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  win.getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { access_token: currentToken } } }) } });
  winRef = win;

  win.__averAuthSessionState = { owner: owner1, epoch: 1, accountId: 'same-user', sessionId: 'sid-1' };
  assert.equal(await api.get('/api/trial/status'), null);
  assert.equal(nav.events.length, 0);

  // Request 2 started under owner1/sid-2, settled after provider remounted to owner2 -> also ignored.
  assert.equal(await api.get('/api/trial/status'), null);
  assert.equal(nav.events.length, 0);

  // Request 3 started under owner2/sid-2 and settled under owner2/sid-2 -> fires normally.
  assert.equal(await api.get('/api/trial/status'), null);
  assert.equal(nav.events.length, 1);
  assert.equal(nav.events[0].detail.sessionId, 'sid-2');
});
