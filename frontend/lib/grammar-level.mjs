/**
 * Does an article or exercise of this level belong under the chosen filter?
 * A joined level such as "beginner-intermediate" belongs to each part.
 *
 * @param {string | null | undefined} level level from the Wiki
 * @param {string} chosen filter value; empty means every level
 */
export function matchesLevel(level, chosen) {
  if (!chosen) return true;
  return (level || '').trim().toLowerCase().split('-').includes(chosen);
}
