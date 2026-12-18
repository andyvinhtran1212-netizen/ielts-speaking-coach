import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { codeLedgerState, vnEndOfDayIso } from '../lib/admin-users-model.mjs';

describe('CODE-EXPIRY-END-OF-DAY-1 — vnEndOfDayIso', () => {
  test('returns null for empty, whitespace-only, or nullish inputs', () => {
    assert.equal(vnEndOfDayIso(''), null);
    assert.equal(vnEndOfDayIso('   '), null);
    assert.equal(vnEndOfDayIso('\t\n '), null);
    assert.equal(vnEndOfDayIso(null), null);
    assert.equal(vnEndOfDayIso(undefined), null);
  });

  test('converts valid YYYY-MM-DD to 23:59:59+07:00 (= 16:59:59Z of the chosen day)', () => {
    const iso = vnEndOfDayIso('2026-12-20');
    assert.equal(iso, '2026-12-20T23:59:59+07:00');
    assert.equal(new Date(iso).toISOString(), '2026-12-20T16:59:59.000Z');
  });

  test('accepts leap-year Feb 29 and 4-digit years 0001..0099 while rejecting non-leap Feb 29', () => {
    assert.equal(vnEndOfDayIso('2028-02-29'), '2028-02-29T23:59:59+07:00');
    assert.equal(vnEndOfDayIso('0099-12-20'), '0099-12-20T23:59:59+07:00');
    assert.throws(() => vnEndOfDayIso('2026-02-29'), {
      name: 'RangeError',
      message: /Ngày hết hạn không hợp lệ/,
    });
  });

  test('rejects impossible calendar dates via UTC round-trip check', () => {
    for (const invalidDate of [
      '2026-02-30',
      '2026-02-31',
      '2026-04-31',
      '2026-06-31',
      '2026-09-31',
      '2026-11-31',
      '2026-13-01',
      '2026-00-10',
      '2026-12-00',
      '0000-01-01',
    ]) {
      assert.throws(
        () => vnEndOfDayIso(invalidDate),
        { name: 'RangeError', message: /Ngày hết hạn không hợp lệ/ },
        `expected ${invalidDate} to throw RangeError`,
      );
    }
  });

  test('rejects strings not matching ^\\d{4}-\\d{2}-\\d{2}$ and non-string values', () => {
    for (const malformed of [
      '20/12/2026',
      '2026-1-20',
      '2026-12-2',
      '2026-12-20T00:00:00Z',
      '2026-12-20T23:59:59+07:00',
      ' 2026-12-20 ',
      'not-a-date',
      20261220,
      true,
      {},
    ]) {
      assert.throws(
        () => vnEndOfDayIso(malformed),
        { name: 'RangeError', message: /Ngày hết hạn không hợp lệ/ },
        `expected ${String(malformed)} to throw RangeError`,
      );
    }
  });

  test('ledger treats code as unused throughout the chosen VN day and expired after 23:59:59+07:00', () => {
    const code = {
      id: 'c-vn-eod',
      code: 'VN-EOD-01',
      is_used: false,
      is_revoked: false,
      is_active: true,
      expires_at: vnEndOfDayIso('2026-12-20'),
    };
    assert.equal(
      codeLedgerState(code, { now: Date.parse('2026-12-20T10:00:00+07:00') }).state,
      'unused',
    );
    assert.equal(
      codeLedgerState(code, { now: Date.parse('2026-12-20T23:59:58+07:00') }).state,
      'unused',
    );
    assert.equal(
      codeLedgerState(code, { now: Date.parse('2026-12-20T23:59:59+07:00') }).state,
      'expired',
    );
    assert.equal(
      codeLedgerState(code, { now: Date.parse('2026-12-21T00:00:00+07:00') }).state,
      'expired',
    );
  });
});
