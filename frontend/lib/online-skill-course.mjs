// CREDITS-EMPTY-WIRE-ONLINE-1 (D-325): which online course pays for a metered
// skill, read from `GET /api/me/courses`. Pure.
//
// Same rule as the server's reserve (it filters entitlements by
// `skill ∈ features`): an online course that is still active and lists the
// skill. Only an unambiguous answer is used: with none or several such courses
// the caller gets `null` and shows the generic line, never a guess.

function expired(expiresAt, now) {
  if (typeof expiresAt !== 'string' || !expiresAt) return false;
  const ms = Date.parse(expiresAt);
  return !Number.isNaN(ms) && ms <= now;
}

/**
 * The active online courses of the payload that include `skill`.
 * `raw`: body of `GET /api/me/courses`; anything else gives `[]`.
 */
export function onlineCoursesWithSkill(raw, skill, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return [];
  return raw.items.filter((row) => (
    row && typeof row === 'object'
    && row.kind === 'online'
    && row.state === 'active'
    && !expired(row.expires_at, now)
    && Array.isArray(row.features) && row.features.includes(skill)
  ));
}

/**
 * The one online course behind `skill`, or `null` when there is none or more
 * than one. `renewCredits` is the row's `ai_credits` when the server sends it.
 */
export function selectOnlineSkillCourse(raw, skill, now = Date.now()) {
  const rows = onlineCoursesWithSkill(raw, skill, now);
  if (rows.length !== 1) return null;
  const row = rows[0];
  return {
    canRenew: row.can_renew === true,
    renewOrderCode: typeof row.renew_order_code === 'string' && row.renew_order_code ? row.renew_order_code : null,
    renewCredits: Number.isInteger(row.ai_credits) && row.ai_credits > 0 ? row.ai_credits : null,
  };
}

/**
 * Where "Đăng ký lại" goes: the open order when there is one, else the course
 * list. `resolve` maps a planned path to a live href or `null` (`liveHref`).
 */
export function courseRenewHref(course, resolve) {
  if (course?.renewOrderCode) {
    const order = resolve(`/enroll/${encodeURIComponent(course.renewOrderCode)}`);
    if (order) return order;
  }
  return resolve('/courses');
}
