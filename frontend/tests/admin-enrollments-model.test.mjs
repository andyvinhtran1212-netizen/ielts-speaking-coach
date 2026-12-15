import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ORDER_FILTER_TABS,
  adminOrderErrorText,
  adminOrdersQuery,
  canCancelOrder,
  canConfirmOrder,
  canRequestInfoOrder,
  formatAdminVnd,
  isAmbiguousOrderError,
  isOrderActionConfirmed,
  orderEventLabel,
  orderStatusLabel,
  parseOptionalVnd,
  searchExceedsMaxCodePoints,
  trimOrderSearch,
  validateCancelDraft,
  validateConfirmDraft,
  validateRequestInfoDraft,
} from '../lib/admin-enrollments-model.mjs';

test('adminOrdersQuery builds status, late, q, cursor, and limit cleanly', () => {
  const reported = adminOrdersQuery('transfer_reported', '  hv@example.com ');
  assert.equal(reported.get('status'), 'transfer_reported');
  assert.equal(reported.get('late'), null);
  assert.equal(reported.get('q'), 'hv@example.com');
  assert.equal(reported.get('limit'), '50');
  assert.equal(reported.get('cursor'), null);

  const late = adminOrdersQuery('late', '', 'cur-1');
  assert.equal(late.get('status'), null);
  assert.equal(late.get('late'), 'true');
  assert.equal(late.get('q'), null);
  assert.equal(late.get('cursor'), 'cur-1');

  const all = adminOrdersQuery('all', 'AVER-AB12CD');
  assert.equal(all.get('status'), null);
  assert.equal(all.get('late'), null);
  assert.equal(all.get('q'), 'AVER-AB12CD');

  assert.equal(trimOrderSearch('\u001C\u001F\u0085 hv@example.com \u0085\u001D'), 'hv@example.com');
  assert.equal(trimOrderSearch('\uFEFFhv@example.com'), '\uFEFFhv@example.com');
  assert.equal(searchExceedsMaxCodePoints('😀'.repeat(254), 254), false);
  assert.equal(searchExceedsMaxCodePoints('😀'.repeat(255), 254), true);

  assert.equal(
    ORDER_FILTER_TABS.some((tab) => tab.key === 'transfer_reported' && tab.countKey === 'transfer_reported'),
    true,
  );
});

test('action gating reflects backend enrollment order lifecycle', () => {
  assert.equal(canConfirmOrder({ status: 'transfer_reported' }), true);
  assert.equal(canConfirmOrder({ status: 'expired' }), true);
  assert.equal(canConfirmOrder({ status: 'confirmed' }), false);
  assert.equal(canConfirmOrder({ status: 'cancelled' }), false);

  assert.equal(canRequestInfoOrder({ status: 'transfer_reported' }), true);
  assert.equal(canRequestInfoOrder({ status: 'needs_info' }), true);
  assert.equal(canRequestInfoOrder({ status: 'expired' }), false);
  assert.equal(canRequestInfoOrder({ status: 'confirmed' }), false);

  assert.equal(canCancelOrder({ status: 'awaiting_transfer' }), true);
  assert.equal(canCancelOrder({ status: 'expired' }), false);
  assert.equal(canCancelOrder({ status: 'confirmed' }), false);
  assert.equal(canCancelOrder({ status: 'cancelled' }), false);
});

test('parseOptionalVnd rejects malformed separators and accepts valid integer/thousands shapes', () => {
  assert.deepEqual(parseOptionalVnd(''), { ok: true, value: null });
  assert.deepEqual(parseOptionalVnd('2500000'), { ok: true, value: 2500000 });
  assert.deepEqual(parseOptionalVnd('1.250.000'), { ok: true, value: 1250000 });
  assert.deepEqual(parseOptionalVnd('1,250,000'), { ok: true, value: 1250000 });
  assert.deepEqual(parseOptionalVnd('1 250 000'), { ok: true, value: 1250000 });

  assert.equal(parseOptionalVnd('1,5').ok, false);
  assert.equal(parseOptionalVnd('.').ok, false);
  assert.equal(parseOptionalVnd('1.2.3').ok, false);
  assert.equal(parseOptionalVnd('10.00').ok, false);
  assert.equal(parseOptionalVnd('-100').ok, false);
  assert.equal(parseOptionalVnd('abc').ok, false);

  const expiredConfirmBlocked = validateConfirmDraft(
    { status: 'expired', tuition_vnd: 2000000 },
    { allowExpired: false, note: '', receivedVndRaw: '' },
  );
  assert.equal(expiredConfirmBlocked.ok, false);

  const expiredConfirmAllowed = validateConfirmDraft(
    { status: 'expired', tuition_vnd: 2000000 },
    { allowExpired: true, note: 'Đã nhận sao kê', receivedVndRaw: '2.100.000' },
  );
  assert.deepEqual(expiredConfirmAllowed, {
    ok: true,
    body: {
      note: 'Đã nhận sao kê',
      allow_expired: true,
      received_vnd: 2100000,
    },
  });

  const underpaidInvalid = validateRequestInfoDraft(
    { tuition_vnd: 2000000 },
    { infoKind: 'underpaid', receivedVndRaw: '2000000', message: 'Thiếu 200k' },
  );
  assert.equal(underpaidInvalid.ok, false);

  const underpaidValid = validateRequestInfoDraft(
    { tuition_vnd: 2000000 },
    { infoKind: 'underpaid', receivedVndRaw: '1500000', message: 'Bạn mới chuyển 1.500.000đ.' },
  );
  assert.deepEqual(underpaidValid, {
    ok: true,
    body: {
      info_kind: 'underpaid',
      received_vnd: 1500000,
      message: 'Bạn mới chuyển 1.500.000đ.',
      supplement_by: null,
    },
  });

  const cancelMismatch = validateCancelDraft(
    { order_code: 'AVER-AB12CD' },
    { message: 'Hết thời hạn chuyển khoản', confirmOrderCode: 'AVER-WRONG1' },
  );
  assert.equal(cancelMismatch.ok, false);

  const cancelPunctMismatch = validateCancelDraft(
    { order_code: 'AVER-AB12CD' },
    { message: 'Học viên yêu cầu huỷ đơn', confirmOrderCode: 'AVER-AB_12CD' },
  );
  assert.equal(cancelPunctMismatch.ok, false);

  const cancelOk = validateCancelDraft(
    { order_code: 'AVER-AB12CD' },
    { message: 'Học viên yêu cầu huỷ đơn', confirmOrderCode: 'aver ab12cd' },
  );
  assert.deepEqual(cancelOk, {
    ok: true,
    body: {
      message: 'Học viên yêu cầu huỷ đơn',
      confirm_order_code: 'aver ab12cd',
    },
  });
});

test('canonical backend event labels, currency formatting, and 24h AAL2 step-up error copy are accurate', () => {
  assert.equal(orderStatusLabel('transfer_reported'), 'Đã báo chuyển');
  assert.equal(orderEventLabel('create'), 'Tạo đơn');
  assert.equal(orderEventLabel('report_transfer', { from_status: 'awaiting_transfer' }), 'Học viên báo đã chuyển');
  assert.equal(orderEventLabel('report_transfer', { from_status: 'expired' }), 'Học viên báo chuyển sau hạn');
  assert.equal(orderEventLabel('confirm', { from_status: 'transfer_reported' }), 'Admin xác nhận');
  assert.equal(orderEventLabel('confirm', { from_status: 'expired' }), 'Admin mở lại & xác nhận');
  assert.equal(orderEventLabel('cancel'), 'Huỷ đơn');
  assert.equal(orderEventLabel('expire'), 'Tự động hết hạn');
  assert.equal(formatAdminVnd(1500000).includes('1.500.000'), true);

  const stepUp = adminOrderErrorText({ status: 403, detail: { code: 'step_up_required' } }, 'xác nhận đơn');
  assert.equal(stepUp.stepUp, true);
  assert.equal(stepUp.text.includes('AAL2'), true);

  const cooloff = adminOrderErrorText(
    { status: 403, detail: { code: 'step_up_required', reason: 'new_factor_cooloff' } },
    'huỷ đơn',
  );
  assert.equal(cooloff.stepUp, true);
  assert.equal(cooloff.text.includes('24 giờ'), true);

  const forbidden = adminOrderErrorText({ status: 403, detail: { code: 'forbidden' } }, 'huỷ đơn');
  assert.equal(forbidden.stepUp, false);

  assert.equal(isAmbiguousOrderError({ status: 503, detail: 'Service Unavailable' }), true);
  assert.equal(isAmbiguousOrderError(new TypeError('Failed to fetch')), true);
  assert.equal(isAmbiguousOrderError({ status: 408 }), true);
  assert.equal(isAmbiguousOrderError({ status: 409 }), false);
  assert.equal(isAmbiguousOrderError({ status: 422 }), false);
  assert.equal(isAmbiguousOrderError({ status: 401 }), false);

  const prevOrder = { id: 'o1', status: 'needs_info', admin_message: 'Cũ', info_kind: 'underpaid', events: [{ action: 'request_info' }] };
  assert.equal(isOrderActionConfirmed('confirm', prevOrder, { ...prevOrder, status: 'confirmed' }), true);
  assert.equal(isOrderActionConfirmed('confirm', prevOrder, { ...prevOrder, status: 'needs_info' }), false);
  assert.equal(isOrderActionConfirmed('cancel', prevOrder, { ...prevOrder, status: 'cancelled' }), true);
  assert.equal(isOrderActionConfirmed('request_info', prevOrder, prevOrder), false);
  assert.equal(
    isOrderActionConfirmed('request_info', prevOrder, {
      ...prevOrder,
      admin_message: 'Mới',
      events: [{ action: 'request_info' }, { action: 'request_info' }],
    }),
    true,
  );
});
