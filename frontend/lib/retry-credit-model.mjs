// RESULTSHEET-0065 FR-058: the credit line under "Làm lại". Pure.

/** Credits one retry uses, by kind of work (FR-058 units). */
export const RETRY_CREDIT_UNITS = Object.freeze({
  writing: 1,
  speaking_part2: 1,
  speaking_cluster: 1,
  speaking_full_test: 3,
  writing_full_test: 2,
});

function wholeCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * `units`: credits the retry uses (a positive whole number, e.g. `RETRY_CREDIT_UNITS.writing`).
 * `balance`: usable credits from G04, or `null`/missing when not measured (class
 * legacy code) or when the read failed. Either one unknown → no line, never a guess.
 * -> string | null
 */
export function retryCreditLine(units, balance) {
  const k = wholeCount(units);
  const left = wholeCount(balance);
  if (k == null || k < 1 || left == null) return null;
  return `Làm lại sẽ dùng ${k} lượt chấm AI. Bạn còn ${left} lượt, Writing và Speaking dùng chung.`;
}
