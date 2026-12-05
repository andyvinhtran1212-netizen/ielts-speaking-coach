// G09-T37 PR 1 (ADMINIA-0074 / FR-013): shared model for the 4-tab admin
// ContentSkillPage (`/admin/listening|reading|writing|speaking?tab=...`).

export const CONTENT_SKILL_TABS = Object.freeze([
  { id: 'items', label: 'Đề và bài' },
  { id: 'programs', label: 'Chương trình và bộ' },
  { id: 'batches', label: 'Lô nhập' },
  { id: 'review', label: 'Câu cần kiểm' },
]);

export const CONTENT_SKILLS = new Set(['listening', 'reading', 'writing', 'speaking']);

/** @param {string | null | undefined} raw */
export function normalizeContentSkillTab(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return CONTENT_SKILL_TABS.some((tab) => tab.id === value) ? value : 'items';
}

/** @param {'listening' | 'reading' | 'writing' | 'speaking'} skill @param {string | null | undefined} raw */
export function normalizeContentSubType(skill, raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (skill === 'listening') return value === 'tests' ? 'tests' : 'content';
  if (skill === 'writing') return value === 'tips' ? 'tips' : 'prompts';
  return null;
}

/**
 * Builds an embedded URL on `/admin/<skill>?tab=<tab>&...` preserving tab
 * and subtype without dropping query filters on reload or pagination.
 * @param {'listening' | 'reading' | 'writing' | 'speaking'} skill
 * @param {'items' | 'programs' | 'batches' | 'review'} tab
 * @param {Record<string, string | null | undefined>} [extras]
 */
export function contentSkillHref(skill, tab = 'items', extras = {}) {
  const params = new URLSearchParams();
  params.set('tab', normalizeContentSkillTab(tab));
  for (const [key, value] of Object.entries(extras)) {
    if (key === 'tab' || value == null || value === '') continue;
    params.set(key, String(value));
  }
  return `/admin/${skill}?${params.toString()}`;
}

/**
 * Rewrites a standalone child href (such as `/admin/writing/prompts?course=2`)
 * to live inside `/admin/<skill>?tab=items&...`.
 * @param {'listening' | 'reading' | 'writing' | 'speaking'} skill
 * @param {string} childHref
 * @param {Record<string, string | undefined>} [baseExtras]
 */
export function embedSkillHref(skill, childHref, baseExtras = {}) {
  const parsed = new URL(childHref, 'http://admin.local');
  const merged = { ...baseExtras };
  for (const [key, value] of parsed.searchParams.entries()) {
    if (value) merged[key] = value;
  }
  return contentSkillHref(skill, 'items', merged);
}

const PRESERVED_INVENTORY_QUERY_KEYS = Object.freeze({
  listening: ['type', 'status', 'test_type', 'search', 'page'],
  reading: ['library', 'page'],
  writing: ['type', 'task_type', 'difficulty', 'status', 'visibility', 'course', 'published', 'q'],
  speaking: ['part', 'q', 'topic'],
});

/**
 * Extracts recognized inventory filter parameters so switching top-level tabs
 * (e.g. Đề và bài -> Lô nhập -> Đề và bài) preserves active inventory filters.
 * @param {'listening' | 'reading' | 'writing' | 'speaking'} skill
 * @param {URLSearchParams | null | undefined} searchParams
 * @returns {Record<string, string>}
 */
export function preserveSkillQueryExtras(skill, searchParams) {
  const extras = {};
  if (!searchParams) return extras;
  const keys = PRESERVED_INVENTORY_QUERY_KEYS[skill] || [];
  for (const key of keys) {
    const value = searchParams.get(key);
    if (value) extras[key] = value;
  }
  return extras;
}
