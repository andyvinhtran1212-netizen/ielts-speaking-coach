// Select the next curated vocabulary unit after completing or viewing a unit
// (`K-D52-S053`). Never throws on partial/malformed API payloads.

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeUnitCandidate(raw, recommendationId = '') {
  if (!raw || typeof raw !== 'object') return null;
  const slug = cleanText(raw.unit_slug);
  if (!slug) return null;
  const title = cleanText(raw.title_vi) || cleanText(raw.display_headword) || slug;
  const recId = cleanText(recommendationId);
  return recId
    ? { unit_slug: slug, label: title, recommendation_id: recId }
    : { unit_slug: slug, label: title };
}

/**
 * @typedef {{ unit_slug: string; label: string; recommendation_id?: string }} NextCuratedUnit
 *
 * Build the route path for a next curated vocabulary unit, preserving any
 * `recommendation` query parameter so opening telemetry tracks queued clicks.
 *
 * @param {NextCuratedUnit} unit
 * @returns {string}
 */
export function nextCuratedUnitHref(unit) {
  const base = `/vocabulary/learn/${encodeURIComponent(unit.unit_slug)}`;
  const recId = cleanText(unit?.recommendation_id);
  return recId ? `${base}?recommendation=${encodeURIComponent(recId)}` : base;
}

/**
 * Pick the next curated vocabulary unit after `currentSlug`:
 * 1. Next unit in sequence inside any pathway that contains `currentSlug`.
 * 2. Otherwise first queued unit from `today.recommendations`, `today.due`, or `today.discover`.
 *
 * @param {string} currentSlug
 * @param {{ pathways?: unknown[]; today?: Record<string, unknown> }} [sources]
 * @returns {NextCuratedUnit | null}
 */
export function pickNextCuratedUnit(currentSlug, { pathways = [], today = {} } = {}) {
  const current = cleanText(currentSlug);
  const safePathways = Array.isArray(pathways) ? pathways : [];

  for (const pathway of safePathways) {
    const rawUnits = Array.isArray(pathway?.units) ? pathway.units : [];
    const ordered = rawUnits
      .map((entry, index) => ({
        sequence: typeof entry?.sequence === 'number' && Number.isFinite(entry.sequence) ? entry.sequence : index,
        index,
        unit: normalizeUnitCandidate(entry?.unit ?? entry),
      }))
      .filter((item) => item.unit !== null)
      .sort((a, b) => a.sequence - b.sequence || a.index - b.index);

    const currentIdx = ordered.findIndex((item) => item.unit.unit_slug === current);
    if (currentIdx !== -1) {
      for (let idx = currentIdx + 1; idx < ordered.length; idx += 1) {
        if (ordered[idx].unit.unit_slug !== current) return ordered[idx].unit;
      }
    }
  }

  const safeToday = today && typeof today === 'object' ? today : {};
  const todayCandidates = [
    ...(Array.isArray(safeToday.recommendations)
      ? safeToday.recommendations.map((item) => ({
        raw: item?.unit,
        recommendationId: item && typeof item === 'object' ? item.id : '',
      }))
      : []),
    ...(Array.isArray(safeToday.due)
      ? safeToday.due.map((item) => ({ raw: item?.unit, recommendationId: '' }))
      : []),
    ...(Array.isArray(safeToday.discover)
      ? safeToday.discover.map((item) => ({ raw: item, recommendationId: '' }))
      : []),
  ];

  for (const { raw, recommendationId } of todayCandidates) {
    const candidate = normalizeUnitCandidate(raw, recommendationId);
    if (candidate && candidate.unit_slug !== current) return candidate;
  }

  return null;
}
