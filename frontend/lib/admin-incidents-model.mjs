// Incident inbox page model (ADMINIA-0074 FR-070…FR-073; plan 5.4; G09-T16).
// Plain ES module: URL state, labels, confirm/undo text and the note-only
// action rule. The API is G09-T07 (`/admin/incidents/groups…`).

export const SOURCES = Object.freeze(['errors', 'grading', 'feedback']);
export const SOURCE_LABEL = Object.freeze({ errors: 'Lỗi hệ thống', grading: 'Sự cố chấm bài', feedback: 'Phản hồi học viên' });
export const ORIGINS = Object.freeze(['backend', 'frontend']);
export const LEVELS = Object.freeze(['error', 'warning', 'info']);
export const STATUSES = Object.freeze(['open', 'new', 'in_review', 'resolved', 'ignored', 'all']);
export const STATUS_FILTER_LABEL = Object.freeze({
  open: 'Chưa xử lý', new: 'Mới', in_review: 'Đang xem', resolved: 'Đã xử lý', ignored: 'Bỏ qua', all: 'Tất cả',
});
export const STATUS_LABEL = Object.freeze({ new: 'Mới', in_review: 'Đang xem', resolved: 'Đã xử lý', ignored: 'Bỏ qua' });
export const SORTS = Object.freeze(['learners', 'last', 'count']);
export const SORT_LABEL = Object.freeze({
  learners: 'Học viên bị ảnh hưởng nhiều nhất', last: 'Lần cuối mới nhất', count: 'Số lần nhiều nhất',
});
export const WINDOWS = Object.freeze(['24h', '7d', '14d', 'all']);
export const WINDOW_LABEL = Object.freeze({
  '24h': '24 giờ', '7d': '7 ngày', '14d': '14 ngày', all: 'Tất cả',
});
export const WINDOW_EMPTY_LABEL = Object.freeze({
  '24h': '24 giờ qua', '7d': '7 ngày qua', '14d': '14 ngày qua',
});
const RELEASE_SHA_RE = /^[0-9a-f]{7,64}$/i;
export const ACTION_LABEL = Object.freeze({
  claim: 'Nhận xử lý', resolve: 'Đánh dấu đã xử lý', ignore: 'Bỏ qua', reopen: 'Mở lại',
});
/** Where answer reports are handled until "Câu cần kiểm" (G09-T36) exists. */
export const REVIEW_QUEUE_HREF = '/admin/feedback';

/** @typedef {'claim' | 'resolve' | 'ignore' | 'reopen'} IncidentAction */

const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

/**
 * `{ source, origin, level, status, sort, window, page }` from the query string; unknown values fall back.
 * @returns {{ source: string | null, origin: string | null, level: string | null, status: string, sort: string, window: string, page: number }}
 */
export function parseInboxQuery(search = '') {
  const q = new URLSearchParams(String(search || '').replace(/^\?/, ''));
  const page = Number.parseInt(q.get('page') || '1', 10);
  return {
    source: pick(q.get('source'), SOURCES, null),
    origin: pick(q.get('origin'), ORIGINS, null),
    level: pick(q.get('level'), LEVELS, null),
    status: pick(q.get('status'), STATUSES, 'open'),
    sort: pick(q.get('sort'), SORTS, 'learners'),
    window: pick(q.get('window'), WINDOWS, 'all'),
    page: Number.isFinite(page) && page >= 1 ? page : 1,
  };
}

/**
 * The query string for a state; defaults are left out so the plain URL stays plain.
 * @param {{ source?: string | null, origin?: string | null, level?: string | null, status?: string, sort?: string, window?: string, page?: number }} [state]
 */
export function inboxQueryString({ source = null, origin = null, level = null, status = 'open', sort = 'learners', window = 'all', page = 1 } = {}) {
  const q = new URLSearchParams();
  if (source) q.set('source', source);
  if (origin) q.set('origin', origin);
  if (level) q.set('level', level);
  if (status !== 'open') q.set('status', status);
  if (sort !== 'learners') q.set('sort', sort);
  if (window !== 'all') q.set('window', window);
  if (page > 1) q.set('page', String(page));
  const text = q.toString();
  return text ? `?${text}` : '';
}

/** Normalize a release SHA; invalid/missing returns null. */
export function normalizeReleaseSha(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toLowerCase();
  return RELEASE_SHA_RE.test(cleaned) ? cleaned : null;
}

/**
 * The API query of a state (`/admin/incidents/groups?…`).
 * @param {{ source?: string | null, origin?: string | null, level?: string | null, status: string, sort: string, window?: string, page: number }} state
 * @param {string | null} [webRelease]
 */
export function groupsApiQuery(state, webRelease = null) {
  const q = new URLSearchParams({ status: state.status, sort: state.sort, page: String(state.page) });
  if (state.source) q.set('source', state.source);
  if (state.origin) q.set('origin', state.origin);
  if (state.level) q.set('level', state.level);
  if (state.window && state.window !== 'all') q.set('window', state.window);
  const webSha = normalizeReleaseSha(webRelease);
  if (webSha) q.set('web_release', webSha);
  return q;
}

export function formatMaybeAtLeast(value, isAtLeast = false) {
  if (!Number.isInteger(value)) return '—';
  return isAtLeast ? `ít nhất ${formatCount(value)}` : formatCount(value);
}

export function releaseBadgeFor(onCurrentRelease) {
  if (typeof onCurrentRelease !== 'number' || !Number.isInteger(onCurrentRelease)) return null;
  if (onCurrentRelease > 0) return { tone: 'current', text: 'Có trên bản hiện tại' };
  if (onCurrentRelease === 0) return { tone: 'old', text: 'Chưa thấy trên bản hiện tại' };
  return null;
}

export function groupHref(group) {
  return `/admin/incidents/${group.source}/${group.fingerprint}`;
}

/** FR-072: a learner's name always links to their profile. */
export function learnerHref(ref) {
  return `/admin/learners/${encodeURIComponent(ref)}`;
}

const VN_TIME = { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false };

/** "16/11 09:58" in Vietnam time; "—" when unknown. */
export function formatWhen(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('vi-VN', VN_TIME).formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.day}/${parts.month} ${parts.hour}:${parts.minute}`;
}

export function formatCount(value) {
  return Number.isInteger(value) ? value.toLocaleString('vi-VN') : '—';
}

/** Bulk refs carry what the page showed (G09-T07 conflict check). */
export function bulkRefs(groups) {
  return groups.map((g) => ({
    source: g.source, fingerprint: g.fingerprint, expected_count: g.count,
    ...(g.last_at ? { expected_last_at: g.last_at } : {}),
  }));
}

/** FR-071: the confirm box names the number of groups and of records. */
export function confirmText(action, groups) {
  const records = groups.reduce((n, g) => n + (Number.isInteger(g.count) ? g.count : 0), 0);
  const what = `${groups.length.toLocaleString('vi-VN')} nhóm (${records.toLocaleString('vi-VN')} lần ghi nhận)`;
  if (action === 'resolve') return `Chuyển ${what} sang Đã xử lý.`;
  if (action === 'ignore') return `Chuyển ${what} sang Bỏ qua.`;
  if (action === 'claim') return `Nhận xử lý ${what}.`;
  return `Mở lại ${what}.`;
}

/**
 * Only closing can be undone (reopen); "Nhận xử lý" has no way back in the API.
 * @returns {IncidentAction | null}
 */
export function undoActionFor(action) {
  return action === 'resolve' || action === 'ignore' ? 'reopen' : null;
}

/**
 * The actions a group in `status` offers on its detail page.
 * @returns {IncidentAction[]}
 */
export function actionsFor(status) {
  if (status === 'new') return ['claim', 'resolve', 'ignore'];
  if (status === 'in_review') return ['resolve', 'ignore'];
  return ['reopen'];
}

/** Plain words for the result of a bulk call. */
export function bulkResultText(action, out, options = {}) {
  const fromRetry = Boolean(options?.fromRetry);
  const changed = out?.changed ?? 0;
  const conflicts = Array.isArray(out?.conflicts) ? out.conflicts : [];
  const dismissFailed = Array.isArray(out?.dismiss_failed) ? out.dismiss_failed : [];
  const warnings = Array.isArray(out?.warnings) ? out.warnings.filter((w) => typeof w === 'string' && w.trim()) : [];
  const parts = [`${ACTION_LABEL[action]}: ${changed.toLocaleString('vi-VN')} nhóm.`];
  const moved = conflicts.filter((c) => c.code === 'count_changed').length;
  const gone = conflicts.filter((c) => c.code === 'not_found').length;
  const failed = conflicts.filter((c) => c.code === 'write_failed').length;
  const refused = conflicts.filter((c) => c.code === 'refused').length;
  if (moved) parts.push(`${moved} nhóm có ghi nhận mới nên chưa đổi; tải lại để xem.`);
  if (gone) parts.push(`${gone} nhóm không còn.`);
  if (failed) parts.push(`${failed} nhóm chưa ghi được; thử lại sau ít phút.`);
  if (refused) parts.push(`${refused} nhóm chưa đổi: đã có ghi nhận mới hoặc không còn; tải lại để xem.`);
  if (dismissFailed.length) parts.push('Một số dòng lỗi cũ chưa được đánh dấu.');
  else if (fromRetry && conflicts.length === 0) parts.push('Đã đánh dấu nốt các dòng còn lại.');
  for (const warning of warnings) parts.push(warning.trim());
  return parts.join(' ');
}

/** Groups whose old rows failed to be marked during close; retry sends no note. */
export function retryDismissGroups(action, groups, dismissFailed) {
  if (action !== 'resolve' && action !== 'ignore') return [];
  const failed = new Set(Array.isArray(dismissFailed) ? dismissFailed : []);
  if (!failed.size) return [];
  return (Array.isArray(groups) ? groups : []).filter(
    (g) => (g.source === 'errors' || g.source === 'feedback') && failed.has(g.fingerprint),
  );
}
