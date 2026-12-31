// CREDITS-EMPTY-WIRE-ONLINE-1 (D-325): which online course pays for a metered
// skill, read from `GET /api/me/courses`. Pure.
//
// Same rule as the server's reserve (it filters entitlements by
// `skill ∈ features`): an online course that is still active and lists the
// skill. Only an unambiguous answer is used: with none or several such courses
// the caller gets `null` and shows the generic line, never a guess.

import { latestExpiredTermByCode } from './account-model.mjs';

function expired(expiresAt, now) {
  if (typeof expiresAt !== 'string' || !expiresAt) return false;
  const ms = Date.parse(expiresAt);
  return !Number.isNaN(ms) && ms <= now;
}

function futureStart(startsAt, now) {
  if (typeof startsAt !== 'string' || !startsAt.trim()) return false;
  const ms = Date.parse(startsAt.trim());
  return !Number.isNaN(ms) && ms > now;
}

function hasCourseSkill(row, skill) {
  return Boolean(
    row && typeof row === 'object'
    && row.kind === 'online'
    && row.state === 'active'
    && Array.isArray(row.features) && row.features.includes(skill),
  );
}

/**
 * The active, started online courses of the payload that include `skill`,
 * merged by `course_code` so two terms of one course count as one course.
 * `raw`: body of `GET /api/me/courses`; anything else gives `[]`.
 */
export function onlineCoursesWithSkill(raw, skill, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return [];
  const futureCodes = new Set();
  const running = [];
  for (const row of raw.items) {
    if (!hasCourseSkill(row, skill) || expired(row.expires_at, now)) continue;
    if (futureStart(row.starts_at, now)) {
      if (typeof row.course_code === 'string' && row.course_code.trim()) {
        futureCodes.add(row.course_code.trim());
      }
      continue;
    }
    running.push(row);
  }
  const byCode = new Map();
  const out = [];
  for (const row of running) {
    const code = typeof row.course_code === 'string' && row.course_code.trim() ? row.course_code.trim() : null;
    if (!code) {
      out.push(row);
      continue;
    }
    const prev = byCode.get(code);
    if (!prev) {
      const copy = {
        ...row,
        can_renew: futureCodes.has(code) ? false : row.can_renew === true,
      };
      byCode.set(code, copy);
      out.push(copy);
    } else {
      // The enroll page is the one of the term that can be renewed.
      if (!prev.product_slug || (row.can_renew === true && prev.can_renew !== true)) {
        prev.product_slug = row.product_slug || prev.product_slug;
      }
      prev.can_renew = futureCodes.has(code) ? false : (prev.can_renew === true || row.can_renew === true);
      if ((!prev.renew_order_code || typeof prev.renew_order_code !== 'string')
          && typeof row.renew_order_code === 'string' && row.renew_order_code) {
        prev.renew_order_code = row.renew_order_code;
      }
      if (!(Number.isInteger(prev.ai_credits) && prev.ai_credits > 0)
          && Number.isInteger(row.ai_credits) && row.ai_credits > 0) {
        prev.ai_credits = row.ai_credits;
      }
    }
  }
  return out;
}

/**
 * The one online course behind `skill`, or `null` when there is none or more
 * than one. `renewCredits` is the row's `ai_credits` when the server sends it.
 * When a future term exists for the same course, `nextStartsAt` / `nextCredits`
 * expose the earliest future term's start date and credit balance.
 */
export function selectOnlineSkillCourse(raw, skill, now = Date.now()) {
  const rows = onlineCoursesWithSkill(raw, skill, now);
  if (rows.length !== 1) return null;
  const row = rows[0];
  const code = typeof row.course_code === 'string' && row.course_code.trim() ? row.course_code.trim() : null;
  let nextStartsAt = null;
  let nextCredits = null;
  if (code && Array.isArray(raw?.items)) {
    const futures = raw.items
      .filter((r) => (
        hasCourseSkill(r, skill)
        && !expired(r.expires_at, now)
        && futureStart(r.starts_at, now)
        && typeof r.course_code === 'string' && r.course_code.trim() === code
      ))
      .sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
    if (futures.length > 0) {
      nextStartsAt = futures[0].starts_at;
      const bal = futures[0].credits && typeof futures[0].credits === 'object' ? futures[0].credits.balance : null;
      nextCredits = Number.isInteger(bal) ? bal : null;
    }
  }
  return {
    slug: typeof row.product_slug === 'string' && row.product_slug.trim() ? row.product_slug.trim() : null,
    canRenew: row.can_renew === true,
    renewOrderCode: typeof row.renew_order_code === 'string' && row.renew_order_code ? row.renew_order_code : null,
    renewCredits: Number.isInteger(row.ai_credits) && row.ai_credits > 0 ? row.ai_credits : null,
    nextStartsAt,
    nextCredits,
  };
}

/**
 * WRITING-RESULT-RENEW-EXPIRED-1 (item 1246): the one expired online course to
 * renew for `skill`, or `null`. Only when the answer is not a guess: nothing is
 * running or about to start (online or class), exactly one course with the skill
 * has expired, and its latest term can be renewed with no order open. "Expired"
 * is the server's `state`, never this device's clock.
 */
export function selectExpiredSkillCourse(raw, skill) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  const rows = raw.items.filter((row) => row && typeof row === 'object');
  if (rows.some((row) => row.state === 'active')) return null;
  const terms = rows.filter((row) => row.kind === 'online' && row.state === 'expired').map((row) => ({
    code: typeof row.course_code === 'string' ? row.course_code.trim() : '',
    expiresAt: typeof row.expires_at === 'string' ? row.expires_at : null,
    canRenew: row.can_renew === true,
    row,
  }));
  const withSkill = [...latestExpiredTermByCode(terms).values(), ...terms.filter((term) => !term.code)]
    .filter(({ row }) => Array.isArray(row.features) && row.features.includes(skill));
  if (withSkill.length !== 1 || !withSkill[0].canRenew) return null;
  const { code, row } = withSkill[0];
  if (terms.some((term) => term.row.renew_order_code && (term.row === row || (code && term.code === code)))) return null;
  return {
    slug: typeof row.product_slug === 'string' && row.product_slug.trim() ? row.product_slug.trim() : null,
    canRenew: true,
    renewOrderCode: null,
    renewCredits: Number.isInteger(row.ai_credits) && row.ai_credits > 0 ? row.ai_credits : null,
    nextStartsAt: null,
    nextCredits: null,
  };
}

/**
 * The open renewal order behind `skill` when no active course pays for it
 * (e.g. the one Writing course has just expired). Read apart from the
 * purchase rule above: every online course with the skill, active or
 * expired, that carries an order code. One code → that code; none or several
 * → `null`, so an ambiguous answer never names an order.
 */
export function onlineSkillRenewOrder(raw, skill) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  const codes = new Set(raw.items.flatMap((row) => (
    row && typeof row === 'object'
    && row.kind === 'online'
    && (row.state === 'active' || row.state === 'expired')
    && Array.isArray(row.features) && row.features.includes(skill)
    && typeof row.renew_order_code === 'string' && row.renew_order_code
      ? [row.renew_order_code] : []
  )));
  return codes.size === 1 ? [...codes][0] : null;
}

/** Copy for the three renewal branches (COURSE-RENEW-PENDING-ORDER-1). */
export const COURSE_RENEW_COPY = Object.freeze({
  orderNote: 'Đơn gia hạn của bạn đang được xử lý.',
  orderAction: 'Xem đơn',
  closedNote: 'Khoá này hiện chưa mở đăng ký lại.',
});

function orderHref(course, resolve) {
  return resolve(`/enroll/${encodeURIComponent(course.renewOrderCode)}`);
}

/**
 * The one renewal action of a course row, shared by /course, /account and the
 * Writing result (COURSE-RENEW-PENDING-ORDER-1, D-436):
 * - an open renewal order wins, active or expired: `{ kind: 'order', href }`
 *   to `/enroll/{code}`. When that page is not live the answer is `null`, never
 *   a purchase link: a second order for the same course must not be offered;
 * - else `can_renew`: `{ kind: 'renew', href }` with `renewHref()` (the
 *   caller's renew page; default the live course list), `null` when it is not live;
 * - else `null`.
 * `resolve` maps a planned path to a live href or `null` (`liveHref`).
 */
export function courseRenewAction(course, resolve, renewHref = () => resolve('/courses')) {
  if (!course) return null;
  if (course.renewOrderCode) {
    const href = orderHref(course, resolve);
    return href ? { kind: 'order', href } : null;
  }
  if (course.canRenew === true) {
    const href = renewHref();
    return href ? { kind: 'renew', href } : null;
  }
  return null;
}

/**
 * Where a renewal goes: the open order when there is one (`null` when its
 * page is not live, never the course list), else the course list.
 */
export function courseRenewHref(course, resolve) {
  if (course?.renewOrderCode) return orderHref(course, resolve);
  return resolve('/courses');
}
