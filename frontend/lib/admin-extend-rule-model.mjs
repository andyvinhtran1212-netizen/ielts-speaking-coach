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
