// ENROLL-0060 FR-037…FR-040, FR-055: the /enroll/[orderCode] model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  carryFor, carryText, holdHours, isEarlyRenewal, normalizeOrder, pollsStatus, rawAccountNo, rawAmount, reportTransferPayload, screenFor, shortfall, TRANSFER_NOTE_MAX, vnd, whenText,
} from '../lib/enroll-order-model.mjs';

const order = (over = {}) => ({
  order: {
    order_code: 'AVER-ABC234', status: 'awaiting_transfer', product: { slug: 'writing-6', title: 'Khoá Writing for IELTS' },
    tuition_vnd: 10000, pay_by: '2026-11-25T05:00:00Z', created_at: '2026-11-23T05:00:00Z',
    transfer: { bank_name: 'Ngân hàng giả', account_no: '0123 4567 89', account_name: 'AVER GIA', amount_vnd: 10000, memo: 'AVER-ABC234', vietqr_payload: null },
    ...over,
  },
});

test('normalizeOrder keeps the Order fields and rejects other shapes', () => {
  const o = normalizeOrder(order());
  assert.equal(o.code, 'AVER-ABC234');
  assert.equal(o.title, 'Khoá Writing for IELTS');
  assert.deepEqual(o.transfer, { bankName: 'Ngân hàng giả', accountNo: '0123 4567 89', accountName: 'AVER GIA', amount: 10000, memo: 'AVER-ABC234', payload: null });
  assert.equal(normalizeOrder(order({ status: 'paid' })), null);
  assert.equal(normalizeOrder({ order_code: 'AVER-ABC234' }), null);
  assert.equal(normalizeOrder(order({ transfer: { account_no: '', amount_vnd: 1, memo: 'x' } })).transfer, null);
  assert.equal(normalizeOrder(order({ info_kind: 'weird' })).infoKind, null);
  assert.equal(normalizeOrder(order({ cancel_reason: 'robot' })).cancelReason, null);
});

test('FR-037: one screen per status; only screen 3 asks again', () => {
  const screens = ['awaiting_transfer', 'transfer_reported', 'needs_info', 'confirmed', 'expired', 'cancelled']
    .map((status) => normalizeOrder(order({ status })));
  assert.deepEqual(screens.map(screenFor), ['transfer', 'waiting', 'waiting', 'unlocked', 'closed', 'closed']);
  assert.deepEqual(screens.map(pollsStatus), [false, true, true, false, false, false]);
  assert.equal(screenFor(null), null);
});

test('FR-038: copy values are raw', () => {
  assert.equal(rawAccountNo('0123 4567 89'), '0123456789');
  assert.equal(rawAmount(10000), '10000');
  assert.equal(rawAmount('10.000 đ'), '10000');
  assert.equal(vnd(1200000), '1.200.000 đ');
});

test('screen 6 numbers, hold hours and Vietnam time', () => {
  const under = normalizeOrder(order({ status: 'needs_info', info_kind: 'underpaid', tuition_vnd: 1200000, received_vnd: 1000000 }));
  assert.deepEqual(shortfall(under), { received: 1000000, tuition: 1200000, missing: 200000 });
  assert.equal(shortfall(normalizeOrder(order({ status: 'needs_info', info_kind: 'not_found' }))), null);
  assert.equal(holdHours(normalizeOrder(order())), 48);
  assert.equal(whenText('2026-11-23T07:30:00Z'), '14:30, ngày 23/11/2026');
  assert.equal(whenText(null), null);
});

test('FR-055 & RENEW-ORDER-START-DATE-1: carried credits match slug, expiry instant, and enrollment_order source', () => {
  const TARGET_EXP = '2027-05-06T16:59:59Z';
  const courses = { items: [
    // Old expired row comes first (fetch_entitlement_rows orders by created_at).
    { product_slug: 'writing-6', source: 'enrollment_order', expires_at: '2027-02-05T16:59:59Z', credits: { carry_balance: 0 } },
    // Admin grant with identical expiry must NEVER be matched.
    { product_slug: 'writing-6', source: 'admin_grant', expires_at: '2027-05-06T23:59:59+07:00', credits: { carry_balance: 99, carry_expires_at: '2027-05-20T00:00:00Z' } },
    // Different course.
    { product_slug: 'speaking-6', source: 'enrollment_order', expires_at: TARGET_EXP, credits: { carry_balance: 3, carry_expires_at: '2026-12-30T16:59:59Z' } },
    // True renewed entitlement (equivalent instant in +07:00 offset).
    { product_slug: 'writing-6', source: 'enrollment_order', expires_at: '2027-05-06T23:59:59+07:00', credits: { carry_balance: 7, carry_expires_at: '2026-12-30T16:59:59Z' } },
  ] };
  assert.equal(carryText(carryFor(courses, 'writing-6', TARGET_EXP)), 'Chuyển từ kỳ trước: 7 lượt, dùng đến 30/12/2026');
  assert.equal(carryFor({ items: [{ product_slug: 'writing-6', source: 'enrollment_order', expires_at: TARGET_EXP, credits: { carry_balance: 0 } }] }, 'writing-6', TARGET_EXP), null);
  assert.equal(carryFor(courses, 'reading-6', TARGET_EXP), null);
  assert.equal(carryFor(courses, 'writing-6', null), null);
  assert.equal(carryFor(courses, 'writing-6', '2028-01-01T00:00:00Z'), null);
  assert.equal(carryFor(null, 'writing-6', TARGET_EXP), null);
  assert.equal(carryText(null), null);
});

test('isEarlyRenewal compares server start vs confirmed_at and hides once started (616)', () => {
  const firstPurchaseClockBehind = {
    confirmedAt: '2027-01-10T10:05:00Z',
    entitlementStartsAt: '2027-01-10T10:05:00Z',
  };
  assert.equal(isEarlyRenewal(firstPurchaseClockBehind, Date.parse('2027-01-10T10:00:00Z')), false);

  const early = {
    confirmedAt: '2027-01-10T10:00:00Z',
    entitlementStartsAt: '2027-02-05T23:59:59.999999+07:00',
  };
  assert.equal(isEarlyRenewal(early, Date.parse('2027-01-10T10:05:00Z')), true);
  assert.equal(isEarlyRenewal(early, Date.parse('2027-02-06T00:00:00Z')), false);
  assert.equal(isEarlyRenewal({ confirmedAt: '2027-01-10T10:00:00Z', entitlementStartsAt: null }, Date.parse('2027-01-10T10:00:00Z')), false);
});

test('TRANSFER-WRONG-MEMO-NOTE-1: reportTransferPayload trims, caps at 1000 chars, and returns {} when blank', () => {
  assert.deepEqual(reportTransferPayload(undefined), {});
  assert.deepEqual(reportTransferPayload(''), {});
  assert.deepEqual(reportTransferPayload('   \n\t  '), {});
  assert.deepEqual(reportTransferPayload('  Nguyễn Văn A, VCB 14:30  '), { note: 'Nguyễn Văn A, VCB 14:30' });
  const over = `  ${'x'.repeat(1150)}  `;
  assert.equal(reportTransferPayload(over).note.length, TRANSFER_NOTE_MAX);
});

test('FR-044: no forbidden words in the new files', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.join(here, '../app/(authed-v2-enroll)/enroll/[orderCode]');
  const files = [...readdirSync(dir).map((f) => path.join(dir, f)), path.join(here, '../lib/enroll-order-model.mjs')];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /(^|[^\p{L}])(mua|bán|giá|đơn hàng|thầy|giảng viên)(?![\p{L}])/iu, file);
  }
});
