// HOME-V2-PREHYDRATE-HINT-1 (D-357) — the pre-hydration learner_v2 check that
// AuthedShell appends to its anti-flash script on /home. The real script text
// runs in a vm sandbox on a fake localStorage / location / <html>; its answer is
// compared with readEffectiveLearnerV2Hint, which the React side uses.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  LV2_PREHYDRATE_ATTR,
  LV2_PREHYDRATE_MAX_MS,
  LV2_PREHYDRATE_SCRIPT,
  clearLearnerV2PrehydrateHint,
} from '../lib/auth/learner-v2-prehydrate-script.mjs';
import { readEffectiveLearnerV2Hint } from '../lib/auth/learner-v2-hint.mjs';

function memoryStorage(entries) {
  const map = new Map(Object.entries(entries));
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function htmlElement() {
  const attrs = new Map();
  return {
    attrs,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
  };
}

/** Runs the real script; returns the <html> mark and the timers it set. */
function run(entries, { pathname = '/home', search = '', storageThrows = false } = {}) {
  const store = memoryStorage(entries);
  const root = htmlElement();
  const timers = [];
  const window = {};
  Object.defineProperty(window, 'localStorage', {
    get() { if (storageThrows) throw new Error('SecurityError'); return store; },
  });
  const sandbox = {
    window,
    location: { pathname, search },
    document: { documentElement: root },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
  };
  vm.runInNewContext(LV2_PREHYDRATE_SCRIPT, sandbox);
  return { mark: root.getAttribute(LV2_PREHYDRATE_ATTR), timers, root, store };
}

const token = (id) => JSON.stringify({ access_token: 'x', user: { id } });
const legacyToken = (id) => JSON.stringify({ currentSession: { user: { id } } });
const HINT = 'aver:learner_v2_hint:';

const CASES = {
  'no session, no hint': {},
  'no session, one remembered on hint (signed out)': { [`${HINT}u1`]: '1' },
  'broken token': { 'sb-abc-auth-token': '{not json', [`${HINT}u1`]: '1' },
  'session, hint on': { 'sb-abc-auth-token': token('u1'), [`${HINT}u1`]: '1' },
  'session (legacy shape), hint on': { 'sb-abc-auth-token': legacyToken('u1'), [`${HINT}u1`]: '1' },
  'session, hint off': { 'sb-abc-auth-token': token('u1'), [`${HINT}u1`]: '0' },
  'session, no hint': { 'sb-abc-auth-token': token('u1') },
  'session, only another account remembered on': { 'sb-abc-auth-token': token('u1'), [`${HINT}u2`]: '1' },
  'two sessions': {
    'sb-abc-auth-token': token('u1'), 'sb-def-auth-token': token('u2'), [`${HINT}u1`]: '1', [`${HINT}u2`]: '1',
  },
  'same account in two token keys, hint on': {
    'sb-abc-auth-token': token('u1'), 'sb-def-auth-token': token('u1'), [`${HINT}u1`]: '1',
  },
  'session plus a broken token, hint on': {
    'sb-abc-auth-token': token('u1'), 'sb-def-auth-token': '{', [`${HINT}u1`]: '1',
  },
};

const EXPECTED_ON = new Set([
  'session, hint on',
  'session (legacy shape), hint on',
  'same account in two token keys, hint on',
  'session plus a broken token, hint on',
]);

describe('learner_v2 pre-hydration script', () => {
  for (const [name, entries] of Object.entries(CASES)) {
    test(`${name}: ${EXPECTED_ON.has(name) ? 'marks' : 'leaves'} <html>`, () => {
      const { mark, timers } = run(entries);
      assert.equal(mark, EXPECTED_ON.has(name) ? 'on' : null);
      assert.equal(timers.length, EXPECTED_ON.has(name) ? 1 : 0);
    });
  }

  test('never on where the React hint is not on, and equal to it whenever exactly one session exists', () => {
    for (const [name, entries] of Object.entries(CASES)) {
      const { mark, store } = run(entries);
      const react = readEffectiveLearnerV2Hint(null, 'initial-loading', store);
      if (mark === 'on') assert.equal(react, 'on', name);
      const sessionIds = new Set();
      for (const [key, raw] of Object.entries(entries)) {
        if (!/^sb-.+-auth-token$/.test(key)) continue;
        try {
          const parsed = JSON.parse(raw);
          const id = parsed?.user?.id ?? parsed?.currentSession?.user?.id;
          if (id) sessionIds.add(id);
        } catch { /* broken token */ }
      }
      if (sessionIds.size === 1) assert.equal(mark === 'on', react === 'on', name);
    }
  });

  test('only on /home, and never with ?classic', () => {
    const entries = CASES['session, hint on'];
    assert.equal(run(entries, { pathname: '/home' }).mark, 'on');
    assert.equal(run(entries, { pathname: '/home', search: '?tab=today' }).mark, 'on');
    assert.equal(run(entries, { pathname: '/home', search: '?from=classic' }).mark, 'on');
    for (const search of ['?classic', '?classic=1', '?x=1&classic', '?classic&x=1']) {
      assert.equal(run(entries, { pathname: '/home', search }).mark, null, search);
    }
    for (const pathname of ['/courses', '/home/', '/homework', '/speaking', '/']) {
      assert.equal(run(entries, { pathname }).mark, null, pathname);
    }
  });

  test('without hydration the mark removes itself after about 6 s', () => {
    const { mark, timers, root } = run(CASES['session, hint on']);
    assert.equal(mark, 'on');
    assert.equal(timers[0].ms, LV2_PREHYDRATE_MAX_MS);
    assert.ok(LV2_PREHYDRATE_MAX_MS >= 5000 && LV2_PREHYDRATE_MAX_MS <= 8000);
    timers[0].fn();
    assert.equal(root.getAttribute(LV2_PREHYDRATE_ATTR), null);
  });

  test('blocked storage leaves the page untouched and throws nothing', () => {
    const { mark, timers } = run(CASES['session, hint on'], { storageThrows: true });
    assert.equal(mark, null);
    assert.equal(timers.length, 0);
  });

  test('clearLearnerV2PrehydrateHint drops the mark and tolerates a missing document', () => {
    const root = htmlElement();
    root.setAttribute(LV2_PREHYDRATE_ATTR, 'on');
    clearLearnerV2PrehydrateHint({ documentElement: root });
    assert.equal(root.getAttribute(LV2_PREHYDRATE_ATTR), null);
    clearLearnerV2PrehydrateHint(null);
    clearLearnerV2PrehydrateHint({});
  });
});
