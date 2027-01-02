import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ACTIVATE_MESSAGES,
  PENDING_ACTIVATE_CODE_KEY,
  PENDING_ACTIVATE_TTL_MS,
  activateNextDestination,
  clearPendingActivateCode,
  describeGrantRows,
  extractHashCode,
  formatAccessCodeInput,
  normalizeTypingAccessCode,
  parseActivateError,
  postActivationDestination,
  savePendingActivateCode,
  stripCodeFromHash,
  takePendingActivateCode,
  validateActivateCode,
} from '../lib/activate-code-model.mjs';

function memoryStorage({ throwOnGet = false, throwOnSet = false, throwOnRemove = false } = {}) {
  const map = new Map();
  return {
    map,
    getItem(k) {
      if (throwOnGet) throw new Error('storage blocked');
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      if (throwOnSet) throw new Error('storage blocked');
      map.set(k, String(v));
    },
    removeItem(k) {
      if (throwOnRemove) throw new Error('storage blocked');
      map.delete(k);
    },
  };
}

describe('activate-code-model', () => {
  test('formatAccessCodeInput hyphenates 12-char codes without hyphens only; typing never injects hyphens', () => {
    assert.equal(formatAccessCodeInput('abcd efgh ijkl'), 'ABCD-EFGH-IJKL');
    assert.equal(formatAccessCodeInput('ab12\u2013cd34\u2212ef56'), 'AB12-CD34-EF56');
    assert.equal(formatAccessCodeInput('ab12-cd34-ef56'), 'AB12-CD34-EF56');
    assert.equal(formatAccessCodeInput('class-2026-abc'), 'CLASS-2026-ABC');
    assert.equal(formatAccessCodeInput('class-2026-a'), 'CLASS-2026-A');
    assert.equal(formatAccessCodeInput('legacycode12345'), 'LEGACYCODE12345');
    assert.equal(formatAccessCodeInput('abc123'), 'ABC123');
    assert.equal(formatAccessCodeInput('short-1'), 'SHORT-1');
    assert.equal(formatAccessCodeInput('A'.repeat(20)), 'A'.repeat(20));
    assert.equal(formatAccessCodeInput('   '), '');
    assert.equal(formatAccessCodeInput(null), '');

    assert.equal(normalizeTypingAccessCode('abcd efgh ijkl'), 'ABCDEFGHIJKL');
    assert.equal(normalizeTypingAccessCode('legacycode12345'), 'LEGACYCODE12345');
    assert.equal(normalizeTypingAccessCode('class-2026-abc'), 'CLASS-2026-ABC');
  });

  test('validateActivateCode rejects empty, 6-digit login code, invalid chars, and >32 chars', () => {
    assert.equal(validateActivateCode('').ok, false);
    assert.equal(validateActivateCode('').reason, 'empty');
    assert.equal(validateActivateCode('---').reason, 'empty');

    const six = validateActivateCode('123456');
    assert.equal(six.ok, false);
    assert.equal(six.reason, 'six_digits');
    assert.equal(six.message, ACTIVATE_MESSAGES.sixDigits);

    const sixSpaced = validateActivateCode('123 456');
    assert.equal(sixSpaced.ok, false);
    assert.equal(sixSpaced.reason, 'six_digits');

    assert.equal(validateActivateCode('AB$%12').reason, 'invalid_chars');
    assert.equal(validateActivateCode('A'.repeat(33)).reason, 'invalid_chars');

    assert.deepEqual(validateActivateCode('abcd efgh ijkl'), { ok: true, code: 'ABCD-EFGH-IJKL' });
    assert.deepEqual(validateActivateCode('LEGACY-CODE-1'), { ok: true, code: 'LEGACY-CODE-1' });
    assert.deepEqual(validateActivateCode('A'.repeat(32)), { ok: true, code: 'A'.repeat(32) });
  });

  test('extractHashCode and stripCodeFromHash preserve unrelated hash params', () => {
    assert.equal(extractHashCode('#code=ab12-cd34-ef56'), 'ab12-cd34-ef56');
    assert.equal(extractHashCode('#foo=1&code=XYZ999&bar=2'), 'XYZ999');
    assert.equal(extractHashCode('#foo=1'), null);
    assert.equal(extractHashCode(''), null);

    assert.equal(stripCodeFromHash('#code=ab12-cd34-ef56'), '');
    assert.equal(stripCodeFromHash('#foo=1&code=XYZ999&bar=2'), '#foo=1&bar=2');
    assert.equal(stripCodeFromHash('#foo=1'), '#foo=1');
    assert.equal(stripCodeFromHash(''), '');
  });

  test('pending code storage enforces 30-min TTL, rejects future/malformed entries, reads once, and tolerates blocked storage', () => {
    const store = memoryStorage();
    const t0 = 1_700_000_000_000;

    assert.equal(savePendingActivateCode('abcd efgh ijkl', store, t0), true);
    assert.equal(takePendingActivateCode(store, t0 + 1000), 'ABCD-EFGH-IJKL');
    assert.equal(takePendingActivateCode(store, t0 + 1000), null);

    // Expired (> 30 min)
    savePendingActivateCode('ABCD-EFGH-IJKL', store, t0);
    assert.equal(takePendingActivateCode(store, t0 + PENDING_ACTIVATE_TTL_MS + 1), null);
    assert.equal(store.map.has(PENDING_ACTIVATE_CODE_KEY), false);

    // Future clock (`at > now`)
    savePendingActivateCode('ABCD-EFGH-IJKL', store, t0 + 10_000);
    assert.equal(takePendingActivateCode(store, t0), null);

    // Malformed JSON
    store.setItem(PENDING_ACTIVATE_CODE_KEY, '{bad-json');
    assert.equal(takePendingActivateCode(store, t0), null);
    assert.equal(store.map.has(PENDING_ACTIVATE_CODE_KEY), false);

    // Invalid code payload
    store.setItem(PENDING_ACTIVATE_CODE_KEY, JSON.stringify({ code: '123456', at: t0 }));
    assert.equal(takePendingActivateCode(store, t0), null);

    // clearPendingActivateCode
    savePendingActivateCode('ABCD-EFGH-IJKL', store, t0);
    clearPendingActivateCode(store);
    assert.equal(store.map.has(PENDING_ACTIVATE_CODE_KEY), false);

    // Blocked storage never throws
    const blocked = memoryStorage({ throwOnGet: true, throwOnSet: true, throwOnRemove: true });
    assert.equal(savePendingActivateCode('ABCD-EFGH-IJKL', blocked, t0), false);
    assert.equal(takePendingActivateCode(blocked, t0), null);
    assert.doesNotThrow(() => clearPendingActivateCode(blocked));
  });

  test('activateNextDestination matches only inactive accounts with exact /activate', () => {
    assert.equal(activateNextDestination({ isActive: false }, '/activate'), '/activate');
    assert.equal(activateNextDestination({ isActive: false }, '/activate/'), null);
    assert.equal(activateNextDestination({ isActive: false }, '/activate?x=1'), null);
    assert.equal(activateNextDestination({ isActive: false }, '/activate/foo'), null);
    assert.equal(activateNextDestination({ isActive: false }, '/courses'), null);
    assert.equal(activateNextDestination({ isActive: true }, '/activate'), null);
    assert.equal(activateNextDestination(null, '/activate'), null);
    assert.equal(activateNextDestination({ isActive: false }, 'https://evil.example/activate'), null);
  });

  test('parseActivateError classifies strictly by status and error_code, never prose', () => {
    assert.equal(parseActivateError(401, {}).kind, 'unauthorized');

    const r429 = parseActivateError(429, { detail: { error_code: 'activate_rate_limited', message: 'Thử lại sau 15 phút' } });
    assert.equal(r429.kind, 'rate_limited');
    assert.equal(r429.message, 'Bạn thử hơi nhiều lần. Đợi một lúc rồi thử lại');
    assert.doesNotMatch(r429.message, /phút|\d+/);

    assert.equal(parseActivateError(503, { detail: { error_code: 'activation_unavailable' } }).kind, 'unavailable');
    assert.equal(parseActivateError(503, { detail: { error_code: 'activation_conflict' } }).kind, 'unavailable');
    assert.equal(parseActivateError(503, { detail: { error_code: 'activation_incomplete' } }).kind, 'uncertain');
    assert.equal(parseActivateError(503, null).kind, 'uncertain');
    const promote = parseActivateError(503, {
      detail: { error_code: 'promote_incomplete', ref: 'REQ-999', message: 'Mã đã được kích hoạt nhưng chưa cấp quyền.' },
    });
    assert.equal(promote.kind, 'promote_incomplete');
    assert.match(promote.message, /REQ-999/);
    assert.equal(parseActivateError(409, { detail: { error_code: 'already_has_course', message: 'anything' } }).kind, 'already_has_course');
    assert.equal(parseActivateError(400, { detail: { error_code: 'already_used_by_you', message: 'different prose' } }).kind, 'already_used_by_you');
    assert.equal(parseActivateError(400, { detail: { error_code: 'code_unusable', message: 'Bạn đã kích hoạt mã này rồi.' } }).kind, 'code_unusable');

    // Prose without error_code MUST NOT trigger `already_used_by_you`
    const proseOnly = parseActivateError(400, { detail: 'Bạn đã kích hoạt mã này rồi.' });
    assert.equal(proseOnly.kind, 'other');
    assert.equal(proseOnly.code, null);

    assert.equal(parseActivateError(500, {}).kind, 'uncertain');
    assert.equal(parseActivateError(0, {}).kind, 'uncertain');
  });

  test('describeGrantRows obeys the 00:15 31/12 design note', () => {
    // All empty -> no table, neutral copy, zero mention of teacher code
    const empty = describeGrantRows({});
    assert.equal(empty.emptyAll, true);
    assert.equal(empty.rows.length, 0);
    assert.equal(empty.message, 'Mã dùng được. Bấm xác nhận để mở quyền đi kèm mã.');
    assert.doesNotMatch(empty.message, /giáo viên/i);

    // kind set + ai_credits null -> explicit "mã này không kèm lượt"
    const noCredits = describeGrantRows({ kind: 'course', course_label: 'IELTS 6.5', ai_credits: null });
    assert.equal(noCredits.emptyAll, false);
    assert.deepEqual(
      noCredits.rows.find((r) => r.key === 'ai_credits'),
      { key: 'ai_credits', label: 'Lượt chấm AI', value: 'mã này không kèm lượt' },
    );

    // Legacy class code (kind null) + ai_credits null -> hide ai_credits row
    const legacy = describeGrantRows({ kind: null, cohort_label: 'Lớp K12', ai_credits: null });
    assert.equal(legacy.emptyAll, false);
    assert.equal(legacy.rows.some((r) => r.key === 'ai_credits'), false);
    assert.deepEqual(legacy.rows, [{ key: 'cohort', label: 'Lớp', value: 'Lớp K12' }]);

    // Full grant rows
    const full = describeGrantRows({
      kind: 'course',
      course_label: 'IELTS Intensive',
      cohort_label: 'T01',
      days: 90,
      expires_on: '2027-03-31',
      ai_credits: 12,
      code_expires_on: '2027-01-15',
    });
    assert.equal(full.emptyAll, false);
    assert.deepEqual(full.rows, [
      { key: 'course', label: 'Khoá học', value: 'IELTS Intensive' },
      { key: 'cohort', label: 'Lớp', value: 'T01' },
      { key: 'duration', label: 'Thời hạn', value: '90 ngày · đến 31/03/2027' },
      { key: 'ai_credits', label: 'Lượt chấm AI', value: '12 lượt' },
      { key: 'code_expires', label: 'Hạn nhập mã', value: '15/01/2027' },
    ]);
  });

  test('postActivationDestination respects onboardingCompleted and learnerV2', () => {
    assert.equal(postActivationDestination({ onboardingCompleted: true, learnerV2: true }), '/course');
    assert.equal(postActivationDestination({ onboardingCompleted: true, learnerV2: false }), '/course');
    assert.equal(postActivationDestination({ onboardingCompleted: false, learnerV2: true }), '/start');
    assert.equal(postActivationDestination({ onboardingCompleted: false, learnerV2: false }), '/onboarding');
    assert.equal(postActivationDestination(null), '/course');
  });
});
