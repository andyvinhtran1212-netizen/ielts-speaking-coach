// ADMIN-EXTEND-BUYER-RULE-1 (D-379): the admin extend dialog against the buyer
// rule "mỗi khoá được gia hạn một lần, tối đa 14 ngày" (D-367). Behaviour test
// of the pure model (TESTPOLICY-0057).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BUYER_EXTEND_DAYS_MAX,
  extendCountText,
  extendCreditNote,
  extendDefaultDays,
  extendHistory,
  extendRuleWarnings,
  loadUnconfirmedExtends,
  reconcileExtend,
  saveUnconfirmedExtends,
  readUnconfirmedExtends,
  writeUnconfirmedExtends,
  unconfirmedPersisted,
  resetLiveUnconfirmed,
  unconfirmedExtend,
  unconfirmedExtendText,
} from '../lib/admin-extend-rule-model.mjs';

const E1 = 'e1';
const E2 = 'e2';
const ev = (over) => ({ entitlement_id: E1, action: 'extend', reason: 'Ốm', at: '2026-12-10T03:00:00Z', ...over });
const NONE = { count: 0, lastAt: null, lastReason: null };

describe('extendDefaultDays', () => {
  test('online opens at 14 days', () => {
    assert.equal(BUYER_EXTEND_DAYS_MAX, 14);
    assert.equal(extendDefaultDays('online'), 14);
  });
  for (const kind of ['repractice', 'class', null, undefined]) {
    test(`${kind} keeps 30 days`, () => assert.equal(extendDefaultDays(kind), 30));
  }
});

describe('extendHistory', () => {
  test('counts only extend events of this entitlement, newest first', () => {
    const events = [
      ev({ at: '2026-12-01T03:00:00Z', reason: 'Đi thi' }),
      ev({ action: 'grant' }),
      ev({ action: 'revoke' }),
      ev({ entitlement_id: E2 }),
      ev({ at: '2026-12-15T03:00:00Z', reason: '  Ốm  ' }),
    ];
    assert.deepEqual(extendHistory(events, E1), { count: 2, lastAt: '2026-12-15T03:00:00Z', lastReason: 'Ốm' });
  });

  test('a repurchase is a new entitlement and starts at 0', () => {
    assert.deepEqual(extendHistory([ev({})], E2), NONE);
  });

  test('empty, missing or malformed events do not throw', () => {
    assert.deepEqual(extendHistory(undefined, E1), NONE);
    assert.deepEqual(extendHistory(null, E1), NONE);
    assert.deepEqual(extendHistory([], E1), NONE);
    assert.deepEqual(extendHistory([null, 3, 'x', {}], E1), NONE);
    assert.deepEqual(extendHistory([ev({ at: null, reason: null })], E1), { count: 1, lastAt: null, lastReason: null });
    assert.deepEqual(extendHistory([ev({})], null), NONE);
  });
});

describe('extendCountText', () => {
  test('nothing before the first extension, then the count', () => {
    assert.equal(extendCountText(NONE), null);
    assert.equal(extendCountText(null), null);
    assert.equal(extendCountText({ count: 1 }), 'Đã gia hạn 1 lần');
    assert.equal(extendCountText({ count: 2 }), 'Đã gia hạn 2 lần');
  });
});

describe('extendRuleWarnings', () => {
  test('14 days on a fresh online course: no warning', () => {
    assert.deepEqual(extendRuleWarnings({ kind: 'online', days: '14', history: NONE }), []);
  });

  test('15 days warns and says the admin may still go ahead', () => {
    const lines = extendRuleWarnings({ kind: 'online', days: '15', history: NONE });
    assert.deepEqual(lines, [
      'Luật người mua: mỗi lần gia hạn tối đa 14 ngày; bạn đang nhập 15 ngày.',
      'Bạn vẫn gia hạn được nếu có lý do riêng.',
    ]);
  });

  test('already extended once warns with the date and reason, even at 14 days', () => {
    const history = extendHistory([ev({ at: '2026-12-10T18:30:00Z', reason: 'Ốm' })], E1);
    const lines = extendRuleWarnings({ kind: 'online', days: 14, history });
    assert.equal(lines.length, 2);
    // 18:30Z is the next day in Vietnam.
    assert.equal(lines[0], 'Khoá này đã gia hạn 1 lần, lần gần nhất ngày 11/12/2026, lý do: “Ốm”. Luật người mua: mỗi khoá gia hạn một lần.');
    assert.equal(lines[1], 'Bạn vẫn gia hạn được nếu có lý do riêng.');
  });

  test('only an online course is held to the rule', () => {
    const history = { count: 3, lastAt: '2026-12-10T03:00:00Z', lastReason: 'x' };
    for (const kind of ['repractice', 'class', null]) {
      assert.deepEqual(extendRuleWarnings({ kind, days: '90', history }), []);
    }
  });

  test('days not parsed yet are not judged; the history warning stays', () => {
    assert.deepEqual(extendRuleWarnings({ kind: 'online', days: '', history: NONE }), []);
    assert.deepEqual(extendRuleWarnings({ kind: 'online', days: 'abc', history: NONE }), []);
    const lines = extendRuleWarnings({ kind: 'online', days: '', history: { count: 1, lastAt: null, lastReason: null } });
    assert.deepEqual(lines, ['Khoá này đã gia hạn 1 lần. Luật người mua: mỗi khoá gia hạn một lần.', 'Bạn vẫn gia hạn được nếu có lý do riêng.']);
  });
});

describe('extendCreditNote (sheet AdminGiaHanTheoLuat; RPC 384)', () => {
  test('without carried-over credits: only the course credits line', () => {
    assert.equal(extendCreditNote('14', 0), 'Lượt của khoá này được cộng 14 ngày.');
    assert.equal(extendCreditNote(30, null), 'Lượt của khoá này được cộng 30 ngày.');
  });
  test('with carried-over credits: they keep their own expiry', () => {
    assert.equal(extendCreditNote('14', 5), 'Lượt của khoá này được cộng 14 ngày; lượt bảo lưu từ khoá trước giữ hạn cũ.');
  });
  test('days not parsed yet: no number guessed', () => {
    assert.equal(extendCreditNote('', 0), 'Lượt của khoá này được cộng thêm số ngày gia hạn.');
    assert.equal(extendCreditNote('abc', 2), 'Lượt của khoá này được cộng thêm số ngày gia hạn; lượt bảo lưu từ khoá trước giữ hạn cũ.');
  });
});

describe('an extension whose answer was lost', () => {
  const before = { count: 1, lastAt: '2026-12-10T03:00:00Z', lastReason: 'Ốm' };
  const pending = unconfirmedExtend({ entitlementId: E1, days: '14', history: before, expiresAt: '2027-01-30T10:00:00Z' });

  test('is recorded against the state the dialog was opened on', () => {
    assert.deepEqual(pending, { entitlementId: E1, days: 14, count: 1, expiresAt: '2027-01-30T10:00:00Z', token: null, requestKey: null, reason: null });
    const withKeys = unconfirmedExtend({ entitlementId: E1, days: 14, history: before, expiresAt: null, token: 't-1', requestKey: 'k-1', reason: 'Gia hạn bù' });
    assert.equal(withKeys.token, 't-1');
    assert.equal(withKeys.requestKey, 'k-1');
    assert.equal(withKeys.reason, 'Gia hạn bù');
  });

  test('a read that still shows the old state does not clear it (the write may still be committing)', () => {
    assert.equal(reconcileExtend(pending, { history: before, expiresAt: '2027-01-30T10:00:00Z' }), 'unconfirmed');
    assert.equal(reconcileExtend(pending, { history: before, expiresAt: '2027-01-30T10:00:00.000Z' }), 'unconfirmed');
    assert.equal(reconcileExtend(pending, { history: before, expiresAt: null }), 'unconfirmed');
  });

  test('one more extend event, or a new expiry, shows the write landed for a legacy hold without requestKey', () => {
    assert.equal(reconcileExtend(pending, { history: { ...before, count: 2 }, expiresAt: '2027-01-30T10:00:00Z' }), 'landed');
    assert.equal(reconcileExtend(pending, { history: before, expiresAt: '2027-02-13T10:00:00Z' }), 'landed');
  });

  test('a keyed hold stays unconfirmed on unrelated count/expiry changes and clears only on matching request_key event', () => {
    const keyed = unconfirmedExtend({
      entitlementId: E1,
      days: '14',
      history: before,
      expiresAt: '2027-01-30T10:00:00Z',
      requestKey: '11111111-1111-4111-8111-111111111111',
      reason: 'Học viên ốm',
    });
    // Unrelated extend event (no request_key) + new expiry: MUST NOT clear keyed hold.
    assert.equal(
      reconcileExtend(keyed, {
        history: { ...before, count: 2 },
        expiresAt: '2027-02-13T10:00:00Z',
        events: [ev({ at: '2026-12-20T03:00:00Z', reason: 'Admin khác' })],
      }),
      'unconfirmed',
    );
    // Different request_key on the same entitlement: MUST NOT clear keyed hold.
    assert.equal(
      reconcileExtend(keyed, {
        history: { ...before, count: 2 },
        expiresAt: '2027-02-13T10:00:00Z',
        events: [ev({ request_key: '22222222-2222-4222-8222-222222222222' })],
      }),
      'unconfirmed',
    );
    // Matching request_key on another entitlement: MUST NOT clear keyed hold.
    assert.equal(
      reconcileExtend(keyed, {
        history: { ...before, count: 2 },
        expiresAt: '2027-02-13T10:00:00Z',
        events: [ev({ entitlement_id: E2, request_key: '11111111-1111-4111-8111-111111111111' })],
      }),
      'unconfirmed',
    );
    // Matching request_key on the same entitlement: clears the hold.
    assert.equal(
      reconcileExtend(keyed, {
        history: { ...before, count: 2 },
        expiresAt: '2027-02-13T10:00:00Z',
        events: [ev({ request_key: '11111111-1111-4111-8111-111111111111' })],
      }),
      'landed',
    );
  });

  test('the notice names the days and says an unchanged read proves nothing', () => {
    const text = unconfirmedExtendText(pending);
    assert.match(text, /^Lần gia hạn 14 ngày vừa gửi chưa rõ kết quả: máy chủ có thể vẫn đang ghi/);
    assert.match(text, /chỉ gia hạn lại khi chắc lần trước không được ghi\.$/);
    assert.match(unconfirmedExtendText(unconfirmedExtend({ entitlementId: E1, days: null, history: null, expiresAt: null })), /^Lần gia hạn vừa gửi chưa rõ/);
  });
});

describe('unconfirmed extension storage', () => {
  const memory = () => {
    const map = new Map();
    return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
  };
  const pending = unconfirmedExtend({ entitlementId: E1, days: 14, history: { count: 0 }, expiresAt: '2027-01-30T10:00:00Z', requestKey: 'k-1', reason: 'Gia hạn bù' });

  test('round-trips per learner; an empty map removes the entry', () => {
    const storage = memory();
    saveUnconfirmedExtends(storage, 'u1', { [E1]: pending });
    assert.deepEqual(loadUnconfirmedExtends(storage, 'u1'), { [E1]: pending });
    assert.deepEqual(loadUnconfirmedExtends(storage, 'u2'), {});
    saveUnconfirmedExtends(storage, 'u1', {});
    assert.equal(storage.getItem('aver:admin-extend-unconfirmed:u1'), null);
  });

  test('broken JSON, mismatched ids and a failing storage read as nothing held', () => {
    const storage = memory();
    storage.setItem('aver:admin-extend-unconfirmed:u1', '{oops');
    assert.deepEqual(loadUnconfirmedExtends(storage, 'u1'), {});
    storage.setItem('aver:admin-extend-unconfirmed:u1', JSON.stringify({ [E2]: pending, [E1]: pending }));
    assert.deepEqual(Object.keys(loadUnconfirmedExtends(storage, 'u1')), [E1]);
    const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('full'); }, removeItem() {} };
    assert.deepEqual(loadUnconfirmedExtends(throwing, 'u1'), {});
    assert.doesNotThrow(() => saveUnconfirmedExtends(throwing, 'u1', { [E1]: pending }));
    assert.equal(saveUnconfirmedExtends(throwing, 'u1', { [E1]: pending }), false);
    assert.equal(saveUnconfirmedExtends(null, 'u1', { [E1]: pending }), false);
  });

  test('the page keeps a hold when storage refuses the write, and says a reload would lose it', () => {
    resetLiveUnconfirmed();
    const refusing = { getItem: () => null, setItem() { throw new Error('full'); }, removeItem() {} };
    assert.equal(writeUnconfirmedExtends(refusing, 'u1', { [E1]: pending }), false);
    // Storage reads as empty, the page still holds it.
    assert.deepEqual(readUnconfirmedExtends(refusing, 'u1'), { [E1]: pending });
    assert.equal(unconfirmedPersisted('u1'), false);
    assert.deepEqual(readUnconfirmedExtends(refusing, 'u2'), {});
    assert.equal(unconfirmedPersisted('u2'), true);
    resetLiveUnconfirmed();
  });

  test('the page wins over storage once it has written; a fresh page reads storage', () => {
    resetLiveUnconfirmed();
    const storage = memory();
    assert.equal(writeUnconfirmedExtends(storage, 'u1', { [E1]: pending }), true);
    assert.equal(unconfirmedPersisted('u1'), true);
    storage.removeItem('aver:admin-extend-unconfirmed:u1');
    assert.deepEqual(readUnconfirmedExtends(storage, 'u1'), { [E1]: pending });
    resetLiveUnconfirmed();
    saveUnconfirmedExtends(storage, 'u1', { [E1]: pending });
    assert.deepEqual(readUnconfirmedExtends(storage, 'u1'), { [E1]: pending });
    resetLiveUnconfirmed();
  });
});
