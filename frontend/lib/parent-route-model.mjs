// PUBLICSITE-0059 FR-013 (G05-T15; plan 5.5; TrangLoi màn 3) — "trang con →
// trang cha". A child page opened with a missing or wrong parameter does not
// show an error page: it goes to its fixed parent (never browser history) with
// a closable strip that says what could not be found. The sentence rule:
// "Không tìm thấy [thứ bạn muốn mở] nên bạn được đưa về [trang cha]."
//
// The strip text is chosen by KEY from this table. The URL carries only the key
// (`?notice=<key>`), so a link can never make the page print an arbitrary string.
// Other packs add their own rows; a test keeps every parent a real route and
// every key unique.

/** @typedef {{ key: string, pattern: string, parent: string, parentLabel: string, message: string }} ParentRoute */

/** @type {readonly ParentRoute[]} */
export const PARENT_ROUTES = Object.freeze([
  {
    key: 'order-missing',
    pattern: '/enroll/[orderCode]',
    parent: '/account/orders',
    parentLabel: 'Đơn đăng ký',
    message: 'Không tìm thấy đơn đăng ký này nên bạn được đưa về Đơn đăng ký.',
  },
  {
    key: 'course-enroll-missing',
    pattern: '/courses/[slug]/enroll',
    parent: '/courses',
    parentLabel: 'Khoá học',
    message: 'Không tìm thấy khoá bạn muốn đăng ký nên bạn được đưa về Khoá học.',
  },
].map((row) => Object.freeze(row)));

/** @param {string} key @returns {ParentRoute | null} */
export function parentRouteByKey(key) {
  return PARENT_ROUTES.find((row) => row.key === key) ?? null;
}

/** @param {string} pattern @returns {ParentRoute | null} */
export function parentRouteForPattern(pattern) {
  return PARENT_ROUTES.find((row) => row.pattern === pattern) ?? null;
}

/**
 * Where a child page sends the visitor: `<parent>?notice=<key>`. Null when the
 * pattern is not in the table (the caller then shows its own state).
 * @param {string} pattern
 */
export function parentHref(pattern) {
  const row = parentRouteForPattern(pattern);
  return row ? `${row.parent}?notice=${encodeURIComponent(row.key)}` : null;
}

/**
 * The strip text for a `notice` search value, only for a key in the table.
 * @param {unknown} value
 * @returns {string | null}
 */
export function noticeMessage(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return null;
  return parentRouteByKey(raw)?.message ?? null;
}

/** The same URL without `notice`, for `history.replaceState` once the strip is read. */
export function withoutNotice(href) {
  const url = new URL(href, 'https://x.invalid');
  url.searchParams.delete('notice');
  return `${url.pathname}${url.search}${url.hash}`;
}
