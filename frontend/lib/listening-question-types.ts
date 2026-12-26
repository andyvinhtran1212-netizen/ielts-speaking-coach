/**
 * LIS-QTYPE-WEAK-1: Vietnamese names for the question types of the
 * `by_question_type` block of GET /api/listening/analytics, and the practice
 * link for a type that has a drill group on /listening/skills.
 *
 * The backend folds alias codes into one type and decides which type has a
 * drill (`practice_skill`); this module only names and links.
 */

const QUESTION_TYPE_LABELS: Record<string, string> = {
  form_completion: 'Điền form',
  notes_completion: 'Điền ghi chú',
  table_completion: 'Điền bảng',
  flow_chart_completion: 'Sơ đồ quy trình',
  sentence_completion: 'Hoàn thành câu',
  summary_completion: 'Hoàn thành đoạn tóm tắt',
  short_answer: 'Trả lời ngắn',
  mcq_3option: 'Trắc nghiệm (1 đáp án)',
  mcq_multi: 'Trắc nghiệm (chọn nhiều)',
  matching: 'Nối thông tin',
  plan_label: 'Bản đồ / sơ đồ',
  dictation_gap_fill: 'Điền từ vào chỗ trống',
  multi_gap_completion: 'Điền nhiều chỗ trống',
  keep_change: 'Giữ hay sửa',
};

/** Same 11 keys as the skill groups of /listening/skills. */
const DRILL_SKILL_KEYS = new Set([
  'form', 'note', 'table', 'flowchart', 'sentence', 'summary',
  'short_answer', 'mcq', 'mcq_multi', 'matching', 'map',
]);

/** A label for any type code. An unknown code is shown tidied, never hidden. */
export function listeningQuestionTypeLabel(code: string): string {
  const key = code.trim();
  if (Object.prototype.hasOwnProperty.call(QUESTION_TYPE_LABELS, key)) {
    return QUESTION_TYPE_LABELS[key];
  }
  const words = key.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!words) return 'Dạng khác';
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** `/listening/skills?skill=<key>` for a known drill group, otherwise null. */
export function listeningSkillPracticeHref(skill: unknown): string | null {
  if (typeof skill !== 'string' || !DRILL_SKILL_KEYS.has(skill)) return null;
  return `/listening/skills?skill=${encodeURIComponent(skill)}`;
}
