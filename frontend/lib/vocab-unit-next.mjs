// Select the next curated vocabulary unit after completing or viewing a unit
// (`K-D52-S053`). Never throws on partial/malformed API payloads.

function cleanSlug(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeUnitCandidate(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const slug = cleanSlug(raw.unit_slug);
  if (!slug) return null;
  const title = typeof raw.title_vi === 'string' && raw.title_vi.trim()
    ? raw.title_vi.trim()
    : (typeof raw.display_headword === 'string' && raw.display_headword.trim() ? raw.display_headword.trim() : slug);
  return { unit_slug: slug, label: title };
}

/**
 * @typedef {{ unit_slug: string; label: string }} NextCuratedUnit
 *
 * Pick the next curated vocabulary unit after `currentSlug`:
 * 1. Next unit in sequence inside any pathway that contains `currentSlug`.
 * 2. Otherwise first queued unit from `today.recommendations`, `today.due`, or `today.discover`.
 *
 * @param {string} currentSlug
 * @param {{ pathways?: unknown[]; today?: Record<string, unknown> }} [sources]
 * @returns {NextCuratedUnit | null}
 */
export function pickNextCuratedUnit(currentSlug, { pathways = [], today = {} } = {}) {
  const current = cleanSlug(currentSlug);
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
    ...(Array.isArray(safeToday.recommendations) ? safeToday.recommendations.map((item) => item?.unit) : []),
    ...(Array.isArray(safeToday.due) ? safeToday.due.map((item) => item?.unit) : []),
    ...(Array.isArray(safeToday.discover) ? safeToday.discover : []),
  ];

  for (const raw of todayCandidates) {
    const candidate = normalizeUnitCandidate(raw);
    if (candidate && candidate.unit_slug !== current) return candidate;
  }

  return null;
}
