export const DUE_YEAR_MIN = 2020;
export const DUE_YEAR_MAX_OFFSET = 5;
export const SHORT_YEAR_ERROR = 'Năm của ngày này chưa đúng. Hãy nhập đủ bốn chữ số, ví dụ 2026.';

/** Current calendar year in Vietnam (Asia/Ho_Chi_Minh), independent of browser timezone. */
export function currentVietnamYear(now: Date = new Date()): number {
  const formatted = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
  }).format(now);
  const year = Number.parseInt(formatted, 10);
  return Number.isFinite(year) ? year : now.getUTCFullYear();
}

/**
 * Validate the year of a user-entered ISO date or datetime-local string on submit.
 * Returns SHORT_YEAR_ERROR when the year is outside [2020, currentVietnamYear + maxOffset],
 * or null when empty, non-ISO (handled by format validation), or in range.
 */
export function checkDueDateYear(
  value: string | null | undefined,
  now: Date = new Date(),
  maxOffset: number = DUE_YEAR_MAX_OFFSET,
): string | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const match = raw.match(/^(\d+)-\d{2}-\d{2}(?:[T\s].*)?$/);
  if (!match) return null;
  const year = Number.parseInt(match[1], 10);
  if (!Number.isFinite(year)) return null;
  const maxYear = currentVietnamYear(now) + maxOffset;
  if (year < DUE_YEAR_MIN || year > maxYear) return SHORT_YEAR_ERROR;
  return null;
}
