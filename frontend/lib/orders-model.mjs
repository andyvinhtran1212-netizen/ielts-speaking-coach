// ENROLL-0060 FR-041 (sheet ThanhToan màn 7): "Đơn đăng ký của tôi".
// Reads G04's `GET /api/enrollment-orders/me` (COURSEACCESS-0055 plan 5.9,
// #2526): `{items: Order[], next_cursor}`, newest first.
import { sanitizeLearnerNext } from './safe-next.mjs';

const ORDER_CODE_PREFIX = 'AVER-';
const ORDER_CODE_LEN = 6;
const ORDER_CODE_ALPHABET = new Set('23456789ABCDEFGHJKMNPQRSTUVWXYZ');

/** FR-037: the learner-side status labels. */
export const ORDER_STATUS_LABELS = Object.freeze({
  awaiting_transfer: 'Chờ chuyển khoản',
  transfer_reported: 'Chờ xác nhận',
  needs_info: 'Cần bổ sung',
  confirmed: 'Đã mở khoá',
  expired: 'Hết hạn',
  cancelled: 'Đã huỷ',
});

/** FR-041: exactly one next step per row, by status. */
const NEXT_STEP = Object.freeze({
  awaiting_transfer: { label: 'Tiếp tục thanh toán', target: 'order' },
  transfer_reported: { label: 'Xem trạng thái', target: 'order' },
  needs_info: { label: 'Xem hướng dẫn', target: 'order' },
  confirmed: { label: 'Vào học', target: 'course' },
  expired: { label: 'Xem chi tiết', target: 'order' },
  cancelled: { label: 'Xem chi tiết', target: 'order' },
});

const own = (map, key) => (typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function normalizeOrder(row) {
  if (!row || typeof row !== 'object') return null;
  const code = str(row.order_code);
  if (!code || !own(ORDER_STATUS_LABELS, row.status)) return null;
  const product = row.product && typeof row.product === 'object' ? row.product : {};
  return {
    code,
    status: row.status,
    title: str(product.title) ?? code,
    shortTitle: str(product.short_title),
    tuition: Number.isInteger(row.tuition_vnd) && row.tuition_vnd >= 0 ? row.tuition_vnd : null,
    createdAt: str(row.created_at),
  };
}

/** One page of orders, or null for another shape. Unknown rows are dropped. */
export function normalizeOrderPage(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  const items = raw.items.map(normalizeOrder).filter(Boolean);
  const next = str(raw.next_cursor);
  return { items, nextCursor: next };
}

export function orderStatusLabel(status) {
  return own(ORDER_STATUS_LABELS, status);
}

/**
 * The row's next step: `{label, href}`. `href` is null when the page it
 * leads to is not live yet (the caller resolves it through liveHref), so the
 * label never points at a planned page.
 */
export function orderNextStep(order, resolve) {
  const step = own(NEXT_STEP, order?.status);
  if (!step) return null;
  const href = step.target === 'order'
    ? resolve(`/enroll/${encodeURIComponent(order.code)}`)
    : resolve('/course') ?? resolve('/home');
  return { label: step.label, href };
}

const VND = new Intl.NumberFormat('vi-VN');
/** "1.200.000 đ", or null. */
export function formatVnd(amount) {
  return Number.isInteger(amount) && amount >= 0 ? `${VND.format(amount)} đ` : null;
}

const VN_DATE = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' });
/** "23/11/2026" in Vietnam time, or null. */
export function orderDateText(iso) {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? VN_DATE.format(new Date(ms)) : null;
}

/**
 * Mirrors `backend/services/enrollment_orders.py:normalize_order_code`:
 * strips whitespace, uppercases, accepts `AVER-` + 6 chars (or `AVER` + 6 chars
 * normalised to `AVER-` + 6 chars) from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`.
 */
export function normalizeOrderCode(raw) {
  if (typeof raw !== 'string') return null;
  let text = raw.replace(/\s+/g, '').toUpperCase();
  if (!text) return null;
  if (text.startsWith('AVER') && !text.startsWith(ORDER_CODE_PREFIX)) {
    text = ORDER_CODE_PREFIX + text.slice(4);
  }
  if (!text.startsWith(ORDER_CODE_PREFIX)) return null;
  const body = text.slice(ORDER_CODE_PREFIX.length);
  if (body.length !== ORDER_CODE_LEN) return null;
  for (const ch of body) {
    if (!ORDER_CODE_ALPHABET.has(ch)) return null;
  }
  return text;
}

/** `/account/orders?khong-tim-thay=AVER-XXXXXX` when valid, else `?khong-tim-thay`. */
export function missingOrderRedirectHref(ordersHref, rawCode) {
  const base = str(ordersHref) ?? '/account/orders';
  const code = normalizeOrderCode(rawCode);
  return code ? `${base}?khong-tim-thay=${encodeURIComponent(code)}` : `${base}?khong-tim-thay`;
}

/** Parses `?khong-tim-thay` from `window.location.search`. */
export function parseMissingOrderSearch(search) {
  if (typeof search !== 'string' || !search) return { present: false, code: null };
  let params;
  try {
    params = new URLSearchParams(search);
  } catch {
    return { present: false, code: null };
  }
  if (!params.has('khong-tim-thay')) return { present: false, code: null };
  return { present: true, code: normalizeOrderCode(params.get('khong-tim-thay')) };
}

/** `/login?next=%2Fenroll%2FAVER-XXXXXX` via `sanitizeLearnerNext`, or `/login`. */
export function switchAccountLoginHref(rawCode) {
  const code = normalizeOrderCode(rawCode);
  if (!code) return '/login';
  const next = sanitizeLearnerNext(`/enroll/${encodeURIComponent(code)}`);
  return next ? `/login?next=${encodeURIComponent(next)}` : '/login';
}
