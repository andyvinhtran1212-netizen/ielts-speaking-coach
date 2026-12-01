// PUBLICSITE-0059 FR-021 (G05-T21): the five cases of the free-trial entry, the
// unreadable config, and the numbers that may be shown.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TRIAL_HREF,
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
const ELIGIBLE = { status: 200 };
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

  test('another failure of the status read does not hide the entry', () => {
    assert.equal(trialEntryView(config(), { status: 500 }), 'open');
    assert.equal(trialEntryView(config(), { status: 403, code: 'something_else' }), 'open');
    assert.equal(trialEntryView(config(), { status: 0 }), 'open');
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
