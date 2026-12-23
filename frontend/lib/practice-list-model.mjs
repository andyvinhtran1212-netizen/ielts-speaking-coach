// Pure helpers for the v2 practice lists (sheet DanhSachDe): filter, order and
// page rows, and read/write those choices on the URL so Back from a test, a
// reload or a shared link opens the same list.

export const PRACTICE_PAGE_SIZE = 10;

export const PRACTICE_STATUSES = Object.freeze([
  Object.freeze({ value: '', label: 'Tất cả' }),
  Object.freeze({ value: 'todo', label: 'Chưa làm' }),
  Object.freeze({ value: 'doing', label: 'Đang dở' }),
  Object.freeze({ value: 'done', label: 'Đã làm' }),
]);

const STATUS_VALUES = new Set(PRACTICE_STATUSES.map((status) => status.value));
const STATUS_ORDER = { doing: 0, todo: 1, done: 2 };

/** Lower case without Vietnamese marks, so "dia ly" finds "Địa lý". */
export function foldText(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim();
}

/** `value` when it is one of `allowed`, else ''. */
export function oneOf(value, allowed) {
  return typeof value === 'string' && allowed.includes(value) ? value : '';
}

export function readStatus(params) {
  const value = params.get('status') ?? '';
  return STATUS_VALUES.has(value) ? value : '';
}

export function readPage(params) {
  const value = params.get('page') ?? '';
  return /^[1-9]\d{0,4}$/.test(value) ? Number(value) : 1;
}

/**
 * The query string after `patch` (null or '' removes a key). Any change other
 * than the page itself goes back to page 1. Other parameters are kept.
 */
export function patchSearch(search, patch) {
  const params = new URLSearchParams(search || '');
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined || value === '') params.delete(key);
    else params.set(key, String(value));
  }
  if (!('page' in patch) || params.get('page') === '1') params.delete('page');
  const text = params.toString();
  return text ? `?${text}` : '';
}

/** An open attempt wins over earlier submissions: the next click continues it. */
export function attemptStatus({ resumable, submitted }) {
  if (resumable) return 'doing';
  return submitted ? 'done' : 'todo';
}

/**
 * `done` also lists a test that was submitted before and is open again, so a
 * learner never loses a finished test from "Đã làm" by reopening it.
 */
function matchesStatus(row, status) {
  if (!status) return true;
  if (status === 'done') return row.submitted === true;
  return row.status === status;
}

/** Filter, then order: open first, then not started, then done (stable). */
export function selectRows(rows, { status = '', query = '' } = {}) {
  const needle = foldText(query);
  return rows
    .filter((row) => matchesStatus(row, status)
      && (!needle || foldText(`${row.title} ${row.searchText ?? ''}`).includes(needle)))
    .map((row, index) => ({ row, index }))
    .sort((a, b) => (STATUS_ORDER[a.row.status] ?? 1) - (STATUS_ORDER[b.row.status] ?? 1) || a.index - b.index)
    .map(({ row }) => row);
}

/** One page of `rows`; a page past the end shows the last one. */
export function pageOf(rows, page, size = PRACTICE_PAGE_SIZE) {
  const totalPages = Math.max(1, Math.ceil(rows.length / size));
  const current = Math.min(Math.max(1, page), totalPages);
  return { page: current, totalPages, items: rows.slice((current - 1) * size, current * size) };
}
