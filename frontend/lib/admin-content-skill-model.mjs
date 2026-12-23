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

export const CONTENT_VIEW_TABS = Object.freeze([
  { id: 'active', label: 'Đang dùng' },
  { id: 'draft', label: 'Nháp' },
  { id: 'published', label: 'Đã đăng' },
  { id: 'archived', label: 'Đã cất' },
  { id: 'copies', label: 'Bản sao kỳ thi' },
  { id: 'all', label: 'Tất cả' },
]);

const CONTENT_VIEW_TAB_IDS = new Set(CONTENT_VIEW_TABS.map((tab) => tab.id));

/** @param {string | null | undefined} raw */
export function normalizeContentViewTab(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return CONTENT_VIEW_TAB_IDS.has(value) ? value : 'active';
}

/**
 * Maps a 6-tab inventory view (`726 PR B`) to canonical query parameters for
 * `/admin/reading/content` and `/admin/listening/tests`.
 * @param {'active' | 'draft' | 'published' | 'archived' | 'copies' | 'all'} view
 * @returns {Record<string, string>}
 */
export function contentViewApiParams(view) {
  switch (normalizeContentViewTab(view)) {
    case 'draft':
      return { status: 'draft', include_exam_copies: 'false' };
    case 'published':
      return { status: 'published', include_exam_copies: 'false' };
    case 'archived':
      return { status: 'archived', include_exam_copies: 'false' };
    case 'copies':
      return { include_exam_copies: 'true', exam_copies_only: 'true' };
    case 'all':
      return { include_exam_copies: 'true' };
    case 'active':
    default:
      return { status: 'active', include_exam_copies: 'false' };
  }
}

const PRESERVED_INVENTORY_QUERY_KEYS = Object.freeze({
  listening: ['type', 'status', 'test_type', 'search', 'page'],
  reading: ['library', 'status', 'identity', 'page'],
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
