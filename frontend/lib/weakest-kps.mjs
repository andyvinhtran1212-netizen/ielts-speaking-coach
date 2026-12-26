/**
 * Return a sorted copy of knowledge-point items ordered from weakest to strongest.
 *
 * - Sorted by ascending numeric finite ``score`` (most negative first).
 * - Non-finite or missing ``score`` values (null, undefined, NaN, +/-Infinity,
 *   non-numbers) are ranked last.
 * - Ties on ``score`` break by descending finite ``evidence_count`` (missing or
 *   non-finite values count as ``0``).
 * - When ``n`` is omitted, returns the full sorted copy without truncating.
 * - Never mutates ``items``.
 *
 * @template {{ score?: number | null, evidence_count?: number | null }} T
 * @param {readonly T[]} items
 * @param {number} [n]
 * @returns {T[]}
 */
export function weakestKps(items, n) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const copy = items.slice();
  copy.sort((a, b) => {
    const sa = typeof a?.score === 'number' && Number.isFinite(a.score) ? a.score : null;
    const sb = typeof b?.score === 'number' && Number.isFinite(b.score) ? b.score : null;
    if (sa === null && sb !== null) return 1;
    if (sa !== null && sb === null) return -1;
    if (sa !== null && sb !== null && sa !== sb) return sa - sb;
    const ea = typeof a?.evidence_count === 'number' && Number.isFinite(a.evidence_count) ? a.evidence_count : 0;
    const eb = typeof b?.evidence_count === 'number' && Number.isFinite(b.evidence_count) ? b.evidence_count : 0;
    return eb - ea;
  });
  return typeof n === 'number' && Number.isFinite(n)
    ? copy.slice(0, Math.max(0, Math.trunc(n)))
    : copy;
}
