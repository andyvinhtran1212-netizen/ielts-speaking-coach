/** Default debounce delay (ms) for `/admin/students?search=` picker lookups. */
export const STUDENT_SEARCH_DEBOUNCE_MS = 250;

/** Max `search` query length allowed by `GET /admin/students` (`Query(max_length=128)`). */
export const STUDENT_SEARCH_MAX_LENGTH = 128;

/** Max rows requested per picker query (`GET /admin/students`, `le=200`). */
export const STUDENT_SEARCH_LIMIT = 200;

/**
 * Build the canonical `GET /admin/students` path for picker search.
 * Preserves the exact `/admin/students?limit=200` path when search is blank.
 *
 * @param {string | null | undefined} [search]
 * @param {number} [limit]
 * @returns {string}
 */
export function adminStudentsSearchPath(search = '', limit = STUDENT_SEARCH_LIMIT) {
  const safeLimit = Number.isInteger(limit) && limit >= 1 && limit <= STUDENT_SEARCH_LIMIT
    ? limit
    : STUDENT_SEARCH_LIMIT;
  const trimmed = typeof search === 'string' ? search.trim().slice(0, STUDENT_SEARCH_MAX_LENGTH) : '';
  return trimmed
    ? `/admin/students?limit=${safeLimit}&search=${encodeURIComponent(trimmed)}`
    : `/admin/students?limit=${safeLimit}`;
}

/**
 * Preserve the currently selected option in picker results when search filters
 * narrow the returned list, without duplicating its `id`.
 *
 * @template {{ id: string }} T
 * @param {T[]} rows
 * @param {T | null | undefined} selected
 * @returns {T[]}
 */
export function mergeSelectedStudentOption(rows, selected) {
  if (!selected || !selected.id) return rows;
  return rows.some((row) => row.id === selected.id) ? rows : [selected, ...rows];
}
