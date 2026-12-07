/** @typedef {'vocab' | 'grammar' | 'course' | 'mixed'} QuizProgressArea */

/**
 * Pure display copy & navigation mapping for `/quiz/progress` keyed by `skill_area`.
 * Never alters API query parameters, bank selection, or grading state.
 */

/**
 * @param {string | null | undefined} skill
 * @param {Array<{ skill_area?: string | null }> | null | undefined} [banks]
 * @param {Array<{ skill_area?: string | null }> | null | undefined} [items]
 * @returns {QuizProgressArea}
 */
export function resolveQuizProgressSkillArea(skill, banks = null, items = null) {
  const normalized = typeof skill === 'string' ? skill.trim().toLowerCase() : '';
  if (normalized === 'vocab' || normalized === 'grammar' || normalized === 'course') {
    return normalized;
  }
  const seen = new Set();
  for (const row of [...(banks || []), ...(items || [])]) {
    const area = typeof row?.skill_area === 'string' ? row.skill_area.trim().toLowerCase() : '';
    if (area) seen.add(area);
  }
  if (seen.size === 1) {
    const [only] = seen;
    if (only === 'vocab' || only === 'grammar' || only === 'course') return only;
  }
  return 'mixed';
}

/** @param {string | null | undefined} skill */
export function quizProgressChromeTab(skill) {
  const normalized = typeof skill === 'string' ? skill.trim().toLowerCase() : '';
  if (normalized === 'grammar') return 'grammar';
  if (normalized === 'course') return 'class';
  return 'vocabulary';
}

const COPY_BY_AREA = Object.freeze({
  vocab: Object.freeze({
    area: 'vocab',
    chromeActive: 'vocabulary',
    backHref: '/vocabulary/practice',
    backLabel: 'Luyện tập',
    heroTitle: 'Học đúng phần bạn còn thiếu',
    heroSub: 'Theo dõi nhịp luyện, quay lại câu còn sai và nhìn rõ những gì đã thực sự ghi nhớ.',
    masteredLabel: 'Từ đã thuộc',
    masteredUnit: 'từ',
    masteredPrefix: 'Đã thuộc',
    masteredColumn: 'Đã thuộc',
    mistakesHint: 'Mở từng từ để xem đáp án',
    practiceHref: '/vocabulary/practice',
    practiceLabel: 'Chọn bài luyện',
  }),
  grammar: Object.freeze({
    area: 'grammar',
    chromeActive: 'grammar',
    backHref: '/grammar',
    backLabel: 'Grammar',
    heroTitle: 'Học đúng chủ điểm bạn còn thiếu',
    heroSub: 'Theo dõi nhịp luyện ngữ pháp, quay lại câu còn sai và nhìn rõ những gì đã nắm vững.',
    masteredLabel: 'Câu đã nắm',
    masteredUnit: 'câu',
    masteredPrefix: 'Đã nắm',
    masteredColumn: 'Đã nắm',
    mistakesHint: 'Mở từng câu để xem đáp án',
    practiceHref: '/grammar/exercises',
    practiceLabel: 'Chọn bài luyện Grammar',
  }),
  course: Object.freeze({
    area: 'course',
    chromeActive: 'class',
    backHref: '/course/assigned',
    backLabel: 'Lớp học',
    heroTitle: 'Học đúng phần bạn còn thiếu',
    heroSub: 'Theo dõi nhịp luyện, quay lại câu còn sai và nhìn rõ những gì đã nắm vững.',
    masteredLabel: 'Câu đã nắm',
    masteredUnit: 'câu',
    masteredPrefix: 'Đã nắm',
    masteredColumn: 'Đã nắm',
    mistakesHint: 'Mở từng câu để xem đáp án',
    practiceHref: '/course/assigned',
    practiceLabel: 'Mở bài trong Lớp học',
  }),
  mixed: Object.freeze({
    area: 'mixed',
    chromeActive: 'vocabulary',
    backHref: '/vocabulary/practice',
    backLabel: 'Luyện tập',
    heroTitle: 'Học đúng phần bạn còn thiếu',
    heroSub: 'Theo dõi nhịp luyện, quay lại câu còn sai và nhìn rõ những gì đã thực sự ghi nhớ.',
    masteredLabel: 'Mục đã nắm',
    masteredUnit: 'mục',
    masteredPrefix: 'Đã nắm',
    masteredColumn: 'Đã nắm',
    mistakesHint: 'Mở từng mục để xem đáp án',
    practiceHref: '/vocabulary/practice',
    practiceLabel: 'Chọn bài luyện',
  }),
});

/** @param {QuizProgressArea} area */
export function quizProgressCopy(area) {
  return COPY_BY_AREA[area] || COPY_BY_AREA.mixed;
}

/**
 * @param {string | null | undefined} rowSkill
 * @param {ReturnType<typeof quizProgressCopy>} fallbackCopy
 */
export function quizProgressMasteredPrefix(rowSkill, fallbackCopy) {
  const normalized = typeof rowSkill === 'string' ? rowSkill.trim().toLowerCase() : '';
  if (normalized === 'vocab') return 'Đã thuộc';
  if (normalized === 'grammar' || normalized === 'course') return 'Đã nắm';
  return fallbackCopy.masteredPrefix;
}
