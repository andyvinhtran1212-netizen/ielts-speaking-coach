import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ORDER_FILTER_TABS,
  RECEIVED_TOTAL_HINT,
  RECEIVED_TOTAL_LABEL,
  adminOrderErrorText,
  adminOrderSweepAlerts,
  adminOrdersQuery,
  belowTuitionWarning,
  buildConfirmedOrdersCsv,
  buildOrderConfigStrips,
  buildRefundCheckView,
  buildSevenDayCardView,
  canCancelOrder,
  canConfirmOrder,
  canRequestInfoOrder,
  currentVietnamDateIso,
  formatAdminVnd,
  formatTodayReconcileSummary,
  formatVietnamDateTime,
  isAmbiguousOrderError,
  isOrderActionConfirmed,
  isValidIsoDate,
  normalizeOrderConfigStatus,
  openAlertLines,
  orderEmailErrorReasonLabel,
  orderEmailStatusView,
  orderEmailTemplateLabel,
  orderEventLabel,
  orderStatusLabel,
  parseOptionalVnd,
  receivedAgainstTuition,
  sanitizeCsvTextCell,
  searchExceedsMaxCodePoints,
  trimOrderSearch,
  validateCancelDraft,
  validateConfirmDraft,
  validateConfirmedDateRange,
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

test('ORDER-EMAILS-VISIBLE-1: Vietnamese email labels, skipped reason split, and sweep/stuck alerts', () => {
  assert.equal(orderEmailTemplateLabel('order_created'), 'Xác nhận đặt đơn');
  assert.equal(orderEmailTemplateLabel('order_pay_reminder'), 'Nhắc chuyển khoản');
  assert.equal(orderEmailTemplateLabel('order_needs_info'), 'Cần bổ sung');
  assert.equal(orderEmailTemplateLabel('order_confirmed'), 'Đã xác nhận');
  assert.equal(orderEmailTemplateLabel('unknown_template'), 'Thư đơn đăng ký');

  assert.deepEqual(orderEmailStatusView({ status: 'sent', last_error_code: null }), {
    label: 'Đã gửi',
    tone: 'ok',
  });
  assert.deepEqual(orderEmailStatusView({ status: 'pending', last_error_code: null }), {
    label: 'Đang chờ',
    tone: 'neutral',
  });
  assert.deepEqual(orderEmailStatusView({ status: 'failed', last_error_code: 'attempts_exhausted' }), {
    label: 'Lỗi',
    tone: 'danger',
  });
  assert.deepEqual(orderEmailStatusView({ status: 'skipped', last_error_code: 'no_longer_applies' }), {
    label: 'Không cần gửi (đơn đã xử lý)',
    tone: 'neutral',
  });
  assert.deepEqual(orderEmailStatusView({ status: 'skipped', last_error_code: 'sender_unconfigured' }), {
    label: 'Bỏ qua: chưa gửi được (chưa cấu hình địa chỉ gửi)',
    tone: 'warning',
  });
  assert.deepEqual(orderEmailStatusView({ status: 'skipped', last_error_code: 'other' }), {
    label: 'Bỏ qua: chưa gửi được (lỗi cấu hình hoặc dịch vụ gửi)',
    tone: 'warning',
  });
  assert.equal(orderEmailErrorReasonLabel('no_recipient'), 'thiếu email người nhận');

  assert.deepEqual(adminOrderSweepAlerts({ orders_overdue: 0, emails_stuck: 0 }), []);
  const both = adminOrderSweepAlerts({ orders_overdue: 4, emails_stuck: 2 });
  assert.deepEqual(
    both.map((a) => a.text),
    [
      'Lịch quét đơn có thể đang dừng: 4 đơn quá hạn chưa huỷ · 2 thư đơn chưa gửi',
      '2 thư đơn chưa tới học viên',
    ],
  );
  for (const a of both) {
    assert.doesNotMatch(a.text, /LEARNER_EMAIL|RESEND|enrollment_sweep|orders_overdue|emails_stuck/i);
  }

  const failedLookups = adminOrderSweepAlerts({
    orders_overdue: null,
    orders_overdue_lookup_failed: true,
    emails_stuck: null,
    emails_stuck_lookup_failed: true,
  });
  assert.equal(failedLookups.length, 2);
  for (const a of failedLookups) {
    assert.match(a.text, /⚠/);
    assert.doesNotMatch(a.text, /\b0\b/);
  }
});

test('ORDER-DAILY-RECONCILE-1: VN day helpers, date-range query, today summary, and formula-safe CSV', () => {
  // 17:30 UTC is 00:30 next day in Asia/Ho_Chi_Minh (+07:00).
  assert.equal(currentVietnamDateIso(new Date('2026-12-18T17:30:00Z')), '2026-12-19');
  assert.equal(formatVietnamDateTime('2026-12-15T04:05:09Z'), '15/12/2026 11:05:09');
  assert.equal(isValidIsoDate('2026-12-18'), true);
  assert.equal(isValidIsoDate('2026-02-30'), false);

  assert.equal(validateConfirmedDateRange('2026-12-20', '2026-12-18').ok, false);
  assert.equal(validateConfirmedDateRange('2026-01-01', '2026-05-01').ok, false);
  assert.deepEqual(validateConfirmedDateRange('2026-12-18', '2026-12-18'), {
    ok: true,
    from: '2026-12-18',
    to: '2026-12-18',
  });

  const dateQuery = adminOrdersQuery('late', 'minh@example.com', 'cur-9', 100, {
    from: '2026-12-18',
    to: '2026-12-18',
  });
  assert.equal(dateQuery.get('confirmed_from'), '2026-12-18');
  assert.equal(dateQuery.get('confirmed_to'), '2026-12-18');
  assert.equal(dateQuery.get('late'), null);
  assert.equal(dateQuery.get('status'), null);
  assert.equal(dateQuery.get('q'), 'minh@example.com');
  assert.equal(dateQuery.get('cursor'), 'cur-9');

  const readyToday = formatTodayReconcileSummary({
    today: {
      confirmed: 3,
      tuition_vnd_sum: 7500000,
      received_vnd_sum: 5000000,
      received_missing: 1,
      open: 4,
    },
    today_lookup_failed: false,
  });
  assert.equal(readyToday?.kind, 'ready');
  assert.match(readyToday?.confirmedLine ?? '', /3 đơn đã xác nhận/);
  assert.match(readyToday?.confirmedLine ?? '', /\(1 đơn chưa ghi số tiền nhận\)/);
  assert.match(readyToday?.confirmedLine ?? '', /chưa trừ hoàn tiền/);
  assert.equal(readyToday?.openLine, '4 đơn đang chờ');

  const failedToday = formatTodayReconcileSummary({ today: null, today_lookup_failed: true });
  assert.equal(failedToday?.kind, 'error');
  assert.doesNotMatch(failedToday?.text ?? '', /\b0\b/);

  assert.equal(sanitizeCsvTextCell('=1+1'), "'=1+1");
  assert.equal(sanitizeCsvTextCell('+8490123'), "'+8490123");
  assert.equal(sanitizeCsvTextCell('-cmd'), "'-cmd");
  assert.equal(sanitizeCsvTextCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(sanitizeCsvTextCell('=A1, "x"'), `"'=A1, ""x"""`);

  const csv = buildConfirmedOrdersCsv([
    {
      id: '2',
      order_code: 'AVER-LATE22',
      status: 'confirmed',
      product: { slug: 's', title: '+Khoá nâng cao, B2', short_title: null },
      tuition_vnd: 3200000,
      received_vnd: null,
      confirmed_at: '2026-12-18T09:00:00Z',
      entitlement_revoked_at: '2026-12-20T03:00:00Z',
      entitlement_revoke_reason: '=Hoàn 3.200.000 đ, "đơn AVER-LATE22"',
      learner_note: 'secret-learner-note',
      user: { id: 'u2', email: 'pii2@example.com', display_name: 'Nguyễn Văn B' },
    },
    {
      id: '1',
      order_code: '=AVER-EARLY1',
      status: 'confirmed',
      product: { slug: 'w', title: '@Writing 6.5', short_title: null },
      tuition_vnd: 2500000,
      received_vnd: 2500000,
      confirmed_at: '2026-12-18T02:30:00Z',
      entitlement_revoked_at: null,
      entitlement_revoke_reason: null,
      learner_note: 'other-note',
      user: { id: 'u1', email: 'pii1@example.com', display_name: 'Trần Thị A' },
    },
  ]);

  assert.equal(csv.startsWith('\uFEFF'), true);
  assert.equal(csv.includes('pii1@example.com'), false);
  assert.equal(csv.includes('pii2@example.com'), false);
  assert.equal(csv.includes('Trần Thị A'), false);
  assert.equal(csv.includes('Nguyễn Văn B'), false);
  assert.equal(csv.includes('secret-learner-note'), false);

  const lines = csv.slice(1).trim().split('\r\n');
  assert.equal(lines.length, 3);
  assert.equal(
    lines[0],
    'Mã đơn,Khoá,Học phí (VND - chưa trừ hoàn tiền),Đã nhận (VND - chưa trừ hoàn tiền),Giờ xác nhận (VN),Trạng thái,Ngày thu hồi quyền,Lý do thu hồi',
  );
  const cols = lines[0].split(',');
  assert.doesNotMatch(cols[6], /hoàn tiền/i);
  assert.doesNotMatch(cols[7], /hoàn tiền/i);
  // Sorted ascending by confirmed_at (02:30Z -> 09:30 VN first, then 09:00Z -> 16:00 VN):
  assert.equal(lines[1], "'=AVER-EARLY1,'@Writing 6.5,2500000,2500000,18/12/2026 09:30:00,Đã xác nhận,,");
  assert.equal(
    lines[2],
    'AVER-LATE22,"\'+Khoá nâng cao, B2",3200000,,18/12/2026 16:00:00,Đã xác nhận,20/12/2026 10:00:00,"\'=Hoàn 3.200.000 đ, ""đơn AVER-LATE22"""',
  );
});

test('normalizeOrderConfigStatus whitelists names and codes; buildOrderConfigStrips covers every state', () => {
  assert.equal(normalizeOrderConfigStatus(null), null);
  assert.equal(normalizeOrderConfigStatus(undefined), null);
  assert.equal(normalizeOrderConfigStatus('x'), null);
  assert.equal(normalizeOrderConfigStatus([]), null);

  const cleaned = normalizeOrderConfigStatus({
    orders_enabled: 'yes',
    orders_missing: ['ENROLL_BANK_NAME', 'SECRET_VALUE_123', 42],
    email_missing: ['RESEND_API_KEY', 're_live_key', 'ENROLL_BANK_BIN'],
    site_url_problem: 'http://leak.example',
  });
  assert.deepEqual(cleaned, {
    ordersEnabled: null,
    ordersMissing: ['ENROLL_BANK_NAME'],
    emailMissing: ['RESEND_API_KEY'],
    siteUrlProblem: null,
  });
  assert.equal(normalizeOrderConfigStatus({ site_url_problem: 'invalid' }).siteUrlProblem, 'invalid');

  const status = (raw) =>
    normalizeOrderConfigStatus({
      orders_enabled: true,
      orders_missing: [],
      email_missing: [],
      site_url_problem: null,
      ...raw,
    });

  assert.deepEqual(buildOrderConfigStrips(null), []);
  assert.deepEqual(buildOrderConfigStrips(status({})), []);

  const paused = buildOrderConfigStrips(status({ orders_enabled: false }));
  assert.equal(paused.length, 1);
  assert.equal(paused[0].id, 'orders');
  assert.equal(paused[0].title, 'Nhận đơn đang tắt');
  assert.match(paused[0].detail, /cờ enrollment_orders tắt/);

  const pausedMissing = buildOrderConfigStrips(status({ orders_enabled: false, orders_missing: ['ENROLL_BANK_NAME'] }));
  assert.match(pausedMissing[0].detail, /thiếu cấu hình: ENROLL_BANK_NAME/);

  const missing = buildOrderConfigStrips(status({ orders_missing: ['ENROLL_BANK_ACCOUNT_NO', 'ENROLL_BANK_NAME'] }));
  assert.equal(missing[0].title, 'Đơn đăng ký đang tạm dừng');
  assert.match(missing[0].detail, /ENROLL_BANK_ACCOUNT_NO, ENROLL_BANK_NAME/);

  const outage = buildOrderConfigStrips(status({ orders_enabled: null }));
  assert.equal(outage[0].title, 'Chưa đọc được cờ nhận đơn');

  const mail = buildOrderConfigStrips(status({ email_missing: ['RESEND_API_KEY', 'LEARNER_EMAIL_FROM'] }));
  assert.equal(mail.length, 1);
  assert.equal(mail[0].id, 'email');
  assert.equal(mail[0].title, 'Email học viên chưa gửi được');
  assert.match(mail[0].detail, /RESEND_API_KEY, LEARNER_EMAIL_FROM/);

  const urlMissing = buildOrderConfigStrips(status({ site_url_problem: 'missing' }));
  assert.equal(urlMissing[0].title, 'Cấu hình email học viên');
  assert.match(urlMissing[0].detail, /bị bỏ link/);

  const urlInvalid = buildOrderConfigStrips(status({ site_url_problem: 'invalid' }));
  assert.match(urlInvalid[0].detail, /không phải https/);

  const both = buildOrderConfigStrips(
    status({ orders_enabled: false, email_missing: ['RESEND_API_KEY'], site_url_problem: 'missing' }),
  );
  assert.deepEqual(both.map((s) => s.id), ['orders', 'email']);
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

test('ADMIN-ORDERS-7DAY-CARD-1: buildSevenDayCardView formats 4 blocks and isolates per-block errors', () => {
  assert.equal(buildSevenDayCardView({}), null);
  assert.equal(buildSevenDayCardView({ window_summary: null }), null);

  const view = buildSevenDayCardView({
    window_summary: {
      days: 7,
      start_day: '2026-12-15',
      end_day: '2026-12-21',
      by_course: [{ product_title: 'Course A', count: 2 }],
      by_course_error: false,
      funnel: {
        created: 5,
        reported: 3,
        late_reported: 1,
        confirmed: 2,
        confirmed_after_expire: 1,
        expired: 1,
        cancelled: 1,
        tuition_vnd_sum: 5000000,
        received_vnd_sum: 2000000,
        received_missing: 1,
        confirmed_from_prior: 2,
        confirmed_from_prior_error: false,
      },
      funnel_error: false,
      wait_time: {
        count: 3,
        open_count: 1,
        median_hours: 20,
        max_hours: 26,
        over_12h: 2,
      },
      wait_time_error: false,
      learning_start: null,
      learning_start_error: true,
      channels: null,
      channels_note: 'thẻ này chưa tính nguồn khách.',
    },
  });
  assert.equal(view.title, '7 ngày qua');
  assert.equal(view.windowLabel, '15/12–21/12 (giờ VN, 7 ngày)');
  assert.deepEqual(view.byCourse, { kind: 'ready', rows: [{ product_title: 'Course A', count: 2 }] });
  assert.equal(view.funnel.kind, 'ready');
  assert.match(view.funnel.primaryLine, /5 tạo → 3 đã báo chuyển \(gồm 1 báo muộn\) → 2 đã xác nhận \(gồm 1 xác nhận đơn hết hạn\)/);
  assert.equal(view.funnel.priorLine, 'Xác nhận trong 7 ngày (đơn tạo trước): 2');
  assert.equal(view.waitTime.kind, 'ready');
  assert.match(view.waitTime.statsLine, /Trung vị: 20 giờ/);
  assert.equal(
    view.waitTime.definition,
    'Tính theo giờ lịch, từ lần đầu học viên báo đã chuyển khoản trong cửa sổ đến lúc xác nhận, hoặc đến hiện tại nếu đơn còn mở.',
  );
  assert.doesNotMatch(view.waitTime.definition, /report_transfer|event/);
  assert.equal(view.learningStart.kind, 'error');
  assert.equal(view.channelsNote, 'Kênh: thẻ này chưa tính nguồn khách.');
  assert.doesNotMatch(view.channelsNote, /H10|mục 280|chưa có dữ liệu|Kênh: Kênh/);
});

test('ADMIN-ORDERS-7DAY-COPY-1: channel note fallback is plain and never doubles the prefix', () => {
  const base = { days: 7, start_day: '2026-12-15', end_day: '2026-12-21', channels: null };
  for (const channels_note of [undefined, null, '', '   ']) {
    const view = buildSevenDayCardView({ window_summary: { ...base, channels_note } });
    assert.equal(view.channelsNote, 'Kênh: thẻ này chưa tính nguồn khách.');
  }
  const fromBackend = buildSevenDayCardView({ window_summary: { ...base, channels_note: 'thẻ này chưa tính nguồn khách.' } });
  assert.equal(fromBackend.channelsNote, 'Kênh: thẻ này chưa tính nguồn khách.');
});

test('1266: buildRefundCheckView formats every Điều 4.1 state without concluding eligibility', () => {
  assert.equal(buildRefundCheckView({ status: 'transfer_reported' }), null);

  const errView = buildRefundCheckView({ status: 'confirmed', refund_check_lookup_failed: true });
  assert.equal(errView?.kind, 'error');
  assert.match(errView?.errorLine ?? '', /Chưa đọc được dữ liệu điều kiện hoàn tiền/);

  const baseRc = {
    anchor_at: '2026-01-10T03:00:00Z',
    anchor_source: 'confirmed_at',
    anchor_vn_date: '2026-01-10',
    renewal_starts_later: false,
    deadline_at: '2026-01-17T16:59:59.999999Z',
    deadline_vn_date: '2026-01-17',
    past_deadline: false,
    received_vnd: 1500000,
    received_vnd_missing: false,
    entitlement: null,
    entitlement_lookup_failed: false,
    first_submission_status: 'none',
    first_submission_at: null,
    first_submission_source: null,
    writing: { status: 'ok', count: 0, first_at: null, error: null },
    speaking: { status: 'ok', count: 0, first_at: null, error: null },
    ai_usage_logs: { status: 'ok', count: 0, first_at: null, error: null },
    course_writing: { status: 'ok', count: 2, first_at: '2026-01-11T02:00:00Z', error: null },
    course_pronunciation: { status: 'ok', count: 3, first_at: '2026-01-11T03:00:00Z', error: null },
    course_activity_note: 'người bán tự quyết',
  };

  const now = new Date('2026-01-19T02:00:00Z');
  const pastView = buildRefundCheckView(
    {
      status: 'confirmed',
      order_code: 'AVER-7K2QXM',
      refund_check: {
        ...baseRc,
        past_deadline: true,
        renewal_starts_later: true,
        anchor_vn_date: '2026-01-20',
        deadline_vn_date: '2026-01-27',
        received_vnd: null,
        received_vnd_missing: true,
        entitlement: {
          id: 'e1',
          revoked_at: '2026-01-14T09:30:00Z',
          revoke_reason: 'Hoàn theo yêu cầu ngày 14/01',
        },
      },
    },
    now,
  );
  assert.equal(pastView?.kind, 'ready');
  assert.equal(pastView?.deadlineLine, 'Yêu cầu gửi trước hết ngày 27/01/2026 thì còn trong hạn');
  assert.equal(
    pastView?.pastDeadlineLine,
    'Đã qua hạn xin hoàn ngày 27/01/2026. Nếu học viên gửi yêu cầu trước đó thì vẫn tính.',
  );
  assert.equal(
    pastView?.renewalNoteLine,
    'Kỳ mới bắt đầu ngày 20/01/2026, 7 ngày tính từ ngày đó. Bài nộp trước ngày này không tính.',
  );
  assert.equal(pastView?.firstSubmissionLine, 'Bài đầu tiên nộp để chấm: chưa có');
  assert.equal(pastView?.receivedLine, 'Số tiền đã nhận: chưa có số');
  assert.equal(pastView?.courseWritingLine, 'Bài viết trong khoá: 2 (người bán tự quyết)');
  assert.equal(pastView?.coursePronLine, 'Lượt phát âm trong khoá: 3 (người bán tự quyết)');
  assert.match(pastView?.revokedLine ?? '', /14\/01\/2026 16:30:00/);
  assert.equal(pastView?.revokeReasonLine, 'Lý do thu hồi: Hoàn theo yêu cầu ngày 14/01');
  assert.equal(pastView?.revokeReasonTemplate, 'Hoàn {số} đ ngày 19/01/2026, đơn AVER-7K2QXM');

  const manualView = buildRefundCheckView(
    {
      status: 'confirmed',
      order_code: 'AVER-7K2QXM',
      refund_check: {
        ...baseRc,
        first_submission_status: 'needs_manual_review',
        ai_usage_logs: { status: 'ok', count: 1, first_at: '2026-01-12T08:00:00Z', error: null },
      },
    },
    now,
  );
  assert.equal(manualView?.firstSubmissionLine, 'Bài đầu tiên nộp để chấm: cần xem tay');
  assert.match(manualView?.manualReviewDetail ?? '', /12\/01\/2026 15:00:00/);
  assert.equal(manualView?.revokeReasonTemplate, 'Hoàn 1.500.000 đ ngày 19/01/2026, đơn AVER-7K2QXM');

  const brokenView = buildRefundCheckView(
    {
      status: 'confirmed',
      order_code: 'AVER-7K2QXM',
      refund_check: {
        ...baseRc,
        first_submission_status: 'unavailable',
        speaking: { status: 'error', count: null, first_at: null, error: 'chưa đọc được' },
        course_writing: { status: 'error', count: null, first_at: null, error: 'chưa đọc được' },
      },
    },
    now,
  );
  assert.equal(brokenView?.firstSubmissionLine, 'Bài đầu tiên nộp để chấm: chưa đọc được');
  assert.deepEqual(brokenView?.sourceWarnings, ['Speaking: chưa đọc được']);
  assert.equal(brokenView?.courseWritingLine, 'Bài viết trong khoá: chưa đọc được');
});

test('1266: a submission date is not called the first one while an earlier one may exist', () => {
  const ok = (first_at = null) => ({ status: 'ok', count: first_at ? 1 : 0, first_at, error: null });
  const error = { status: 'error', count: null, first_at: null, error: 'chưa đọc được' };
  const view = (sources) => buildRefundCheckView({
    status: 'confirmed',
    order_code: 'AVER-7K2QXM',
    refund_check: {
      first_submission_status: 'found',
      first_submission_at: '2026-01-14T08:00:00Z',
      first_submission_source: 'writing',
      writing: ok('2026-01-14T08:00:00Z'), speaking: ok(), ai_usage_logs: ok(),
      ...sources,
    },
  });
  const first = 'Bài đầu tiên nộp để chấm: 14/01/2026 15:00:00 (Writing)';
  const unsure = 'Bài sớm nhất đọc được: 14/01/2026 15:00:00 (Writing). Có thể có bài sớm hơn, cần xem tay.';

  assert.equal(view({}).firstSubmissionLine, first);
  assert.equal(view({ ai_usage_logs: ok('2026-01-14T07:58:00Z') }).firstSubmissionLine, first);
  assert.equal(view({ speaking: error }).firstSubmissionLine, unsure);
  assert.equal(view({ ai_usage_logs: error }).firstSubmissionLine, unsure);
  const older = view({ ai_usage_logs: ok('2026-01-12T08:00:00Z') });
  assert.equal(older.firstSubmissionLine, unsure);
  assert.match(older.manualReviewDetail ?? '', /12\/01\/2026 15:00:00/);
});
