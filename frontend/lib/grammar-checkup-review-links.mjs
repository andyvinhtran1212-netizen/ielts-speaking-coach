import { fixLink } from './fix-link-model.mjs';

/**
 * Canonical Grammar Wiki targets for MASTER30 lessons (`M30-B01`..`M30-B30`).
 * Every category/slug pair corresponds to a published article under `backend/content/`.
 */
export const MASTER30_LESSON_ARTICLES = Object.freeze({
  B01: Object.freeze({ category: 'sentence-structures', slug: 'simple-sentence', title: 'Simple Sentence (Câu đơn)' }),
  B03: Object.freeze({ category: 'parts-of-speech', slug: 'nouns', title: 'Nouns — Danh từ' }),
  B04: Object.freeze({ category: 'foundations', slug: 'articles', title: 'Articles — Mạo từ a, an, the' }),
  B05: Object.freeze({ category: 'parts-of-speech', slug: 'determiners-overview', title: 'Determiners — Tổng quan từ hạn định' }),
  B06: Object.freeze({ category: 'modifiers', slug: 'adjectives', title: 'Adjectives — Tính từ' }),
  B08: Object.freeze({ category: 'modifiers', slug: 'adverbs', title: 'Adverbs — Trạng từ' }),
  B09: Object.freeze({ category: 'grammar-for-meaning', slug: 'comparison', title: 'Comparatives & Superlatives — So sánh hơn và so sánh nhất' }),
  B10: Object.freeze({ category: 'parts-of-speech', slug: 'prepositions', title: 'Prepositions — Giới từ' }),
  B11: Object.freeze({ category: 'grammar-for-meaning', slug: 'grammatical-collocations', title: 'Grammatical Collocations — Cụm ngữ pháp cố định' }),
  B12: Object.freeze({ category: 'parts-of-speech', slug: 'verbs', title: 'Verbs — Động từ' }),
  B13: Object.freeze({ category: 'tenses', slug: 'present-simple', title: 'Present Simple — Thì Hiện tại đơn' }),
  B14: Object.freeze({ category: 'tenses', slug: 'present-perfect', title: 'Present Perfect' }),
  B15: Object.freeze({ category: 'tenses', slug: 'future-forms', title: 'Future Forms — Nói về tương lai với will, be going to, Present Continuous' }),
  B16: Object.freeze({ category: 'error-clinic', slug: 'subject-verb-agreement', title: 'Subject-Verb Agreement — Sự hoà hợp giữa Chủ ngữ và Động từ' }),
  B17: Object.freeze({ category: 'sentence-structures', slug: 'passive-voice', title: 'Passive Voice — Câu bị động' }),
  B19: Object.freeze({ category: 'verb-patterns', slug: 'modal-verbs', title: 'Modal Verbs — Động từ khuyết thiếu' }),
  B20: Object.freeze({ category: 'grammar-for-meaning', slug: 'academic-hedging', title: 'Academic Hedging — Diễn đạt thận trọng trong học thuật' }),
  B21: Object.freeze({ category: 'grammar-for-meaning', slug: 'conditionals', title: 'Conditionals — Câu điều kiện' }),
  B22: Object.freeze({ category: 'modifiers', slug: 'participial-adjectives', title: 'Participial Adjectives — Tính từ đuôi -ed và -ing' }),
  B23: Object.freeze({ category: 'verb-patterns', slug: 'gerund-vs-infinitive', title: 'Gerund vs. Infinitive — Khi nào dùng V-ing, khi nào dùng to V' }),
  B24: Object.freeze({ category: 'sentence-structures', slug: 'compound-sentence', title: 'Compound Sentence — Câu ghép' }),
  B25: Object.freeze({ category: 'sentence-structures', slug: 'reported-speech', title: 'Reported Speech — Câu tường thuật' }),
  B26: Object.freeze({ category: 'sentence-structures', slug: 'relative-clauses', title: 'Relative Clauses — Mệnh đề quan hệ' }),
  B27: Object.freeze({ category: 'grammar-for-reading', slug: 'reduced-relative-clauses', title: 'Reduced Relative Clauses — Mệnh đề quan hệ rút gọn' }),
  B28: Object.freeze({ category: 'sentence-structures', slug: 'cleft-sentences', title: 'Cleft Sentences — Câu chẻ' }),
  B29: Object.freeze({ category: 'grammar-for-writing', slug: 'cohesion-devices-in-writing', title: 'Cohesion Devices — Liên kết câu và đoạn trong bài viết' }),
  B30: Object.freeze({ category: 'grammar-for-writing', slug: 'task1-trend-grammar', title: 'Task 1 Trend Grammar — Ngữ pháp mô tả xu hướng trong Writing Task 1' }),
});

/** Normalize lesson references such as `B4`, `B04`, or `M30-B04` to `B04`. */
export function normalizeMaster30LessonCode(raw) {
  const token = String(raw || '').trim().toUpperCase();
  const match = /^(?:M30-)?B0*([1-9][0-9]*)$/.exec(token);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isInteger(num) || num < 1 || num > 30) return null;
  return `B${String(num).padStart(2, '0')}`;
}

export function articleForMaster30Lesson(raw) {
  const code = normalizeMaster30LessonCode(raw);
  if (!code || !Object.hasOwn(MASTER30_LESSON_ARTICLES, code)) return null;
  const entry = MASTER30_LESSON_ARTICLES[code];
  return {
    code,
    href: `/grammar/${entry.category}/${entry.slug}`,
    title: entry.title,
  };
}

/**
 * @typedef {{ code: string; href: string; title: string }} Master30Article
 * @typedef {{ raw: string; code: string | null; article: Master30Article | null }} ReviewLessonLink
 * @typedef {{ href: string; label: string; matched: boolean }} WikiTarget
 *
 * Resolve clickable lesson tags, primary Grammar Wiki CTA, and quiz CTA for a
 * Grammar Check-up remediation route (`/course/grammar-checkup/review/[routeId]`).
 * @param {{ lesson_sources?: string | null; attribute_id?: string | null; title?: string | null } | null | undefined} priority
 * @returns {{ lessons: ReviewLessonLink[]; primaryWiki: WikiTarget; quiz: { href: string; label: string } }}
 */
export function resolveReviewRouteDestinations(priority) {
  const rawSources = typeof priority?.lesson_sources === 'string' ? priority.lesson_sources : '';
  const lessons = rawSources
    .split(/[,;]/)
    .map((value) => value.trim())
    .filter(Boolean)
    .map((raw) => ({
      raw,
      code: normalizeMaster30LessonCode(raw),
      article: articleForMaster30Lesson(raw),
    }));

  const firstMapped = lessons.find((item) => item.article !== null)?.article || null;
  let primaryWiki = null;
  if (firstMapped) {
    primaryWiki = {
      href: firstMapped.href,
      label: `Ôn bài: ${firstMapped.title}`,
      matched: true,
    };
  } else {
    const fixed = fixLink({ code: priority?.attribute_id, title: priority?.title });
    const title = typeof priority?.title === 'string' ? priority.title.trim() : '';
    if (fixed?.href) {
      primaryWiki = { href: fixed.href, label: fixed.label, matched: true };
    } else if (title) {
      primaryWiki = {
        href: `/grammar/search?q=${encodeURIComponent(title)}`,
        label: 'Tìm bài trong Grammar Wiki',
        matched: false,
      };
    } else {
      primaryWiki = { href: '/grammar', label: 'Mở Grammar Wiki', matched: false };
    }
  }

  return {
    lessons,
    primaryWiki,
    quiz: { href: '/grammar/exercises', label: 'Luyện quiz ngữ pháp' },
  };
}

/**
 * Resolve the report-level Grammar Wiki CTA from prioritized routes.
 * @param {Array<{ lesson_sources?: string | null; attribute_id?: string | null; title?: string | null }> | null | undefined} priorities
 * @returns {{ href: string; label: string }}
 */
export function primaryReportWikiTarget(priorities) {
  const list = Array.isArray(priorities) ? priorities : [];
  for (const priority of list) {
    const { primaryWiki } = resolveReviewRouteDestinations(priority);
    if (primaryWiki?.href && primaryWiki.href !== '/grammar') {
      return {
        href: primaryWiki.href,
        label: primaryWiki.matched ? primaryWiki.label : 'Tìm bài trong Grammar Wiki',
      };
    }
  }
  return { href: '/grammar', label: 'Mở Grammar Wiki' };
}
