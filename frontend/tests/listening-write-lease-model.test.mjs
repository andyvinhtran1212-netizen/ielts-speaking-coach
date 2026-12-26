// LISTENLEASE-0105 (client half): pure model of the guarded Listening save.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  addDivergence, blank, classifyLeaseError, conflictIsHarmless, guardedSaveBody, leaseBody,
  planLeaseReplay, removeDivergence, renewIntervalMs, resolveDivergence, sameValue,
} from '../lib/listening-write-lease.mjs';

const conflict = (reason, extra = {}) => ({ status: 409, detail: { reason, ...extra } });

describe('classifyLeaseError (FR-005)', () => {
  test('lease_lost and lease_required make the tab read-only', () => {
    assert.equal(classifyLeaseError(conflict('lease_lost')).kind, 'lost');
    assert.equal(classifyLeaseError(conflict('lease_required')).kind, 'lost');
  });
  test('lease_expired is renewed and retried, never read-only', () => {
    assert.equal(classifyLeaseError(conflict('lease_expired')).kind, 'expired');
  });
  test('answer_conflict carries the stored value (string or null)', () => {
    assert.deepEqual(classifyLeaseError(conflict('answer_conflict', { stored_value: 'beta' })), { kind: 'conflict', stored: 'beta' });
    assert.deepEqual(classifyLeaseError(conflict('answer_conflict', { stored_value: null })), { kind: 'conflict', stored: null });
    assert.deepEqual(classifyLeaseError(conflict('answer_conflict')), { kind: 'conflict', stored: null });
  });
  test('a network error, timeout or 5xx is transient: the tab stays the writer', () => {
    for (const error of [new TypeError('Failed to fetch'), { status: 408 }, { status: 429 }, { status: 500 }, { status: 503 }]) {
      assert.equal(classifyLeaseError(error).kind, 'transient');
    }
  });
  test('a closed attempt and an unknown 409 are never read as a lost lease', () => {
    assert.equal(classifyLeaseError({ status: 422 }).kind, 'closed');
    assert.equal(classifyLeaseError({ status: 410 }).kind, 'closed');
    assert.equal(classifyLeaseError(conflict('attempt_changed')).kind, 'other');
    assert.equal(classifyLeaseError({ status: 401 }).kind, 'other');
  });
});

describe('guardedSaveBody', () => {
  test('carries the token and the exact replaced value; cleared "" stays "", unanswered null/undefined becomes null', () => {
    assert.deepEqual(guardedSaveBody({ qNum: 3, value: 'x', base: 'old', token: 't' }),
      { q_num: 3, user_answer: 'x', base_value: 'old', lease_token: 't' });
    assert.equal(guardedSaveBody({ qNum: 3, value: 'x', base: '', token: 't' }).base_value, '');
    assert.equal(guardedSaveBody({ qNum: 3, value: 'x', base: null, token: 't' }).base_value, null);
    assert.equal(guardedSaveBody({ qNum: 3, value: 'x', base: undefined, token: 't' }).base_value, null);
  });
});

describe('planLeaseReplay (FR-004)', () => {
  const canonical = new Map([[1, 'alpha'], [2, 'beta'], [4, 'delta']]);
  test('an answer already stored is dropped from the copy', () => {
    const plan = planLeaseReplay({ 1: { value: 'alpha', baseValue: null } }, canonical);
    assert.deepEqual(plan, { send: [], diverged: [], drop: [{ q: 1, value: 'alpha' }] });
  });
  test('a pending answer whose base is still the stored value is sent with that base', () => {
    const plan = planLeaseReplay({ 2: { value: 'beta2', baseValue: 'beta' }, 3: { value: 'gamma', baseValue: null } }, canonical);
    assert.deepEqual(plan.send, [{ q: 2, value: 'beta2', base: 'beta' }, { q: 3, value: 'gamma', base: null }]);
    assert.deepEqual(plan.diverged, []);
  });
  test('a different base is a divergence that keeps BOTH values and sends nothing (P1 of #2733)', () => {
    const plan = planLeaseReplay({ 2: { value: 'mine', baseValue: 'older' } }, canonical);
    assert.deepEqual(plan.send, []);
    assert.deepEqual(plan.diverged, [{ q: 2, stored: 'beta', pending: 'mine' }]);
    assert.deepEqual(plan.drop, []);
  });
  test('an unknown base is never sent on its own: it goes to the chooser', () => {
    const plan = planLeaseReplay({ 4: { value: 'mine' } }, canonical);
    assert.deepEqual(plan.send, []);
    assert.deepEqual(plan.diverged, [{ q: 4, stored: 'delta', pending: 'mine' }]);
  });
  test('blank and null are the same unanswered state while preserving canonical "" vs null for CAS base_value', () => {
    assert.ok(blank(null) && blank('') && blank(undefined));
    assert.ok(sameValue(null, '') && sameValue('', undefined) && !sameValue('a', ''));
    const plan = planLeaseReplay({ 9: { value: 'new', baseValue: '' } }, canonical);
    assert.deepEqual(plan.send, [{ q: 9, value: 'new', base: null }]);

    const canonicalWithCleared = new Map([[1, 'alpha'], [5, '']]);
    const clearedPlan = planLeaseReplay({ 5: { value: 'after-clear', baseValue: null } }, canonicalWithCleared);
    assert.deepEqual(clearedPlan.send, [{ q: 5, value: 'after-clear', base: '' }]);
    assert.deepEqual(
      guardedSaveBody({ qNum: 5, value: 'after-clear', base: clearedPlan.send[0].base, token: 'tok' }),
      { q_num: 5, user_answer: 'after-clear', base_value: '', lease_token: 'tok' },
    );
  });
  test('an empty or missing copy plans nothing', () => {
    assert.deepEqual(planLeaseReplay(null, canonical), { send: [], diverged: [], drop: [] });
    assert.deepEqual(planLeaseReplay({}, canonical), { send: [], diverged: [], drop: [] });
  });
});

describe('divergence list and the learner choice (FR-005)', () => {
  test('one entry per question, sorted, the learner text never replaced by the stored value', () => {
    let list = addDivergence([], { q: 5, stored: 's5', pending: 'p5' });
    list = addDivergence(list, { q: 2, stored: 's2', pending: 'p2' });
    list = addDivergence(list, { q: 5, stored: 'newer', pending: 'p5' });
    assert.deepEqual(list, [{ q: 2, stored: 's2', pending: 'p2' }, { q: 5, stored: 'newer', pending: 'p5' }]);
    assert.deepEqual(removeDivergence(list, 2), [{ q: 5, stored: 'newer', pending: 'p5' }]);
  });
  test('"mine" saves the learner text with the stored value as base; "stored" is an explicit discard', () => {
    const d = { q: 2, stored: 'beta', pending: 'mine' };
    assert.deepEqual(resolveDivergence(d, 'mine'), { action: 'save', q: 2, value: 'mine', base: 'beta' });
    assert.deepEqual(resolveDivergence(d, 'stored'), { action: 'discard', q: 2, value: 'beta' });
    assert.deepEqual(resolveDivergence({ q: 2, stored: null, pending: 'mine' }, 'stored'), { action: 'discard', q: 2, value: '' });
  });
  test('only a blank stored value is retried automatically after a conflict', () => {
    assert.ok(conflictIsHarmless(null) && conflictIsHarmless(''));
    assert.ok(!conflictIsHarmless('beta'));
  });
});

describe('renew interval and body', () => {
  test('a third of the TTL, at least 5 s, 60 s when unknown', () => {
    assert.equal(renewIntervalMs(60), 20000);
    assert.equal(renewIntervalMs(9), 5000);
    assert.equal(renewIntervalMs(undefined), 20000);
  });
  test('submit and abandon carry the token only when one is held', () => {
    assert.deepEqual(leaseBody('t'), { lease_token: 't' });
    assert.deepEqual(leaseBody(null), {});
  });
});
