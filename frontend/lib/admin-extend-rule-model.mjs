// ADMIN-EXTEND-BUYER-RULE-1 (D-379): the admin extend dialog follows the buyer
// rule Andy approved (D-367): "mỗi khoá được gia hạn một lần, tối đa 14 ngày".
// Only an online course is held to it. The rule is a warning, never a block:
// the server accepts 1..3650 days and the admin keeps the last word. History
// comes from the `events` that GET /admin/users/{id}/access already returns.
import { EXTEND_DAYS_DEFAULT, formatDateVi } from './admin-practice-grant-model.mjs';

export const BUYER_EXTEND_DAYS_MAX = 14;
export const BUYER_EXTEND_TIMES_MAX = 1;

/** Default days in the dialog: 14 for an online course, the old 30 otherwise. */
export function extendDefaultDays(kind) {
  return kind === 'online' ? BUYER_EXTEND_DAYS_MAX : EXTEND_DAYS_DEFAULT;
}

/**
 * Extensions already made on this one entitlement (a repurchase is a new
 * entitlement and starts at 0), newest first. Malformed events are skipped.
 * @returns {{ count: number, lastAt: string | null, lastReason: string | null }}
 */
export function extendHistory(events, entitlementId) {
  const id = entitlementId == null ? '' : String(entitlementId);
  const mine = (Array.isArray(events) ? events : [])
    .filter((e) => e && typeof e === 'object' && e.action === 'extend' && id && String(e.entitlement_id ?? '') === id)
    .sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
  const last = mine[0];
  return {
    count: mine.length,
    lastAt: last && typeof last.at === 'string' ? last.at : null,
    lastReason: last && typeof last.reason === 'string' && last.reason.trim() ? last.reason.trim() : null,
  };
}

/** "Đã gia hạn N lần" for the access tab, or null when never extended. */
export function extendCountText(history) {
  const n = Number(history?.count) || 0;
  return n >= 1 ? `Đã gia hạn ${n} lần` : null;
}

/**
 * Warning lines for the dialog, or [] when the rule is kept. Only an online
 * course is checked. Days that do not parse yet are not judged.
 */
export function extendRuleWarnings({ kind, days, history }) {
  if (kind !== 'online') return [];
  const lines = [];
  const n = Number(history?.count) || 0;
  if (n >= BUYER_EXTEND_TIMES_MAX) {
    const when = formatDateVi(history?.lastAt);
    const why = history?.lastReason ? `, lý do: “${history.lastReason}”` : '';
    lines.push(`Khoá này đã gia hạn ${n} lần${when ? `, lần gần nhất ngày ${when}` : ''}${why}. Luật người mua: mỗi khoá gia hạn một lần.`);
  }
  const text = String(days ?? '').trim();
  const d = /^\d+$/.test(text) ? Number(text) : NaN;
  if (Number.isFinite(d) && d > BUYER_EXTEND_DAYS_MAX) {
    lines.push(`Luật người mua: mỗi lần gia hạn tối đa ${BUYER_EXTEND_DAYS_MAX} ngày; bạn đang nhập ${d.toLocaleString('vi-VN')} ngày.`);
  }
  // The credit consequence is in the dialog description (extendCreditNote), always on screen.
  if (lines.length) lines.push('Bạn vẫn gia hạn được nếu có lý do riêng.');
  return lines;
}

/**
 * What the extension does to the credits (RPC 384: credits_expire_at moves by
 * the same days, carry_expires_at does not). The carry half is said only when
 * this entitlement holds carried-over credits.
 */
export function extendCreditNote(days, carryBalance) {
  const text = String(days ?? '').trim();
  const d = /^\d+$/.test(text) ? Number(text) : NaN;
  const head = Number.isFinite(d) && d >= 1
    ? `Lượt của khoá này được cộng ${d.toLocaleString('vi-VN')} ngày`
    : 'Lượt của khoá này được cộng thêm số ngày gia hạn';
  return Number(carryBalance) > 0 ? `${head}; lượt bảo lưu từ khoá trước giữ hạn cũ.` : `${head}.`;
}

/**
 * An extension whose answer was lost (network error, 5xx, no confirmation).
 * The extend route has no request key and a client timeout does not stop the
 * write on the server, so a later access read that still shows the old state
 * does not prove the first try failed. The entitlement stays "unconfirmed"
 * until a read shows the write landed (one more extend event, or a new expiry).
 */
export function unconfirmedExtend({ entitlementId, days, history, expiresAt, token = null, requestKey = null, reason = null }) {
  return {
    entitlementId: String(entitlementId),
    days: Number(days) || null,
    count: Number(history?.count) || 0,
    expiresAt: typeof expiresAt === 'string' ? expiresAt : null,
    // The send that holds it now: only that send's answer may release it.
    token: typeof token === 'string' && token ? token : null,
    // Idempotency key and submitted reason for retrying this uncertain extend safely.
    requestKey: typeof requestKey === 'string' && requestKey ? requestKey : null,
    reason: typeof reason === 'string' ? reason : null,
  };
}

/**
 * 'landed' once the access read proves the write landed; otherwise 'unconfirmed'.
 * A keyed hold (requestKey set) is NEVER cleared by an unrelated count bump or
 * expiry change: it clears only when the server confirms/replays that exact key
 * (via onRelease) or an event in `events` carries the matching `request_key`.
 * Legacy holds without a requestKey keep the existing heuristic.
 */
export function reconcileExtend(pending, { history, expiresAt, events } = {}) {
  if (!pending) return 'landed';
  const key = typeof pending.requestKey === 'string' && pending.requestKey.trim() ? pending.requestKey.trim() : null;
  if (key) {
    const id = String(pending.entitlementId);
    const matched = Array.isArray(events) && events.some(
      (e) => e && typeof e === 'object'
        && e.action === 'extend'
        && String(e.entitlement_id ?? '') === id
        && typeof e.request_key === 'string'
        && e.request_key.trim() === key,
    );
    return matched ? 'landed' : 'unconfirmed';
  }
  if ((Number(history?.count) || 0) > pending.count) return 'landed';
  const now = typeof expiresAt === 'string' ? expiresAt : null;
  if (now !== null && pending.expiresAt !== null && Date.parse(now) !== Date.parse(pending.expiresAt)) return 'landed';
  return 'unconfirmed';
}

export const UNCONFIRMED_CONFIRM_LABEL = 'Tôi đã kiểm tra lại: lần trước chưa được ghi, vẫn gia hạn tiếp.';

/** What the tab and the dialog say while an extension is unconfirmed. */
export function unconfirmedExtendText(pending) {
  const d = Number(pending?.days);
  const what = Number.isFinite(d) && d >= 1 ? `Lần gia hạn ${d.toLocaleString('vi-VN')} ngày vừa gửi` : 'Lần gia hạn vừa gửi';
  return `${what} chưa rõ kết quả: máy chủ có thể vẫn đang ghi, nên quyền học đọc lại chưa đổi không có nghĩa là chưa gia hạn. Bấm Kiểm tra lại sau ít phút; chỉ gia hạn lại khi chắc lần trước không được ghi.`;
}

// Unconfirmed extensions live in sessionStorage, per learner, so a switch to
// another profile tab (which unmounts Khoá và quyền) or a reload keeps them.
const UNCONFIRMED_PREFIX = 'aver:admin-extend-unconfirmed:';

function validPending(value, id) {
  return value && typeof value === 'object' && value.entitlementId === id
    && Number.isFinite(Number(value.count)) && (value.expiresAt === null || typeof value.expiresAt === 'string');
}

/** Unconfirmed extensions of one learner, by entitlement id; broken entries are dropped. */
export function loadUnconfirmedExtends(storage, userId) {
  if (!userId) return {};
  try {
    const raw = storage?.getItem(UNCONFIRMED_PREFIX + userId);
    const value = raw ? JSON.parse(raw) : null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out = {};
    for (const [id, pending] of Object.entries(value)) {
      if (validPending(pending, id)) {
        out[id] = { entitlementId: id, days: Number(pending.days) || null, count: Number(pending.count), expiresAt: pending.expiresAt,
          token: typeof pending.token === 'string' && pending.token ? pending.token : null,
          requestKey: typeof pending.requestKey === 'string' && pending.requestKey ? pending.requestKey : null,
          reason: typeof pending.reason === 'string' ? pending.reason : null };
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Persists one learner's holds; false when storage is missing or refuses the write. */
export function saveUnconfirmedExtends(storage, userId, byId) {
  if (!userId || !storage) return false;
  try {
    if (byId && Object.keys(byId).length) storage.setItem(UNCONFIRMED_PREFIX + userId, JSON.stringify(byId));
    else storage.removeItem(UNCONFIRMED_PREFIX + userId);
    return true;
  } catch {
    return false;
  }
}

// The live holds of this page, per learner. They outlive an unmount of the tab
// and win over storage, so a failed storage write (or a storage that cannot be
// read) never makes an unchanged access read drop a hold the page still knows.
// Storage only carries holds across a reload.
const liveUnconfirmed = new Map();

/** This page's holds for a learner; storage is read only when the page has none yet. */
export function readUnconfirmedExtends(storage, userId) {
  if (!userId) return {};
  const live = liveUnconfirmed.get(userId);
  return live ? { ...live.byId } : loadUnconfirmedExtends(storage, userId);
}

/** Replaces a learner's holds in the page and in storage; returns whether storage took them. */
export function writeUnconfirmedExtends(storage, userId, byId) {
  if (!userId) return false;
  const persisted = saveUnconfirmedExtends(storage, userId, byId);
  liveUnconfirmed.set(userId, { byId: { ...(byId ?? {}) }, persisted });
  return persisted;
}

/** False when the last write of this learner's holds could not be stored: a reload would lose them. */
export function unconfirmedPersisted(userId) {
  return liveUnconfirmed.get(userId)?.persisted ?? true;
}

/** Forgets the page's holds (a fresh page load); for tests. */
export function resetLiveUnconfirmed() {
  liveUnconfirmed.clear();
}

export const UNCONFIRMED_NOT_SAVED_TEXT = 'Trình duyệt không lưu được dấu giữ này: tải lại trang sẽ mất nó, nên đừng tải lại trước khi kiểm tra xong.';
