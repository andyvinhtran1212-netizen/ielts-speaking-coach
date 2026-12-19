// Admin "Đơn đăng ký" (/admin/enrollments, D-221 / ADMIN-ENROLLMENT-ORDERS-1).
// Pure helpers kept in .mjs so node:test verifies filter query, status/event
// labels, action gating, validation, and AAL2 step-up error copy directly.

export const ORDER_STATUS_LABELS = Object.freeze({
  awaiting_transfer: 'Chờ chuyển khoản',
  transfer_reported: 'Đã báo chuyển',
  needs_info: 'Cần bổ sung',
  confirmed: 'Đã xác nhận',
  expired: 'Hết hạn',
  cancelled: 'Đã huỷ',
});

export const ORDER_INFO_KIND_LABELS = Object.freeze({
  underpaid: 'Chuyển thiếu tiền',
  not_found: 'Chưa thấy giao dịch',
  other: 'Cần thông tin khác',
});

export const ORDER_EVENT_ACTION_LABELS = Object.freeze({
  create: 'Tạo đơn',
  report_transfer: 'Học viên báo đã chuyển',
  supplement: 'Học viên gửi bổ sung',
  request_info: 'Admin hỏi thêm',
  confirm: 'Admin xác nhận',
  cancel: 'Huỷ đơn',
  expire: 'Tự động hết hạn',
  pay_reminder: 'Nhắc hạn thanh toán',
});

export const ORDER_FILTER_TABS = Object.freeze([
  { key: 'all', label: 'Tất cả', status: null, late: false, countKey: null },
  { key: 'transfer_reported', label: 'Đã báo chuyển', status: 'transfer_reported', late: false, countKey: 'transfer_reported' },
  { key: 'late', label: 'Báo chuyển muộn', status: null, late: true, countKey: 'expired_late_reported' },
  { key: 'needs_info', label: 'Cần bổ sung', status: 'needs_info', late: false, countKey: 'needs_info' },
  { key: 'awaiting_transfer', label: 'Chờ chuyển khoản', status: 'awaiting_transfer', late: false, countKey: 'awaiting_transfer' },
  { key: 'confirmed', label: 'Đã xác nhận', status: 'confirmed', late: false, countKey: 'confirmed' },
  { key: 'expired', label: 'Hết hạn', status: 'expired', late: false, countKey: 'expired' },
  { key: 'cancelled', label: 'Đã huỷ', status: 'cancelled', late: false, countKey: 'cancelled' },
]);

export const ORDERS_PAGE_SIZE = 50;
const MAX_VND = 2_000_000_000;

export function orderStatusLabel(status) {
  return ORDER_STATUS_LABELS[status] || String(status || '—');
}

// SEPAY-UNMATCHED-ADMIN-1 (mục 319): the webhook confirms with actor 'system'
// and note "Tự xác nhận qua SePay giao dịch <id>" (phiếu VietQR/SePay 1.2).
export const SEPAY_CONFIRM_NOTE_PREFIX = 'Tự xác nhận qua SePay';

export function orderEventLabel(action, event = null) {
  if (action === 'confirm' && event?.actor_kind === 'system'
      && typeof event?.note === 'string' && event.note.startsWith(SEPAY_CONFIRM_NOTE_PREFIX)) {
    return SEPAY_CONFIRM_NOTE_PREFIX;
  }
  if (action === 'report_transfer' && event?.from_status === 'expired') {
    return 'Học viên báo chuyển sau hạn';
  }
  if (action === 'confirm' && event?.from_status === 'expired') {
    return 'Admin mở lại & xác nhận';
  }
  return ORDER_EVENT_ACTION_LABELS[action] || String(action || '—');
}

export function formatAdminVnd(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${value.toLocaleString('vi-VN')} đ`;
}

export function formatAdminDateTime(iso) {
  if (!iso) return '—';
  const date = new Date(String(iso));
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function trimOrderSearch(raw) {
  return typeof raw === 'string'
    ? raw.replace(/^[\p{White_Space}\u001C-\u001F]+|[\p{White_Space}\u001C-\u001F]+$/gu, '')
    : '';
}

export function searchExceedsMaxCodePoints(raw, maxLen = 254) {
  return Array.from(trimOrderSearch(raw)).length > maxLen;
}

export function adminOrdersQuery(filterKey, search, cursor = null, limit = ORDERS_PAGE_SIZE) {
  const tab = ORDER_FILTER_TABS.find((t) => t.key === filterKey) || ORDER_FILTER_TABS[0];
  const params = new URLSearchParams({ limit: String(limit) });
  if (tab.late) params.set('late', 'true');
  else if (tab.status) params.set('status', tab.status);
  const q = trimOrderSearch(search);
  if (q) params.set('q', q);
  if (cursor) params.set('cursor', cursor);
  return params;
}

export function canConfirmOrder(order) {
  const status = order?.status;
  return status === 'awaiting_transfer'
    || status === 'transfer_reported'
    || status === 'needs_info'
    || status === 'expired';
}

export function canRequestInfoOrder(order) {
  const status = order?.status;
  return status === 'awaiting_transfer' || status === 'transfer_reported' || status === 'needs_info';
}

export function canCancelOrder(order) {
  const status = order?.status;
  return status === 'awaiting_transfer' || status === 'transfer_reported' || status === 'needs_info';
}

export function parseOptionalVnd(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { ok: true, value: null };
  const validShape = /^\d+$/.test(trimmed)
    || /^\d{1,3}(?:\.\d{3})+$/.test(trimmed)
    || /^\d{1,3}(?:,\d{3})+$/.test(trimmed)
    || /^\d{1,3}(?: \d{3})+$/.test(trimmed);
  if (!validShape) {
    return {
      ok: false,
      error: 'Số tiền phải là số nguyên không âm (vd: 2500000 hoặc 2.500.000).',
    };
  }
  const n = Number(trimmed.replace(/[.,\s]/g, ''));
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_VND) {
    return { ok: false, error: 'Số tiền vượt quá giới hạn cho phép.' };
  }
  return { ok: true, value: n };
}

// ORDER-RECEIVED-TOTAL-LABEL-1 (D-296): `enrollment_orders` keeps ONE received_vnd
// column and the backend reads it as the TOTAL received for the order (an
// overpayment needs a note, an underpayment letter prints it), so both boxes ask
// for the total, including top-up transfers, with the same label and hint.
export const RECEIVED_TOTAL_LABEL = 'Tổng số tiền đã nhận cho đơn này';
export const RECEIVED_TOTAL_HINT = 'Cộng cả các lần chuyển bù.';

/**
 * Where a typed total stands against the order's tuition: 'empty' | 'invalid' |
 * 'below' | 'equal' | 'above' (with the parsed `value`). Drives the live warning
 * and the note requirement in the confirm box.
 */
export function receivedAgainstTuition(order, raw) {
  const parsed = parseOptionalVnd(raw);
  if (!parsed.ok) return { state: 'invalid', value: null };
  if (parsed.value === null) return { state: 'empty', value: null };
  const tuition = typeof order?.tuition_vnd === 'number' ? order.tuition_vnd : 0;
  if (parsed.value < tuition) return { state: 'below', value: parsed.value };
  if (parsed.value > tuition) return { state: 'above', value: parsed.value };
  return { state: 'equal', value: parsed.value };
}

export function belowTuitionWarning(order) {
  const tuition = typeof order?.tuition_vnd === 'number' ? order.tuition_vnd : 0;
  return `Thấp hơn học phí ${formatAdminVnd(tuition)}: dùng 'Yêu cầu bổ sung' nếu chưa đủ, hoặc ghi chú lý do (giảm giá/miễn).`;
}

export function validateConfirmDraft(order, draft) {
  // The expired-order gate comes first: it says why the box cannot be used at all.
  const allowExpired = Boolean(draft?.allowExpired);
  if (order?.status === 'expired' && !allowExpired) {
    return { ok: false, error: 'Đơn đã hết hạn: cần đánh dấu cho phép mở lại đơn hết hạn.' };
  }
  const parsed = parseOptionalVnd(draft?.receivedVndRaw);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  // Required (the backend keeps it optional, so only this box can insist): an
  // empty box left received_vnd NULL on most confirmed orders.
  if (parsed.value === null) {
    return { ok: false, error: `Nhập ${RECEIVED_TOTAL_LABEL.toLowerCase()} (cộng cả các lần chuyển bù).` };
  }
  const note = String(draft?.note ?? '').trim();
  if (note.length > 500) return { ok: false, error: 'Ghi chú tối đa 500 ký tự.' };
  const tuition = typeof order?.tuition_vnd === 'number' ? order.tuition_vnd : 0;
  if (parsed.value < tuition && !note) {
    return { ok: false, error: `${belowTuitionWarning(order)} Cần ghi chú lý do.` };
  }
  if (parsed.value > tuition && !note) {
    return { ok: false, error: 'Số tiền nhận lớn hơn học phí: cần ghi chú cách xử lý phần thừa.' };
  }
  return {
    ok: true,
    body: {
      note: note || null,
      allow_expired: allowExpired,
      received_vnd: parsed.value,
    },
  };
}

export function validateRequestInfoDraft(order, draft) {
  const infoKind = draft?.infoKind;
  if (!['underpaid', 'not_found', 'other'].includes(infoKind)) {
    return { ok: false, error: 'Chọn lý do cần bổ sung.' };
  }
  const parsed = parseOptionalVnd(draft?.receivedVndRaw);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (infoKind === 'underpaid') {
    if (parsed.value === null) {
      return { ok: false, error: 'Cần nhập số tiền đã nhận khi đánh dấu chuyển thiếu.' };
    }
    const tuition = typeof order?.tuition_vnd === 'number' ? order.tuition_vnd : 0;
    if (parsed.value >= tuition) {
      return { ok: false, error: 'Số tiền đã nhận phải nhỏ hơn học phí khi đánh dấu thiếu tiền.' };
    }
  }
  const message = String(draft?.message ?? '').trim();
  if (message.length < 3 || message.length > 1000) {
    return { ok: false, error: 'Lời nhắn gửi học viên cần từ 3 đến 1000 ký tự.' };
  }
  return {
    ok: true,
    body: {
      info_kind: infoKind,
      received_vnd: infoKind === 'underpaid' ? parsed.value : parsed.value,
      message,
      supplement_by: null,
    },
  };
}

function normalizeCodeForCompare(raw) {
  const compact = String(raw ?? '').replace(/\s+/g, '').toUpperCase();
  if (!compact) return '';
  if (compact.startsWith('AVER') && !compact.startsWith('AVER-')) {
    return `AVER-${compact.slice(4)}`;
  }
  return compact;
}

export function validateCancelDraft(order, draft) {
  const message = String(draft?.message ?? '').trim();
  if (message.length < 3 || message.length > 500) {
    return { ok: false, error: 'Lý do huỷ cần từ 3 đến 500 ký tự.' };
  }
  const typed = String(draft?.confirmOrderCode ?? '').trim();
  if (typed.length < 6 || typed.length > 20) {
    return { ok: false, error: 'Nhập lại mã đơn để xác nhận huỷ (6–20 ký tự).' };
  }
  const expected = normalizeCodeForCompare(order?.order_code);
  const actual = normalizeCodeForCompare(typed);
  if (!expected || actual !== expected) {
    return { ok: false, error: 'Mã đơn gõ lại không khớp.' };
  }
  return {
    ok: true,
    body: {
      message,
      confirm_order_code: typed,
    },
  };
}

export function adminOrderErrorText(caught, actionLabel = 'thao tác') {
  const err = /** @type {any} */ (caught) || {};
  const detail = err.detail && typeof err.detail === 'object' ? err.detail : null;
  const code = detail?.code || detail?.error_code || err.code || null;
  const reason = detail?.reason || err.reason || null;
  const serverMsg = detail?.message || (typeof err.detail === 'string' ? err.detail : null) || err.message || '';

  if ((code === 'step_up_required' && reason === 'new_factor_cooloff') || code === 'new_factor_cooloff' || reason === 'new_factor_cooloff') {
    return {
      stepUp: true,
      text: `Chưa ${actionLabel}: ${serverMsg || 'cần chờ đủ 24 giờ sau khi thêm hoặc đổi mã hai bước rồi thử lại.'}`,
    };
  }
  if (code === 'step_up_required' || code === 'mfa_required' || code === 'insufficient_aal') {
    return {
      stepUp: true,
      text: `Chưa ${actionLabel}: cần xác thực lại mã hai bước (AAL2) rồi thử lại. Nếu chưa bật bảo mật hai lớp, mở Bảo mật (/admin/mfa).`,
    };
  }
  return {
    stepUp: false,
    text: `Chưa ${actionLabel}: ${serverMsg || 'lỗi không xác định.'}`,
  };
}

export function isAmbiguousOrderError(caught) {
  const err = /** @type {any} */ (caught) || {};
  const status = typeof err.status === 'number' ? err.status : null;
  if (status === 422 || status === 400 || status === 401 || status === 403 || status === 404 || status === 409) {
    return false;
  }
  return status === null || status === 408 || status >= 500;
}

function eventFingerprint(ev) {
  if (!ev || typeof ev !== 'object') return '';
  return [
    ev.at ?? '',
    ev.action ?? '',
    ev.from_status ?? '',
    ev.to_status ?? '',
    ev.actor_kind ?? '',
    ev.actor_id ?? '',
    ev.note ?? '',
  ].join('\0');
}

function findNewOrderEvents(previousEvents, freshEvents) {
  const prev = Array.isArray(previousEvents) ? previousEvents : [];
  const next = Array.isArray(freshEvents) ? freshEvents : [];
  const remainingCounts = new Map();
  for (const ev of prev) {
    const key = eventFingerprint(ev);
    remainingCounts.set(key, (remainingCounts.get(key) || 0) + 1);
  }
  const added = [];
  for (const ev of next) {
    const key = eventFingerprint(ev);
    const left = remainingCounts.get(key) || 0;
    if (left > 0) {
      remainingCounts.set(key, left - 1);
    } else {
      added.push(ev);
    }
  }
  return added;
}

function matchesActor(ev, actorId) {
  return Boolean(ev && ev.actor_kind === 'admin' && actorId && ev.actor_id === actorId);
}

export function isOrderActionConfirmed(submission, previous, fresh) {
  if (!submission || !previous || !fresh || fresh.id !== previous.id) return false;
  const newEvents = findNewOrderEvents(previous.events, fresh.events);
  if (newEvents.length === 0) return false;
  const actorId = submission.actorId || null;

  if (submission.kind === 'confirm') {
    if (fresh.status !== 'confirmed') return false;
    if (submission.receivedVnd != null && fresh.received_vnd !== submission.receivedVnd) return false;
    const expectedNote = submission.note ?? null;
    return newEvents.some(
      (ev) =>
        ev.action === 'confirm' &&
        matchesActor(ev, actorId) &&
        (ev.to_status == null || ev.to_status === 'confirmed') &&
        (expectedNote === null ? ev.note == null || ev.note === '' : ev.note === expectedNote),
    );
  }

  if (submission.kind === 'cancel') {
    if (fresh.status !== 'cancelled' || fresh.cancel_reason !== 'admin') return false;
    if (fresh.cancel_note !== submission.message) return false;
    return newEvents.some(
      (ev) =>
        ev.action === 'cancel' &&
        matchesActor(ev, actorId) &&
        (ev.to_status == null || ev.to_status === 'cancelled') &&
        (ev.note == null || ev.note === submission.message),
    );
  }

  if (submission.kind === 'request_info') {
    if (fresh.status !== 'needs_info') return false;
    if (fresh.info_kind !== submission.infoKind) return false;
    if (fresh.admin_message !== submission.message) return false;
    if (submission.receivedVnd != null && fresh.received_vnd !== submission.receivedVnd) return false;
    return newEvents.some(
      (ev) =>
        ev.action === 'request_info' &&
        matchesActor(ev, actorId) &&
        (ev.to_status == null || ev.to_status === 'needs_info') &&
        (ev.note == null || ev.note === submission.infoKind || ev.note === submission.message),
    );
  }

  return false;
}

// SEPAY-UNMATCHED-ADMIN-1 (mục 319): "Tiền vào chưa khớp (30 ngày)".
export const BANK_OUTCOME_LABELS = Object.freeze({
  amount_mismatch: 'Số tiền khác học phí',
  no_code: 'Không thấy mã đơn',
  multi_code: 'Có nhiều mã đơn',
  order_not_waiting: 'Đơn không ở trạng thái chờ tiền',
  order_needs_info: 'Đơn đang chờ bổ sung',
  rpc_refused: 'Hệ thống từ chối xác nhận',
  account_mismatch: 'Sai tài khoản nhận',
  processing: 'Đang xử lý',
});

export const BANK_STUCK_LABEL = 'Chưa xử lý xong';

export function bankOutcomeLabel(item) {
  if (!item) return '—';
  if (item.outcome === 'processing' && item.stuck === true) return BANK_STUCK_LABEL;
  return BANK_OUTCOME_LABELS[item.outcome] || String(item.outcome || '—');
}

// An order that is now confirmed or cancelled settles the row (derived, no
// write): dimmed, sorted last, never counted.
const BANK_SETTLED_ORDER_STATUSES = new Set(['confirmed', 'cancelled']);

function bankTime(item) {
  const t = Date.parse(item.received_at || '');
  return Number.isFinite(t) ? t : 0;
}

/**
 * Rows for the block: unsettled first, newest first inside each group.
 * `settled` = the linked order is confirmed or cancelled.
 */
export function bankEventRows(items) {
  if (!Array.isArray(items)) return [];
  const rows = items
    .filter((item) => item && typeof item.id === 'string')
    .map((item) => {
      const orderId = typeof item.order_id === 'string' && item.order_id ? item.order_id : null;
      const orderStatus = orderId && typeof item.order_status === 'string' ? item.order_status : null;
      return {
        id: item.id,
        label: bankOutcomeLabel(item),
        stuck: item.outcome === 'processing' && item.stuck === true,
        amount: formatAdminVnd(item.amount_vnd),
        at: formatAdminDateTime(item.transaction_at || item.received_at),
        orderCode: typeof item.order_code === 'string' && item.order_code ? item.order_code : null,
        orderId,
        orderStatus,
        orderStatusText: orderStatus ? orderStatusLabel(orderStatus) : null,
        settled: !!orderStatus && BANK_SETTLED_ORDER_STATUSES.has(orderStatus),
        rpcError: item.outcome === 'rpc_refused' && typeof item.rpc_error === 'string' ? item.rpc_error : null,
        content: typeof item.order_code === 'string' && item.order_code && typeof item.content === 'string'
          ? item.content : null,
        time: bankTime(item),
      };
    });
  return rows
    .sort((a, b) => (Number(a.settled) - Number(b.settled)) || (b.time - a.time))
    .map(({ time: _time, ...row }) => row);
}

function bankCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Header numbers from the route, over the WHOLE 30-day window (the route
 * splits by order_id, not by outcome, and reads the window before its
 * 100-row cut): needAction = linked order not confirmed/cancelled yet;
 * noOrder = no order_id at all. Null when the payload is malformed, so the
 * caller shows an error rather than a wrong 0.
 */
export function bankSummary(payload) {
  const counts = payload && typeof payload === 'object' ? payload.counts : null;
  const needAction = bankCount(counts?.need_action);
  const noOrder = bankCount(counts?.no_order);
  const total = bankCount(payload?.total);
  const shown = Array.isArray(payload?.items) ? payload.items.length : null;
  if (needAction === null || noOrder === null || total === null || shown === null
      || typeof payload.truncated !== 'boolean' || typeof payload.scan_complete !== 'boolean') {
    return null;
  }
  return { needAction, noOrder, total, shown, truncated: payload.truncated, complete: payload.scan_complete };
}

/** One line under the header when the list does not hold every row, else null. */
export function bankSummaryNote(summary) {
  if (!summary) return null;
  if (!summary.complete) {
    return `Có hơn ${summary.total.toLocaleString('vi-VN')} dòng trong 30 ngày: số đếm chỉ tính ${summary.total.toLocaleString('vi-VN')} dòng mới nhất.`;
  }
  if (summary.truncated) {
    return `Đang hiện ${summary.shown}/${summary.total.toLocaleString('vi-VN')} dòng, dòng cần xử lý và không có đơn xếp trước. Số đếm tính trên cả 30 ngày.`;
  }
  return null;
}

/**
 * What the block does with a failed read: 503 `bank_log_unavailable` (the log
 * table is not on this environment yet) hides the block; anything else shows
 * the block's own error with "Thử lại". Never an empty list.
 */
export function bankReadFailure(caught) {
  const err = /** @type {any} */ (caught) || {};
  const detail = err.detail && typeof err.detail === 'object' ? err.detail : null;
  const code = detail?.error_code || detail?.code || err.error_code || null;
  return err.status === 503 && code === 'bank_log_unavailable' ? 'hidden' : 'error';
}

// OPEN-ALERT-WAITING-COUNT-1 (D-332): one status line from the /counts
// "Báo cho tôi khi mở" groups. A failed count never shows as 0; a missing
// table (null lists, no failure flag) or nobody waiting shows nothing.
function alertGroups(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((g) => g && typeof g.product_title === 'string' && Number.isInteger(g.waiting) && g.waiting > 0);
}

// Unsent groups count mail not yet handed to the mail provider: not queued yet,
// queued but pending in the outbox, or failed/skipped. Queued is not sent.
function unsentGroups(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((g) => g && typeof g.product_title === 'string' && Number.isInteger(g.unsent) && g.unsent > 0);
}

function unsentDetail(g) {
  const parts = [
    Number.isInteger(g.not_queued) && g.not_queued > 0 ? `${g.not_queued} chưa xếp hàng` : null,
    Number.isInteger(g.pending) && g.pending > 0 ? `${g.pending} chờ gửi` : null,
    Number.isInteger(g.failed) && g.failed > 0 ? `${g.failed} lỗi` : null,
  ].filter(Boolean);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

export function openAlertLines(counts) {
  if (counts?.open_alerts_lookup_failed === true) return { waiting: null, unsent: null, failed: true };
  const waiting = alertGroups(counts?.open_alerts_waiting);
  const unsent = unsentGroups(counts?.open_alerts_unsent_after_open);
  return {
    waiting: waiting.length
      ? `Đang chờ mở: ${waiting.map((g) => `${g.product_title} · ${g.waiting} người`).join(' · ')}`
      : null,
    unsent: unsent.length
      ? unsent.map((g) => `⚠ ${g.product_title} đã mở, chưa gửi thư: ${g.unsent}${unsentDetail(g)}`).join(' · ')
      : null,
    failed: false,
  };
}
