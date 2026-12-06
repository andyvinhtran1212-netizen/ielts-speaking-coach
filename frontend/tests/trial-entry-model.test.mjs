// PUBLICSITE-0059 FR-021 (G05-T21): the five cases of the free-trial entry, the
// unreadable config, and the numbers that may be shown.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TRIAL_HREF,
  loadTrialEntry,
  whenApiReady,
  trialDailyLimitText,
  trialEntryShown,
  trialEntryView,
  trialMenuItem,
} from '../lib/trial-entry-model.mjs';

const skill = (over = {}) => ({ open: true, reason: null, per_user_daily: {}, per_user_total: {}, resets_at: null, ...over });
const config = (writing = {}, speaking = {}) => ({
  writing: skill({ per_user_daily: { task1: 2, task2: 3 }, ...writing }),
  speaking: skill({ per_user_daily: { part2: 4 }, ...speaking }),
});
const ELIGIBLE = { status: 200, eligible: true };
const NOT_ELIGIBLE = { status: 403, code: 'trial_not_eligible' };

describe('trialEntryView', () => {
  test('(a) open for a guest and for an eligible learner', () => {
    assert.equal(trialEntryView(config(), null), 'open');
    assert.equal(trialEntryView(config(), ELIGIBLE), 'open');
  });

  test('(a) one skill open is enough', () => {
    assert.equal(trialEntryView(config({ open: false, reason: 'paused' }), null), 'open');
  });

  test('(b) both skills out of site budget today: entry stays, flagged exhausted', () => {
    const exhausted = { open: false, reason: 'site_daily_exhausted' };
    assert.equal(trialEntryView(config(exhausted, exhausted), null), 'site_exhausted');
  });

  test('(c) paused', () => {
    const paused = { open: false, reason: 'paused' };
    assert.equal(trialEntryView(config(paused, paused), null), 'paused');
  });

  test('a mix of paused and exhausted is paused, never exhausted', () => {
    assert.equal(
      trialEntryView(config({ open: false, reason: 'paused' }, { open: false, reason: 'site_daily_exhausted' }), null),
      'paused',
    );
  });

  test('(d) unavailable reason, null, undefined, junk and a half-empty body all fall to paused', () => {
    const unavailable = { open: false, reason: 'unavailable' };
    assert.equal(trialEntryView(config(unavailable, unavailable), null), 'paused');
    for (const bad of [null, undefined, 'x', 42, {}, { writing: skill() }]) {
      assert.equal(trialEntryView(bad, null), bad && typeof bad === 'object' && bad.writing ? 'open' : 'paused');
    }
  });

  test('(e) 403 trial_not_eligible hides the entry whatever the config says', () => {
    assert.equal(trialEntryView(config(), NOT_ELIGIBLE), 'hidden');
    assert.equal(trialEntryView(null, NOT_ELIGIBLE), 'hidden');
  });

  test('(e) 200 with eligible:false and api.js\'s string detail both hide the entry; missing/non-boolean eligible fails closed to paused', () => {
    assert.equal(trialEntryView(config(), { status: 200, eligible: false }), 'hidden');
    assert.equal(trialEntryView(config(), { status: 403, detail: 'trial_not_eligible' }), 'hidden');
    assert.equal(trialEntryView(config(), { status: 200, eligible: true }), 'open');
    assert.equal(trialEntryView(config(), { status: 200 }), 'paused');
    assert.equal(trialEntryView(config(), { status: 200, eligible: 'true' }), 'paused');
    assert.equal(trialEntryView(config(), { status: 200, eligible: 1 }), 'paused');
    assert.equal(trialEntryView(config(), { status: 200, eligible: null }), 'paused');
  });

  test('indeterminate status failures fail closed to paused for signed-in viewer', () => {
    assert.equal(trialEntryView(config(), { status: 401 }), 'paused');
    assert.equal(trialEntryView(config(), { status: 403, code: 'something_else' }), 'paused');
    assert.equal(trialEntryView(config(), { status: 429 }), 'paused');
    assert.equal(trialEntryView(config(), { status: 500 }), 'paused');
    assert.equal(trialEntryView(config(), { status: 503 }), 'paused');
    assert.equal(trialEntryView(config(), { status: 0 }), 'paused');
  });
});

describe('what each view shows', () => {
  test('only open and site_exhausted keep the entry and the phone-menu row', () => {
    assert.deepEqual(['open', 'site_exhausted', 'paused', 'hidden'].map(trialEntryShown), [true, true, false, false]);
    assert.deepEqual(trialMenuItem('open'), { label: 'Chấm thử', href: TRIAL_HREF });
    assert.deepEqual(trialMenuItem('site_exhausted'), { label: 'Chấm thử', href: TRIAL_HREF });
    assert.equal(trialMenuItem('paused'), undefined);
    assert.equal(trialMenuItem('hidden'), undefined);
  });

  test('destination is /trial/writing', () => {
    assert.equal(TRIAL_HREF, '/trial/writing');
  });
});

describe('trialDailyLimitText', () => {
  test('numbers come from the API, Speaking unit is "bài Part 2"', () => {
    assert.equal(
      trialDailyLimitText(config()),
      'Mỗi ngày một tài khoản chấm thử tối đa: Writing Task 1 2 bài, Writing Task 2 3 bài, Speaking 4 bài Part 2.',
    );
    assert.match(trialDailyLimitText(config({ per_user_daily: { task1: 7, task2: 9 } }, { per_user_daily: { part2: 11 } })), /Task 1 7 bài.*Task 2 9 bài.*Speaking 11 bài Part 2/);
  });

  test('a closed skill and an unreadable number are left out', () => {
    assert.equal(
      trialDailyLimitText(config({ open: false, reason: 'paused' }, { per_user_daily: { part2: 1 } })),
      'Mỗi ngày một tài khoản chấm thử tối đa: Speaking 1 bài Part 2.',
    );
    assert.equal(trialDailyLimitText(config({ per_user_daily: { task1: null, task2: 'x' } }, { per_user_daily: {} })), null);
  });

  test('null when nothing is readable, so the sentence is hidden', () => {
    for (const bad of [null, undefined, {}, 'x']) assert.equal(trialDailyLimitText(bad), null);
  });
});

// A fake of window.api.getWith that fails the way api.js does: an Error with
// .status and .detail (a string for {detail: "trial_not_eligible"}).
function fakeApi({ configBody = config(), configError = null, statusBody = { open: true, eligible: true }, statusError = null } = {}) {
  const calls = [];
  return {
    calls,
    async getWith(path, _hdrs, opts) {
      calls.push([path, opts]);
      const fail = path === '/api/trial/status' ? statusError : configError;
      if (fail) throw Object.assign(new Error(`HTTP ${fail.status}`), fail);
      return path === '/api/trial/status' ? statusBody : configBody;
    },
  };
}

describe('loadTrialEntry', () => {
  test('a guest reads only the public config, never the status, and never redirects', async () => {
    const api = fakeApi();
    const out = await loadTrialEntry(api, false);
    assert.equal(out.view, 'open');
    assert.deepEqual(api.calls.map(([p]) => p), ['/api/trial/public-config']);
    assert.deepEqual(api.calls[0][1], { noRedirect: true });
  });

  test('signed in and eligible: entry shows', async () => {
    const api = fakeApi();
    assert.equal((await loadTrialEntry(api, true)).view, 'open');
    assert.deepEqual(api.calls.map(([p]) => p), ['/api/trial/public-config', '/api/trial/status']);
  });

  test('signed in, status 200 eligible:false (the real backend answer): hidden', async () => {
    assert.equal((await loadTrialEntry(fakeApi({ statusBody: { open: true, eligible: false } }), true)).view, 'hidden');
  });

  test('signed in, 403 trial_not_eligible hides; 401/403-other/429/503 fail closed to paused; malformed 200 fails closed to paused', async () => {
    assert.equal((await loadTrialEntry(fakeApi({ statusError: { status: 403, detail: 'trial_not_eligible' } }), true)).view, 'hidden');
    assert.equal((await loadTrialEntry(fakeApi({ statusError: { status: 401, detail: 'unauthorized' } }), true)).view, 'paused');
    assert.equal((await loadTrialEntry(fakeApi({ statusError: { status: 403, detail: 'account_suspended' } }), true)).view, 'paused');
    assert.equal((await loadTrialEntry(fakeApi({ statusError: { status: 429, detail: 'trial_read_limit' } }), true)).view, 'paused');
    assert.equal((await loadTrialEntry(fakeApi({ statusError: { status: 503, detail: 'trial_unavailable' } }), true)).view, 'paused');
    assert.equal((await loadTrialEntry(fakeApi({ statusBody: null }), true)).view, 'paused');
    assert.equal((await loadTrialEntry(fakeApi({ statusBody: {} }), true)).view, 'paused');
    assert.equal((await loadTrialEntry(fakeApi({ statusBody: { open: true, eligible: 'true' } }), true)).view, 'paused');
    assert.equal((await loadTrialEntry(fakeApi({ statusBody: { open: true, eligible: 1 } }), true)).view, 'paused');
    assert.equal((await loadTrialEntry(fakeApi({ statusBody: { open: true, eligible: null } }), true)).view, 'paused');
  });

  test('config error: paused, and it does not throw', async () => {
    assert.equal((await loadTrialEntry(fakeApi({ configError: { status: 500 } }), false)).view, 'paused');
  });

  test('signal forwards to transport calls and skips /api/trial/status if aborted while public-config is pending', async () => {
    const controller = new AbortController();
    const seen = [];
    const api = {
      async getWith(path, _hdrs, opts) {
        seen.push([path, opts]);
        if (path === '/api/trial/public-config') {
          controller.abort();
          return config();
        }
        throw new Error(`should not fetch ${path} after abort`);
      },
    };
    const out = await loadTrialEntry(api, true, { signal: controller.signal });
    assert.deepEqual(out, { view: 'paused', config: null });
    assert.equal(seen.length, 1);
    assert.equal(seen[0][0], '/api/trial/public-config');
    assert.equal(seen[0][1].signal, controller.signal);
  });
});

describe('whenApiReady', () => {
  function fakeWindow(api) {
    const listeners = new Set();
    return {
      api,
      addEventListener: (_n, fn) => listeners.add(fn),
      removeEventListener: (_n, fn) => listeners.delete(fn),
      fire() { [...listeners].forEach((fn) => fn()); },
      size: () => listeners.size,
    };
  }

  test('transport already there: runs at once', () => {
    const api = { getWith() {} };
    const seen = [];
    whenApiReady(fakeWindow(api), (a) => seen.push(a));
    assert.deepEqual(seen, [api]);
  });

  test('transport arrives after the first effect: runs once, on the ready event', () => {
    const win = fakeWindow(undefined);
    const seen = [];
    whenApiReady(win, (a) => seen.push(a));
    assert.equal(seen.length, 0);
    win.fire(); // event without the transport yet: keeps waiting
    assert.equal(seen.length, 0);
    win.api = { getWith() {} };
    win.fire();
    win.fire();
    assert.equal(seen.length, 1);
    assert.equal(win.size(), 0);
  });

  test('unsubscribing before the event runs nothing', () => {
    const win = fakeWindow(undefined);
    const seen = [];
    const stop = whenApiReady(win, (a) => seen.push(a));
    stop();
    win.api = { getWith() {} };
    win.fire();
    assert.equal(seen.length, 0);
  });
});
