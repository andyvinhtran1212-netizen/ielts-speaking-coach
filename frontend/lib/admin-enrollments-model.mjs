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

export const ORDER_EMAIL_TEMPLATE_LABELS = Object.freeze({
  order_created: 'Xác nhận đặt đơn',
  order_pay_reminder: 'Nhắc chuyển khoản',
  order_needs_info: 'Cần bổ sung',
  order_confirmed: 'Đã xác nhận',
});

const ORDER_EMAIL_ERROR_REASON_LABELS = Object.freeze({
  sender_unconfigured: 'chưa cấu hình địa chỉ gửi',
  no_recipient: 'thiếu email người nhận',
  send_check_missing: 'thiếu kiểm tra gửi',
  attempts_exhausted: 'quá số lần thử',
  template_missing: 'lỗi mẫu thư',
  template_broken: 'lỗi mẫu thư',
  payload_invalid: 'thiếu dữ liệu thư',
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

export function orderEventLabel(action, event = null) {
  if (action === 'report_transfer' && event?.from_status === 'expired') {
    return 'Học viên báo chuyển sau hạn';
  }
  if (action === 'confirm' && event?.from_status === 'expired') {
    return 'Admin mở lại & xác nhận';
  }
  return ORDER_EVENT_ACTION_LABELS[action] || String(action || '—');
}

export function orderEmailTemplateLabel(template) {
  if (typeof template === 'string' && Object.prototype.hasOwnProperty.call(ORDER_EMAIL_TEMPLATE_LABELS, template)) {
    return ORDER_EMAIL_TEMPLATE_LABELS[template];
  }
  return 'Thư đơn đăng ký';
}

export function orderEmailErrorReasonLabel(code) {
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(ORDER_EMAIL_ERROR_REASON_LABELS, code)) {
    return ORDER_EMAIL_ERROR_REASON_LABELS[code];
  }
  return 'lỗi cấu hình hoặc dịch vụ gửi';
}

export function orderEmailStatusView(email) {
  const status = email?.status;
  if (status === 'sent') return { label: 'Đã gửi', tone: 'ok' };
  if (status === 'pending') return { label: 'Đang chờ', tone: 'neutral' };
  if (status === 'failed') return { label: 'Lỗi', tone: 'danger' };
  if (status === 'skipped') {
    if (email?.last_error_code === 'no_longer_applies') {
      return { label: 'Không cần gửi (đơn đã xử lý)', tone: 'neutral' };
    }
    return {
      label: `Bỏ qua: chưa gửi được (${orderEmailErrorReasonLabel(email?.last_error_code)})`,
      tone: 'warning',
    };
  }
  return { label: 'Không rõ trạng thái', tone: 'neutral' };
}

export function adminOrderSweepAlerts(counts) {
  if (!counts || typeof counts !== 'object') return [];
  const alerts = [];
  const overdue = counts.orders_overdue;
  const stuck = counts.emails_stuck;
  if (typeof overdue === 'number' && overdue > 0) {
    const stuckPart = typeof stuck === 'number' ? ` · ${stuck} thư đơn chưa gửi` : '';
    alerts.push({
      key: 'sweep-overdue',
      text: `Lịch quét đơn có thể đang dừng: ${overdue} đơn quá hạn chưa huỷ${stuckPart}`,
    });
  }
  if (typeof stuck === 'number' && stuck > 0) {
    alerts.push({
      key: 'emails-stuck',
      text: `${stuck} thư đơn chưa tới học viên`,
    });
  }
  if (counts.orders_overdue_lookup_failed === true) {
    alerts.push({
      key: 'overdue-lookup-failed',
      text: '⚠ Không kiểm tra được số đơn quá hạn chưa huỷ.',
    });
  }
  if (counts.emails_stuck_lookup_failed === true) {
    alerts.push({
      key: 'stuck-lookup-failed',
      text: '⚠ Không kiểm tra được số thư đơn đang kẹt.',
    });
  }
  return alerts;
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

export function adminOrdersQuery(
  filterKey,
  search,
  cursor = null,
  limit = ORDERS_PAGE_SIZE,
  confirmedRange = null,
) {
  const tab = ORDER_FILTER_TABS.find((t) => t.key === filterKey) || ORDER_FILTER_TABS[0];
  const params = new URLSearchParams({ limit: String(limit) });
  if (confirmedRange && confirmedRange.from && confirmedRange.to) {
    params.set('confirmed_from', String(confirmedRange.from));
    params.set('confirmed_to', String(confirmedRange.to));
  } else if (tab.late) {
    params.set('late', 'true');
  } else if (tab.status) {
    params.set('status', tab.status);
  }
  const q = trimOrderSearch(search);
  if (q) params.set('q', q);
  if (cursor) params.set('cursor', cursor);
  return params;
}

const VN_DATE_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const VN_DATE_TIME_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function currentVietnamDateIso(now = new Date()) {
  const date = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const map = {};
  for (const part of VN_DATE_PARTS.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  return `${map.year}-${map.month}-${map.day}`;
}

export function formatVietnamDateTime(iso) {
  if (!iso) return '';
  const date = new Date(String(iso));
  if (Number.isNaN(date.getTime())) return '';
  const map = {};
  for (const part of VN_DATE_TIME_PARTS.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.day}/${map.month}/${map.year} ${hour}:${map.minute}:${map.second}`;
}

export function isValidIsoDate(raw) {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y
    && dt.getUTCMonth() === m - 1
    && dt.getUTCDate() === d
  );
}

export function validateConfirmedDateRange(fromIso, toIso, maxDays = 92) {
  const from = typeof fromIso === 'string' ? fromIso.trim() : '';
  const to = typeof toIso === 'string' ? toIso.trim() : '';
  if (!isValidIsoDate(from) || !isValidIsoDate(to)) {
    return { ok: false, error: 'Cần chọn ngày đối soát hợp lệ (YYYY-MM-DD).' };
  }
  if (from > to) {
    return { ok: false, error: 'Ngày bắt đầu không được sau ngày kết thúc.' };
  }
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const diffDays = Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
  if (diffDays > maxDays) {
    return { ok: false, error: `Khoảng ngày đối soát tối đa ${maxDays} ngày.` };
  }
  return { ok: true, from, to };
}

export function formatTodayReconcileSummary(counts) {
  if (!counts || typeof counts !== 'object') return null;
  if (counts.today_lookup_failed === true) {
    return { kind: 'error', text: '⚠ Không tải được số đối soát hôm nay.' };
  }
  const today = counts.today;
  if (!today || typeof today !== 'object' || Array.isArray(today)) return null;
  const confirmed = typeof today.confirmed === 'number' && Number.isFinite(today.confirmed) ? today.confirmed : 0;
  const tuition = formatAdminVnd(typeof today.tuition_vnd_sum === 'number' ? today.tuition_vnd_sum : 0);
  const received = formatAdminVnd(typeof today.received_vnd_sum === 'number' ? today.received_vnd_sum : 0);
  const missing = typeof today.received_missing === 'number' && today.received_missing > 0 ? today.received_missing : 0;
  const open = typeof today.open === 'number' && Number.isFinite(today.open) ? today.open : 0;
  const missingPart = missing > 0 ? ` (${missing} đơn chưa ghi số tiền nhận)` : '';
  return {
    kind: 'ready',
    confirmedLine: `${confirmed} đơn đã xác nhận · học phí ${tuition} · đã ghi nhận ${received}${missingPart} · chưa trừ hoàn tiền`,
    openLine: `${open} đơn đang chờ`,
  };
}

export function sanitizeCsvTextCell(raw) {
  if (raw === null || raw === undefined) return '';
  let text = String(raw);
  if (/^[=+\-@\t\r]/.test(text) || /^\s+[=+\-@]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function buildConfirmedOrdersCsv(orders) {
  const header =
    'Mã đơn,Khoá,Học phí (VND - chưa trừ hoàn tiền),Đã nhận (VND - chưa trừ hoàn tiền),Giờ xác nhận (VN),Trạng thái,Ngày thu hồi quyền,Lý do thu hồi';
  const list = Array.isArray(orders) ? [...orders] : [];
  list.sort((a, b) => {
    const ta = a?.confirmed_at ? Date.parse(String(a.confirmed_at)) : Number.POSITIVE_INFINITY;
    const tb = b?.confirmed_at ? Date.parse(String(b.confirmed_at)) : Number.POSITIVE_INFINITY;
    const na = Number.isNaN(ta) ? Number.POSITIVE_INFINITY : ta;
    const nb = Number.isNaN(tb) ? Number.POSITIVE_INFINITY : tb;
    if (na !== nb) return na - nb;
    return String(a?.order_code ?? '').localeCompare(String(b?.order_code ?? ''));
  });
  const lines = [header];
  for (const order of list) {
    const code = sanitizeCsvTextCell(order?.order_code ?? '');
    const course = sanitizeCsvTextCell(
      order?.product?.title || order?.product?.short_title || order?.product?.slug || '',
    );
    const tuition =
      typeof order?.tuition_vnd === 'number' && Number.isFinite(order.tuition_vnd)
        ? String(Math.trunc(order.tuition_vnd))
        : '';
    const received =
      typeof order?.received_vnd === 'number' && Number.isFinite(order.received_vnd)
        ? String(Math.trunc(order.received_vnd))
        : '';
    const confirmedVn = sanitizeCsvTextCell(formatVietnamDateTime(order?.confirmed_at));
    const status = sanitizeCsvTextCell(orderStatusLabel(order?.status));
    const revokedVn = sanitizeCsvTextCell(formatVietnamDateTime(order?.entitlement_revoked_at));
    const revokeReason = sanitizeCsvTextCell(order?.entitlement_revoke_reason ?? '');
    lines.push(`${code},${course},${tuition},${received},${confirmedVn},${status},${revokedVn},${revokeReason}`);
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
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

/**
 * ORDER-UNDERPAID-NO-ACCOUNT-1 (item 1041): the learner is told to send tuition
 * minus this total, so typing only the newest transfer asks for too much. A
 * warning, not a block: the admin may be correcting a number typed wrong.
 */
export const BELOW_RECORDED_WARNING =
  'Số này nhỏ hơn số đã ghi. Nhập tổng đã nhận, không nhập riêng lần chuyển mới.';
export function recordedTotal(order) {
  return typeof order?.received_vnd === 'number' && Number.isFinite(order.received_vnd) ? order.received_vnd : null;
}
export function isBelowRecordedTotal(order, raw) {
  const recorded = recordedTotal(order);
  const parsed = parseOptionalVnd(raw);
  return recorded !== null && parsed.ok && parsed.value !== null && parsed.value < recorded;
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

const ALLOWED_ORDER_CONFIG_NAMES = new Set([
  'ENROLLMENT_PAY_HOURS',
  'ENROLL_BANK_BIN',
  'ENROLL_BANK_NAME',
  'ENROLL_BANK_ACCOUNT_NO',
  'ENROLL_BANK_ACCOUNT_NAME',
]);
const ALLOWED_EMAIL_CONFIG_NAMES = new Set(['RESEND_API_KEY', 'LEARNER_EMAIL_FROM']);

/** Whitelist the config_status payload: only known variable names and problem codes survive. */
export function normalizeOrderConfigStatus(raw) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const names = (value, allowed) => (Array.isArray(value) ? value : []).filter((n) => allowed.has(n));
  return {
    ordersEnabled: typeof raw.orders_enabled === 'boolean' ? raw.orders_enabled : null,
    ordersMissing: names(raw.orders_missing, ALLOWED_ORDER_CONFIG_NAMES),
    emailMissing: names(raw.email_missing, ALLOWED_EMAIL_CONFIG_NAMES),
    siteUrlProblem: raw.site_url_problem === 'missing' || raw.site_url_problem === 'invalid' ? raw.site_url_problem : null,
  };
}

export function buildOrderConfigStrips(configStatus) {
  if (!configStatus) return [];
  const strips = [];

  if (configStatus.ordersEnabled === false && configStatus.ordersMissing.length > 0) {
    strips.push({
      id: 'orders',
      title: 'Nhận đơn đang tắt',
      detail: 'Đơn đăng ký đang tạm dừng: cờ enrollment_orders tắt; thiếu cấu hình: ' + configStatus.ordersMissing.join(', ') + '.',
    });
  } else if (configStatus.ordersEnabled === false) {
    strips.push({
      id: 'orders',
      title: 'Nhận đơn đang tắt',
      detail: 'Đơn đăng ký đang tạm dừng: cờ enrollment_orders tắt.',
    });
  } else if (configStatus.ordersMissing.length > 0) {
    strips.push({
      id: 'orders',
      title: 'Đơn đăng ký đang tạm dừng',
      detail: 'Thiếu cấu hình: ' + configStatus.ordersMissing.join(', ') + '.',
    });
  } else if (configStatus.ordersEnabled === null) {
    strips.push({
      id: 'orders',
      title: 'Chưa đọc được cờ nhận đơn',
      detail: 'Không kiểm tra được cờ enrollment_orders; trạng thái nhận đơn hiện chưa xác định.',
    });
  }

  const mailPart =
    configStatus.emailMissing.length > 0
      ? 'Thư cho người mua chưa gửi được: thiếu ' + configStatus.emailMissing.join(', ') + '.'
      : '';
  let urlPart = '';
  if (configStatus.siteUrlProblem === 'missing') {
    urlPart = 'PUBLIC_SITE_URL trống: thư cho người mua bị bỏ link (thư không có link).';
  } else if (configStatus.siteUrlProblem === 'invalid') {
    urlPart = 'PUBLIC_SITE_URL không phải https: cần bắt đầu bằng https://.';
  }
  if (mailPart || urlPart) {
    strips.push({
      id: 'email',
      title: configStatus.emailMissing.length > 0 ? 'Email học viên chưa gửi được' : 'Cấu hình email học viên',
      detail: [mailPart, urlPart].filter(Boolean).join(' '),
    });
  }

  return strips;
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

// ADMIN-ORDERS-7DAY-CARD-1 (D-337): 4-block read-only summary for the VN
// rolling window returned in `counts.window_summary`. Channel attribution is
// intentionally omitted until H10 / item 280 exists.
function shortVnDay(isoDay) {
  if (typeof isoDay !== 'string') return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDay);
  return m ? `${m[3]}/${m[2]}` : isoDay;
}

function formatHours(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${value.toLocaleString('vi-VN', { maximumFractionDigits: 1 })} giờ`;
}

export function buildSevenDayCardView(counts) {
  const raw = counts?.window_summary;
  if (!raw || typeof raw !== 'object') return null;
  const days = typeof raw.days === 'number' && raw.days > 0 ? raw.days : 7;
  const startLabel = shortVnDay(raw.start_day);
  const endLabel = shortVnDay(raw.end_day);
  const windowLabel = startLabel && endLabel
    ? `${startLabel}–${endLabel} (giờ VN, ${days} ngày)`
    : `${days} ngày gần nhất (giờ VN)`;

  const byCourse = raw.by_course_error === true
    ? { kind: 'error', text: 'Không tải được số đơn theo khoá.' }
    : Array.isArray(raw.by_course)
      ? {
          kind: 'ready',
          rows: raw.by_course.filter((r) => r && typeof r.product_title === 'string' && typeof r.count === 'number'),
        }
      : { kind: 'error', text: 'Không tải được số đơn theo khoá.' };

  let funnel;
  if (raw.funnel_error === true || !raw.funnel || typeof raw.funnel !== 'object') {
    funnel = { kind: 'error', text: 'Không tải được phễu đơn.' };
  } else {
    const f = raw.funnel;
    const reportedParts = [
      `${f.reported} đã báo chuyển`,
      f.late_reported > 0 ? `(gồm ${f.late_reported} báo muộn)` : null,
    ].filter(Boolean).join(' ');
    const confirmedParts = [
      `${f.confirmed} đã xác nhận`,
      f.confirmed_after_expire > 0 ? `(gồm ${f.confirmed_after_expire} xác nhận đơn hết hạn)` : null,
    ].filter(Boolean).join(' ');
    const moneyParts = [
      `Đã nhận: ${formatAdminVnd(f.received_vnd_sum)}`,
      f.received_missing > 0 ? `(${f.received_missing} đơn chưa ghi số tiền thực nhận)` : null,
    ].filter(Boolean).join(' ');
    const priorLine = f.confirmed_from_prior_error === true
      ? 'Không tải được số đơn tạo trước được xác nhận trong cửa sổ.'
      : typeof f.confirmed_from_prior === 'number'
        ? `Xác nhận trong ${days} ngày (đơn tạo trước): ${f.confirmed_from_prior}`
        : null;
    funnel = {
      kind: 'ready',
      primaryLine: `${f.created} tạo → ${reportedParts} → ${confirmedParts}`,
      otherLine: `Hết hạn: ${f.expired} · Huỷ: ${f.cancelled}`,
      moneyLine: moneyParts,
      priorLine,
    };
  }

  let waitTime;
  if (raw.wait_time_error === true || !raw.wait_time || typeof raw.wait_time !== 'object') {
    waitTime = { kind: 'error', text: 'Không tải được thời gian chờ xác nhận.' };
  } else {
    const w = raw.wait_time;
    waitTime = {
      kind: 'ready',
      statsLine: w.count > 0
        ? `Trung vị: ${formatHours(w.median_hours)} · Lâu nhất: ${formatHours(w.max_hours)} · Quá 12 giờ: ${w.over_12h} đơn`
        : 'Chưa có đơn báo chuyển lần đầu trong cửa sổ.',
      countLine: `Tổng: ${w.count} đơn (đang mở: ${w.open_count})`,
      definition: 'Tính theo giờ lịch, từ lần đầu học viên báo đã chuyển khoản trong cửa sổ đến lúc xác nhận, hoặc đến hiện tại nếu đơn còn mở.',
    };
  }

  let learningStart;
  if (raw.learning_start_error === true || !raw.learning_start || typeof raw.learning_start !== 'object') {
    learningStart = { kind: 'error', text: 'Không tải được số người mua đã bắt đầu học.' };
  } else {
    const l = raw.learning_start;
    learningStart = {
      kind: 'ready',
      primaryLine: `${l.started}/${l.buyers} người mua đã mở hoặc hoàn thành bài học`,
      noteLine: l.without_lessons > 0
        ? `${l.without_lessons} người mua khoá chưa có bài học đã đăng.`
        : null,
    };
  }

  return {
    title: `${days} ngày qua`,
    windowLabel,
    byCourse,
    funnel,
    waitTime,
    learningStart,
    channelsNote: typeof raw.channels_note === 'string' && raw.channels_note.trim()
      ? `Kênh: ${raw.channels_note}`
      : 'Kênh: thẻ này chưa tính nguồn khách.',
  };
}

// 1266 · ADMIN-ORDER-REFUND-CHECK-1 (D-1661): read-only Điều 4.1 evidence block.
// Never decides eligibility from page-open time, never renders a refund button
// or "đã hoàn" status, and never turns a read error into "chưa có".
function formatVnDateDmy(isoDate) {
  if (typeof isoDate !== 'string') return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : isoDate;
}

function formatVnTodayDmy(now) {
  return formatVnDateDmy(currentVietnamDateIso(now));
}

function formatVndPlainNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  return Math.trunc(value).toLocaleString('vi-VN');
}

export function buildRefundCheckView(detail, now = new Date()) {
  if (!detail || detail.status !== 'confirmed') return null;
  if (detail.refund_check_lookup_failed === true || !detail.refund_check || typeof detail.refund_check !== 'object') {
    return {
      kind: 'error',
      heading: 'Điều kiện hoàn tiền (Điều 4.1)',
      errorLine: '⚠ Chưa đọc được dữ liệu điều kiện hoàn tiền.',
    };
  }
  const rc = detail.refund_check;
  const deadlineDmy = formatVnDateDmy(rc.deadline_vn_date);
  const anchorDmy = formatVnDateDmy(rc.anchor_vn_date);
  const receivedMissing = rc.received_vnd_missing === true || typeof rc.received_vnd !== 'number';
  const receivedLine = receivedMissing
    ? 'Số tiền đã nhận: chưa có số'
    : `Số tiền đã nhận: ${formatAdminVnd(rc.received_vnd)}`;

  const deadlineLine = rc.entitlement_lookup_failed === true
    ? 'Mốc hạn xin hoàn: chưa đọc được (chưa kiểm tra được quyền học của đơn).'
    : deadlineDmy
      ? `Yêu cầu gửi trước hết ngày ${deadlineDmy} thì còn trong hạn`
      : 'Mốc hạn xin hoàn: chưa đọc được';

  const pastDeadlineLine =
    rc.entitlement_lookup_failed !== true && rc.past_deadline === true && deadlineDmy
      ? `Đã qua hạn xin hoàn ngày ${deadlineDmy}. Nếu học viên gửi yêu cầu trước đó thì vẫn tính.`
      : null;

  const renewalNoteLine =
    rc.renewal_starts_later === true && anchorDmy
      ? `Kỳ mới bắt đầu ngày ${anchorDmy}, 7 ngày tính từ ngày đó. Bài nộp trước ngày này không tính.`
      : null;

  // The date found is only the first one when every source was read and the AI
  // log has nothing clearly older (re-recording an old answer keeps its date).
  // A Speaking answer is saved after it is graded, hence the ten minutes.
  const aiLogIsOlder =
    Date.parse(rc.ai_usage_logs?.first_at ?? '') < Date.parse(rc.first_submission_at ?? '') - 10 * 60_000;
  const mayHaveEarlier =
    aiLogIsOlder || [rc.writing, rc.speaking, rc.ai_usage_logs].some((source) => source?.status === 'error');

  let firstSubmissionLine;
  if (rc.first_submission_status === 'found' && rc.first_submission_at) {
    const srcLabel =
      rc.first_submission_source === 'writing'
        ? ' (Writing)'
        : rc.first_submission_source === 'speaking'
          ? ' (Speaking)'
          : '';
    const shownAt = `${formatVietnamDateTime(rc.first_submission_at)}${srcLabel}`;
    firstSubmissionLine = mayHaveEarlier
      ? `Bài sớm nhất đọc được: ${shownAt}. Có thể có bài sớm hơn, cần xem tay.`
      : `Bài đầu tiên nộp để chấm: ${shownAt}`;
  } else if (rc.first_submission_status === 'needs_manual_review') {
    firstSubmissionLine = 'Bài đầu tiên nộp để chấm: cần xem tay';
  } else if (rc.first_submission_status === 'none') {
    firstSubmissionLine = 'Bài đầu tiên nộp để chấm: chưa có';
  } else {
    firstSubmissionLine = 'Bài đầu tiên nộp để chấm: chưa đọc được';
  }

  const manualReviewDetail =
    (rc.first_submission_status === 'needs_manual_review' || aiLogIsOlder) && rc.ai_usage_logs?.first_at
      ? `Nhật ký chấm AI ghi nhận lượt chấm sau mốc từ ${formatVietnamDateTime(rc.ai_usage_logs.first_at)} (câu cũ có thể đã được thu lại nên cần xem tay).`
      : null;

  const sourceWarnings = [];
  if (rc.entitlement_lookup_failed === true) {
    sourceWarnings.push('Quyền học: chưa đọc được');
  }
  if (rc.writing?.status === 'error') {
    sourceWarnings.push('Writing: chưa đọc được');
  }
  if (rc.speaking?.status === 'error') {
    sourceWarnings.push('Speaking: chưa đọc được');
  }
  if (rc.ai_usage_logs?.status === 'error') {
    sourceWarnings.push('Nhật ký chấm AI: chưa đọc được');
  }

  const courseNote = rc.course_activity_note || 'người bán tự quyết';
  const courseWritingLine =
    rc.course_writing?.status === 'error'
      ? 'Bài viết trong khoá: chưa đọc được'
      : `Bài viết trong khoá: ${typeof rc.course_writing?.count === 'number' ? rc.course_writing.count : 0} (${courseNote})`;
  const coursePronLine =
    rc.course_pronunciation?.status === 'error'
      ? 'Lượt phát âm trong khoá: chưa đọc được'
      : `Lượt phát âm trong khoá: ${typeof rc.course_pronunciation?.count === 'number' ? rc.course_pronunciation.count : 0} (${courseNote})`;

  const ent = rc.entitlement && typeof rc.entitlement === 'object' ? rc.entitlement : null;
  const revokedLine = ent?.revoked_at
    ? `Đã thu hồi quyền lúc ${formatVietnamDateTime(ent.revoked_at)}`
    : null;
  const revokeReasonLine = ent?.revoked_at
    ? `Lý do thu hồi: ${ent.revoke_reason || '—'}`
    : null;

  const amountPart = receivedMissing ? '{số}' : formatVndPlainNumber(rc.received_vnd);
  const todayDmy = formatVnTodayDmy(now);
  const codePart = detail.order_code || 'AVER-…';
  const revokeReasonTemplate = `Hoàn ${amountPart} đ ngày ${todayDmy}, đơn ${codePart}`;

  return {
    kind: 'ready',
    heading: 'Điều kiện hoàn tiền (Điều 4.1)',
    receivedLine,
    deadlineLine,
    pastDeadlineLine,
    renewalNoteLine,
    firstSubmissionLine,
    manualReviewDetail,
    sourceWarnings,
    courseWritingLine,
    coursePronLine,
    revokedLine,
    revokeReasonLine,
    revokeReasonTemplate,
  };
}
