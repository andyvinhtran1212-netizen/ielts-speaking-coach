// Admin frame data (ADMINIA-0074 FR-001…FR-014; plan 5.1, 5.2; G09-T08).
// Plain ES module: turns the navigation registry and the GET /admin/attention
// counts into the StaffShell props, and holds the hidden-import banner rules.
// No React, so node:test covers it.

import {
  ADMIN_NAV_GROUPS,
  INSTRUCTOR_NAV_ITEMS,
  adminNavMatch,
  adminRouteFor,
  isHiddenImportRoute,
} from './admin-nav-registry.mjs';

/** The body class the server layout adds when ADMIN_FRAME_V2=1 (aver-admin-chrome.js reads it). */
export const ADMIN_FRAME_V2_BODY_CLASS = 'av-admin-frame-v2';
export const INSTRUCTOR_ATTENTION_UPDATED_EVENT = 'aver:instructor-attention-updated';

/** Role entries of the account menu (FR-003, FR-004): admin ⊃ instructor. */
export const ADMIN_SWITCH_TO = Object.freeze([
  { label: 'Sang khu học viên', href: '/home' },
  { label: 'Sang khu giáo viên', href: '/instructor' },
]);

/** Role entries in the instructor frame: teachers only switch to learner; admins can also return to /admin. */
export const INSTRUCTOR_SWITCH_TO = Object.freeze([
  { label: 'Sang khu học viên', href: '/home' },
]);

export const INSTRUCTOR_ADMIN_SWITCH_TO = Object.freeze([
  { label: 'Sang khu học viên', href: '/home' },
  { label: 'Sang khu quản trị', href: '/admin' },
]);

export function instructorSwitchTo(profileRole) {
  return profileRole === 'admin' ? INSTRUCTOR_ADMIN_SWITCH_TO : INSTRUCTOR_SWITCH_TO;
}

export const INSTRUCTOR_TABS = Object.freeze(['today', 'classes', 'students', 'assign', 'grading']);

/** The FR-013 banner copy. */
export const HIDDEN_IMPORT_COPY = Object.freeze({
  title: 'Trang nhập thủ công đã ẩn.',
  body: 'Nội dung nhập bằng script trên máy chủ.',
  open: 'Vẫn mở',
  back: 'Về trang nội dung',
});

/** sessionStorage key: "Vẫn mở" lasts for this tab, per route. */
export function hiddenImportKey(pattern) {
  return `av-hidden-import-open:${pattern}`;
}

/** The registry pattern of a hidden import page, or null. */
export function hiddenImportPattern(pathname) {
  return isHiddenImportRoute(pathname) ? adminRouteFor(pathname).pattern : null;
}

/** Where "Về trang nội dung" goes from a hidden import page. */
export function hiddenImportBack(pattern) {
  return String(pattern || '').startsWith('/admin/vocab') ? '/admin/vocab' : '/admin/listening';
}

/** Analytics event of a "Vẫn mở" click (POST /api/analytics/events). */
export function hiddenImportEvent(pattern) {
  return { event_name: 'admin_hidden_import_opened', event_data: { route: pattern } };
}

/**
 * `{ countKey: number | null }` from a GET /admin/attention body (plan 5.4:
 * `queues[key] = { count, error, unavailable, … }`). A queue that errored, is
 * unavailable or is missing gives no number, never 0.
 *
 * @param {unknown} body
 * @returns {Record<string, number | null>}
 */
export function attentionCounts(body) {
  const queues = body && typeof body === 'object' ? body.queues : null;
  /** @type {Record<string, number | null>} */
  const out = {};
  if (!queues || typeof queues !== 'object') return out;
  for (const [key, queue] of Object.entries(queues)) {
    const count = queue && typeof queue === 'object' ? queue.count : null;
    out[key] = Number.isInteger(count) && count >= 0 && !queue.error && !queue.unavailable ? count : null;
  }
  return out;
}

/**
 * StaffShell `nav` for the admin: the eight groups, each item with its href
 * (null while its page does not exist), `available` and the queue count.
 * An unavailable item never shows a number (FR-012).
 *
 * @param {Record<string, number | null>} [counts]
 * @returns {import('../components/ui/shell/staff-nav').StaffNavGroup[]}
 */
export function adminStaffNav(counts = {}, groups = ADMIN_NAV_GROUPS) {
  return groups.map((group) => ({
    id: group.id,
    label: group.label,
    icon: group.icon,
    items: group.items.map((item) => ({
      label: item.label,
      href: item.href,
      available: item.available,
      count: item.available && item.countKey ? (counts[item.countKey] ?? null) : null,
    })),
  }));
}

/**
 * The href StaffShell marks current (FR-007): the matched item's own href, so
 * /admin/writing/grade marks "Chấm bài › Writing". Null outside the registry
 * or when the matched item has no page yet.
 */
export function adminCurrentHref(pathname, search = '', groups = ADMIN_NAV_GROUPS) {
  const match = adminNavMatch(pathname, search);
  if (!match) return null;
  const group = groups.find((g) => g.id === match.groupId);
  const item = group?.items.find((i) => i.id === match.itemId);
  return item?.available ? item.href : null;
}

/**
 * Validate `?as_instructor=` across InstructorDashboard, AdminFrame, and StaffQuickSearch.
 * - `{ ok: true, target: null, reason: null }`: no param (normal admin/teacher mode)
 * - `{ ok: true, target: '<id>', reason: null }`: single non-empty instructor id
 * - `{ ok: false, target: null, reason: 'multiple' | 'empty' }`: invalid/ambiguous selection (fail closed)
 */
export function parseAsInstructorScope(search = '') {
  const values = new URLSearchParams(String(search || '').replace(/^\?/, '')).getAll('as_instructor');
  if (values.length === 0) return { ok: true, target: null, reason: null };
  if (values.length > 1) return { ok: false, target: null, reason: 'multiple' };
  const trimmed = values[0].trim();
  if (!trimmed) return { ok: false, target: null, reason: 'empty' };
  return { ok: true, target: trimmed, reason: null };
}

/** Single-value `?as_instructor=` from a search string, or null when missing / invalid. */
export function readSingleAsInstructor(search = '') {
  const scope = parseAsInstructorScope(search);
  return scope.ok ? scope.target : null;
}

export function hasMultipleAsInstructor(search = '') {
  return parseAsInstructorScope(search).reason === 'multiple';
}

/** FR-100: Writing awaiting review + Speaking mock awaiting grading for the teacher's classes. */
export function instructorGradingCount(counts = {}) {
  const writing = counts?.writing_review;
  const speaking = counts?.speaking_mock_pending;
  if (Number.isInteger(writing) && writing >= 0 && Number.isInteger(speaking) && speaking >= 0) {
    return writing + speaking;
  }
  return null;
}

export function appendAsInstructor(href, asInstructor = null) {
  if (!href || !asInstructor) return href;
  const sep = href.includes('?') ? '&' : '?';
  return `${href}${sep}as_instructor=${encodeURIComponent(asInstructor)}`;
}

/** Validated `?tab=` for `/instructor` (FR-101). Unknown values fall back to `defaultTab`. */
export function instructorTabFromSearch(search = '', defaultTab = 'today') {
  const raw = new URLSearchParams(String(search || '').replace(/^\?/, '')).get('tab');
  return raw && INSTRUCTOR_TABS.includes(raw) ? raw : defaultTab;
}

export function instructorTabHref(tab, search = '') {
  const safeTab = INSTRUCTOR_TABS.includes(tab) ? tab : 'today';
  return appendAsInstructor(`/instructor?tab=${safeTab}`, readSingleAsInstructor(search));
}

/** Endpoint for instructor sidebar queue badges; returns null on invalid `?as_instructor=`. */
export function instructorAttentionEndpoint(search = '') {
  const scope = parseAsInstructorScope(search);
  if (!scope.ok) return null;
  return appendAsInstructor('/instructor/attention', scope.target);
}

/**
 * StaffShell `nav` for `/instructor*` (FR-100): five flat entries, no group heading.
 * Preserves `?as_instructor=` across sidebar links when an admin is impersonating.
 */
export function instructorStaffNav(counts = {}, search = '') {
  const asInstructor = readSingleAsInstructor(search);
  return [{
    id: 'instructor',
    icon: 'home',
    items: INSTRUCTOR_NAV_ITEMS.map((item) => ({
      label: item.label,
      href: appendAsInstructor(item.href, asInstructor),
      available: true,
      icon: item.icon,
      count: item.countKey === 'writing_review' ? instructorGradingCount(counts) : null,
    })),
  }];
}

/** Current instructor sidebar item for `/instructor`, `/instructor/grade`, and `/instructor/compare`. */
export function instructorCurrentHref(pathname, search = '') {
  const bare = String(pathname || '/').split(/[?#]/)[0].replace(/\/+$/, '') || '/';
  const asInstructor = readSingleAsInstructor(search);
  if (bare === '/instructor') {
    return appendAsInstructor(`/instructor?tab=${instructorTabFromSearch(search)}`, asInstructor);
  }
  if (bare === '/instructor/grade' || bare.startsWith('/instructor/grade/')
      || bare === '/instructor/compare' || bare.startsWith('/instructor/compare/')) {
    return appendAsInstructor('/instructor?tab=grading', asInstructor);
  }
  return null;
}

/** `?embed=1` pages (iframes inside other admin pages) get no frame. */
export function isEmbedSearch(search = '') {
  return new URLSearchParams(String(search || '').replace(/^\?/, '')).get('embed') === '1';
}

/** Initials for the account button: first letters of the first and last word. */
export function initialsOf(name) {
  const words = String(name || '').trim().split(/[\s@._-]+/).filter(Boolean);
  if (!words.length) return '?';
  const first = words[0][0];
  const last = words.length > 1 ? words[words.length - 1][0] : '';
  return `${first}${last}`.toUpperCase();
}
