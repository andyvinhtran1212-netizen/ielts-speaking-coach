import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ORDER_FILTER_TABS,
  RECEIVED_TOTAL_HINT,
  RECEIVED_TOTAL_LABEL,
  adminOrderErrorText,
  bankEventRows,
  bankOutcomeLabel,
  bankReadFailure,
  bankSummary,
  bankSummaryNote,
  adminOrdersQuery,
  belowTuitionWarning,
  canCancelOrder,
  canConfirmOrder,
  canRequestInfoOrder,
  formatAdminVnd,
  isAmbiguousOrderError,
  isOrderActionConfirmed,
  openAlertLines,
  orderEventLabel,
  orderStatusLabel,
  parseOptionalVnd,
  receivedAgainstTuition,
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

  assert.equal(trimOrderSearch(' hv@example.com '), 'hv@example.com');
  assert.equal(trimOrderSearch('﻿hv@example.com'), '﻿hv@example.com');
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
  assert.match(expiredConfirmBlocked.error, /Đơn đã hết hạn/);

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

  const prevOrder = {
    id: 'o1',
    status: 'needs_info',
    admin_message: 'Cũ',
    info_kind: 'underpaid',
    received_vnd: 1500000,
    events: [{ at: '2026-12-15T01:00:00Z', action: 'request_info', from_status: 'transfer_reported', to_status: 'needs_info', actor_kind: 'admin', actor_id: 'admin-1', note: 'underpaid' }],
  };
  assert.equal(
    isOrderActionConfirmed(
      { kind: 'confirm', actorId: 'admin-1', receivedVnd: 2000000, note: 'OK' },
      prevOrder,
      {
        ...prevOrder,
        status: 'confirmed',
        received_vnd: 2000000,
        events: [
          ...prevOrder.events,
          { at: '2026-12-15T02:00:00Z', action: 'confirm', from_status: 'needs_info', to_status: 'confirmed', actor_kind: 'admin', actor_id: 'admin-1', note: 'OK' },
        ],
      },
    ),
    true,
  );
  // Status match without a new matching event fails closed.
  assert.equal(
    isOrderActionConfirmed(
      { kind: 'confirm', actorId: 'admin-1', receivedVnd: null, note: null },
      prevOrder,
      { ...prevOrder, status: 'confirmed' },
    ),
    false,
  );
  // Mismatched order ID fails closed.
  assert.equal(
    isOrderActionConfirmed(
      { kind: 'confirm', actorId: 'admin-1', receivedVnd: null, note: null },
      prevOrder,
      {
        ...prevOrder,
        id: 'o2',
        status: 'confirmed',
        events: [
          ...prevOrder.events,
          { at: '2026-12-15T02:00:00Z', action: 'confirm', from_status: 'needs_info', to_status: 'confirmed', actor_kind: 'admin', actor_id: 'admin-1', note: null },
        ],
      },
    ),
    false,
  );
  // Concurrent learner cancellation does not satisfy admin cancel.
  assert.equal(
    isOrderActionConfirmed(
      { kind: 'cancel', actorId: 'admin-1', message: 'Admin huỷ' },
      prevOrder,
      {
        ...prevOrder,
        status: 'cancelled',
        cancel_reason: 'learner',
        cancel_note: null,
        events: [
          ...prevOrder.events,
          { at: '2026-12-15T02:00:00Z', action: 'cancel', from_status: 'needs_info', to_status: 'cancelled', actor_kind: 'learner', actor_id: 'user-1', note: null },
        ],
      },
    ),
    false,
  );
  // Competing admin action does not satisfy another admin's pending submission.
  assert.equal(
    isOrderActionConfirmed(
      { kind: 'cancel', actorId: 'admin-1', message: 'Admin huỷ' },
      prevOrder,
      {
        ...prevOrder,
        status: 'cancelled',
        cancel_reason: 'admin',
        cancel_note: 'Admin huỷ',
        events: [
          ...prevOrder.events,
          { at: '2026-12-15T02:00:00Z', action: 'cancel', from_status: 'needs_info', to_status: 'cancelled', actor_kind: 'admin', actor_id: 'admin-2', note: 'Admin huỷ' },
        ],
      },
    ),
    false,
  );
  // Identical repeat request_info succeeds when a matching new event for actorId is appended.
  assert.equal(
    isOrderActionConfirmed(
      { kind: 'request_info', actorId: 'admin-1', infoKind: 'underpaid', receivedVnd: 1500000, message: 'Cũ' },
      prevOrder,
      {
        ...prevOrder,
        events: [
          ...prevOrder.events,
          { at: '2026-12-15T03:00:00Z', action: 'request_info', from_status: 'needs_info', to_status: 'needs_info', actor_kind: 'admin', actor_id: 'admin-1', note: 'underpaid' },
        ],
      },
    ),
    true,
  );
  // Missing actorId fails closed instead of matching any admin event.
  assert.equal(
    isOrderActionConfirmed(
      { kind: 'confirm', actorId: null, receivedVnd: 2000000, note: 'OK' },
      prevOrder,
      {
        ...prevOrder,
        status: 'confirmed',
        received_vnd: 2000000,
        events: [
          ...prevOrder.events,
          { at: '2026-12-15T04:00:00Z', action: 'confirm', from_status: 'needs_info', to_status: 'confirmed', actor_kind: 'admin', actor_id: 'admin-1', note: 'OK' },
        ],
      },
    ),
    false,
  );
});

// ORDER-RECEIVED-TOTAL-LABEL-1 (D-296)
test('the confirm box requires the total received; below or above the tuition also needs a note', () => {
  const order = { status: 'transfer_reported', tuition_vnd: 2500000 };
  const draft = (receivedVndRaw, note = '') => ({ receivedVndRaw, note, allowExpired: false });

  for (const empty of ['', '   ', undefined]) {
    const result = validateConfirmDraft(order, draft(empty));
    assert.equal(result.ok, false);
    assert.match(result.error, /tổng số tiền đã nhận cho đơn này/);
  }
  assert.equal(validateConfirmDraft(order, draft('abc')).ok, false);

  const below = validateConfirmDraft(order, draft('2.000.000'));
  assert.equal(below.ok, false);
  assert.match(below.error, /Thấp hơn học phí 2\.500\.000 đ/);
  assert.equal(validateConfirmDraft(order, draft('2.000.000', '   ')).ok, false);
  assert.deepEqual(validateConfirmDraft(order, draft('2.000.000', 'Giảm giá 20%')), {
    ok: true, body: { note: 'Giảm giá 20%', allow_expired: false, received_vnd: 2000000 },
  });

  const above = validateConfirmDraft(order, draft('2600000'));
  assert.equal(above.ok, false);
  assert.match(above.error, /lớn hơn học phí/);
  assert.equal(validateConfirmDraft(order, draft('2600000', 'Chuyển dư 100k')).ok, true);

  // The total is never guessed: an exact match needs no note, and 0 is a typed number, not "empty".
  assert.deepEqual(validateConfirmDraft(order, draft('2500000')), {
    ok: true, body: { note: null, allow_expired: false, received_vnd: 2500000 },
  });
  assert.equal(validateConfirmDraft(order, draft('0')).ok, false);
  assert.equal(validateConfirmDraft(order, draft('0', 'Miễn phí theo thỏa thuận')).body.received_vnd, 0);
});

test('receivedAgainstTuition classifies the typed total; the label and hint are shared', () => {
  const order = { tuition_vnd: 2500000 };
  assert.deepEqual(receivedAgainstTuition(order, ''), { state: 'empty', value: null });
  assert.deepEqual(receivedAgainstTuition(order, 'x'), { state: 'invalid', value: null });
  assert.deepEqual(receivedAgainstTuition(order, '2.499.999'), { state: 'below', value: 2499999 });
  assert.deepEqual(receivedAgainstTuition(order, '2500000'), { state: 'equal', value: 2500000 });
  assert.deepEqual(receivedAgainstTuition(order, '2500001'), { state: 'above', value: 2500001 });
  assert.equal(RECEIVED_TOTAL_LABEL, 'Tổng số tiền đã nhận cho đơn này');
  assert.equal(RECEIVED_TOTAL_HINT, 'Cộng cả các lần chuyển bù.');
  assert.equal(belowTuitionWarning(order),
    `Thấp hơn học phí 2.500.000 đ: dùng 'Yêu cầu bổ sung' nếu chưa đủ, hoặc ghi chú lý do (giảm giá/miễn).`);
});

test('SePay auto-confirm is labelled apart from an admin confirm', () => {
  const note = 'Tự xác nhận qua SePay · giao dịch 123';
  assert.equal(orderEventLabel('confirm', { actor_kind: 'system', note }), 'Tự xác nhận qua SePay');
  // Only the system actor with that note: an admin typing the same words is still an admin.
  assert.equal(orderEventLabel('confirm', { actor_kind: 'admin', note, from_status: 'transfer_reported' }), 'Admin xác nhận');
  assert.equal(orderEventLabel('confirm', { actor_kind: 'system', note: 'khác' }), 'Admin xác nhận');
});

test('bank outcome labels: every unmatched outcome is plain Vietnamese; stuck processing says so', () => {
  const cases = {
    amount_mismatch: 'Số tiền khác học phí',
    no_code: 'Không thấy mã đơn',
    multi_code: 'Có nhiều mã đơn',
    order_not_waiting: 'Đơn không ở trạng thái chờ tiền',
    order_needs_info: 'Đơn đang chờ bổ sung',
    rpc_refused: 'Hệ thống từ chối xác nhận',
    account_mismatch: 'Sai tài khoản nhận',
    processing: 'Đang xử lý',
  };
  for (const [outcome, label] of Object.entries(cases)) {
    assert.equal(bankOutcomeLabel({ outcome }), label, outcome);
  }
  assert.equal(bankOutcomeLabel({ outcome: 'processing', stuck: true }), 'Chưa xử lý xong');
  assert.equal(bankOutcomeLabel({ outcome: 'no_code', stuck: true }), 'Không thấy mã đơn');
  assert.equal(bankOutcomeLabel(null), '—');
});

test('bankEventRows keeps content only with an order code and rpc_error only for rpc_refused', () => {
  const rows = bankEventRows([
    { id: 'a', outcome: 'rpc_refused', amount_vnd: 90000, order_code: 'AVER-AB12CD', order_id: 'o1',
      order_status: 'transfer_reported', rpc_error: 'already_confirmed', content: 'AVER-AB12CD',
      received_at: '2026-12-19T03:00:00Z' },
    { id: 'b', outcome: 'no_code', amount_vnd: 50000, order_code: null, order_id: null, order_status: 'confirmed',
      rpc_error: 'x', content: 'tien hoc', received_at: '2026-12-19T02:00:00Z' },
    { outcome: 'no_code' },
    null,
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].label, 'Hệ thống từ chối xác nhận');
  assert.equal(rows[0].rpcError, 'already_confirmed');
  assert.equal(rows[0].content, 'AVER-AB12CD');
  assert.equal(rows[0].orderId, 'o1');
  assert.equal(rows[0].orderStatus, 'transfer_reported');
  assert.equal(rows[0].amount, formatAdminVnd(90000));
  assert.equal(rows[1].content, null);
  assert.equal(rows[1].rpcError, null);
  assert.equal(rows[1].orderId, null);
  // An order_status without an order_id is ignored: nothing to settle.
  assert.equal(rows[1].orderStatus, null);
  assert.equal(rows[1].settled, false);
  assert.equal(rows[1].stuck, false);
  assert.deepEqual(bankEventRows('nope'), []);
});

test('rows: newest first; a row whose order is confirmed or cancelled is settled and goes last', () => {
  const rows = bankEventRows([
    { id: 'old', outcome: 'no_code', received_at: '2026-12-10T00:00:00Z' },
    { id: 'done', outcome: 'amount_mismatch', order_id: 'o1', order_status: 'confirmed', received_at: '2026-12-19T09:00:00Z' },
    { id: 'new', outcome: 'multi_code', received_at: '2026-12-19T08:00:00Z' },
    { id: 'gone', outcome: 'order_not_waiting', order_id: 'o2', order_status: 'cancelled', received_at: '2026-12-18T00:00:00Z' },
    { id: 'expired', outcome: 'order_not_waiting', order_id: 'o3', order_status: 'expired', received_at: '2026-12-11T00:00:00Z' },
  ]);
  assert.deepEqual(rows.map((r) => r.id), ['new', 'expired', 'old', 'done', 'gone']);
  assert.deepEqual(rows.map((r) => r.settled), [false, false, false, true, true]);
});

test('bankSummary takes the window counts from the route; malformed → null, never 0', () => {
  const ok = { items: [{ id: '1' }], counts: { need_action: 2, no_order: 3 }, total: 140, truncated: true, scan_complete: true };
  assert.deepEqual(bankSummary(ok), { needAction: 2, noOrder: 3, total: 140, shown: 1, truncated: true, complete: true });
  assert.equal(bankSummary({ ...ok, counts: undefined }), null);
  assert.equal(bankSummary({ ...ok, counts: { need_action: -1, no_order: 3 } }), null);
  assert.equal(bankSummary({ ...ok, counts: { need_action: '2', no_order: 3 } }), null);
  assert.equal(bankSummary({ ...ok, total: 1.5 }), null);
  assert.equal(bankSummary({ ...ok, truncated: 'yes' }), null);
  assert.equal(bankSummary({ ...ok, items: null }), null);
  assert.equal(bankSummary(null), null);
});

test('bankSummaryNote: says when the list is cut or the window is past the scan cap', () => {
  const base = { needAction: 0, noOrder: 0, total: 40, shown: 40, truncated: false, complete: true };
  assert.equal(bankSummaryNote(base), null);
  assert.equal(bankSummaryNote(null), null);
  assert.equal(bankSummaryNote({ ...base, total: 140, shown: 100, truncated: true }),
    'Đang hiện 100/140 dòng, dòng cần xử lý và không có đơn xếp trước. Số đếm tính trên cả 30 ngày.');
  assert.equal(bankSummaryNote({ ...base, total: 5000, shown: 100, truncated: true, complete: false }),
    'Có hơn 5.000 dòng trong 30 ngày: số đếm chỉ tính 5.000 dòng mới nhất.');
});

test('a failed read: only 503 bank_log_unavailable hides the block; anything else is an error, never 0 rows', () => {
  const err = (status, error_code) => Object.assign(new Error('x'), { status, detail: { error_code } });
  assert.equal(bankReadFailure(err(503, 'bank_log_unavailable')), 'hidden');
  assert.equal(bankReadFailure(err(503, 'service_unavailable')), 'error');
  assert.equal(bankReadFailure(err(500, 'bank_log_read_failed')), 'error');
  assert.equal(bankReadFailure(err(500, 'bank_log_unavailable')), 'error');
  assert.equal(bankReadFailure(new Error('network')), 'error');
  assert.equal(bankReadFailure(null), 'error');
});

test('openAlertLines: waiting, unsent, failure and hidden cases (OPEN-ALERT-WAITING-COUNT-1)', () => {
  assert.deepEqual(openAlertLines({
    open_alerts_waiting: [{ product_title: 'A', waiting: 2 }, { product_title: 'B', waiting: 1 }],
    open_alerts_unsent_after_open: [{ product_title: 'C', unsent: 4, not_queued: 1, pending: 2, failed: 1 }],
    open_alerts_lookup_failed: false,
  }), {
    waiting: 'Đang chờ mở: A · 2 người · B · 1 người',
    unsent: '⚠ C đã mở, chưa gửi thư: 4 (1 chưa xếp hàng, 2 chờ gửi, 1 lỗi)',
    failed: false,
  });
  // Queued-but-pending mail still shows (HOLD f9a55d2): queued is not sent.
  assert.equal(openAlertLines({
    open_alerts_unsent_after_open: [{ product_title: 'C', unsent: 2, not_queued: 0, pending: 2, failed: 0 }],
  }).unsent, '⚠ C đã mở, chưa gửi thư: 2 (2 chờ gửi)');
  assert.equal(openAlertLines({
    open_alerts_unsent_after_open: [{ product_title: 'C', unsent: 0, not_queued: 0, pending: 0, failed: 0 }],
  }).unsent, null);
  assert.deepEqual(openAlertLines({ open_alerts_waiting: null, open_alerts_unsent_after_open: null, open_alerts_lookup_failed: true }),
    { waiting: null, unsent: null, failed: true });
  assert.deepEqual(openAlertLines({ open_alerts_waiting: null, open_alerts_unsent_after_open: null, open_alerts_lookup_failed: false }),
    { waiting: null, unsent: null, failed: false });
  assert.deepEqual(openAlertLines({}), { waiting: null, unsent: null, failed: false });
  assert.deepEqual(openAlertLines(null), { waiting: null, unsent: null, failed: false });
  // Malformed or zero groups are dropped, never shown as "0 người".
  assert.deepEqual(openAlertLines({ open_alerts_waiting: [{ product_title: 'A', waiting: 0 }, { waiting: 3 }, null] }),
    { waiting: null, unsent: null, failed: false });
});
