// Vietnamese learner-facing labels for Grammar Check-up, assigned Grammar
// lessons, and Vocab Curated routes (K-D52-S076). Never leak internal enum
// keys, attribute codes, or database identifiers directly into learner UI.

const VOCAB_DIMENSION_LABELS = {
  meaning_recall: 'Nhớ nghĩa',
  usage_control: 'Dùng đúng ngữ cảnh',
  productive_transfer: 'Vận dụng tự đặt câu',
};

const VOCAB_DIMENSION_REVIEW_REASONS = {
  meaning_recall: 'Ôn lại phần nhớ nghĩa để tránh quên.',
  usage_control: 'Ôn lại cách dùng đúng ngữ cảnh để tránh quên.',
  productive_transfer: 'Ôn lại phần vận dụng đặt câu để tránh quên.',
};

const VOCAB_MASTERY_STATE_LABELS = {
  not_started: 'Chưa bắt đầu',
  acquiring: 'Đang làm quen',
  controlled: 'Đã hiểu cách dùng',
  transfer_ready: 'Sẵn sàng vận dụng',
  retained: 'Đã nhớ vững',
  needs_refresh: 'Cần ôn lại',
};

export function vocabDimensionLabel(dimension) {
  const key = typeof dimension === 'string' ? dimension.trim() : '';
  return VOCAB_DIMENSION_LABELS[key] || 'Luyện tập';
}

export function vocabDimensionReviewReason(dimension) {
  const key = typeof dimension === 'string' ? dimension.trim() : '';
  return VOCAB_DIMENSION_REVIEW_REASONS[key] || 'Ôn lại kiến thức để tránh quên.';
}

export function vocabMasteryStateLabel(state) {
  const key = typeof state === 'string' ? state.trim() : '';
  return VOCAB_MASTERY_STATE_LABELS[key] || 'Đang ghi nhận';
}

export function grammarLessonLabel(source) {
  const raw = typeof source === 'string' ? source.trim() : '';
  if (!raw) return 'Bài học ngữ pháp';
  const match = /(?:^|-)B0*(\d+)$/i.exec(raw);
  if (match) return `Bài ${Number(match[1])}`;
  if (/^\d+$/.test(raw)) return `Bài ${Number(raw)}`;
  return 'Bài học ngữ pháp';
}

export function formatGrammarLessonList(lessonSources) {
  if (typeof lessonSources !== 'string') return [];
  return lessonSources
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map(grammarLessonLabel);
}

export function grammarLessonSourcesText(lessonSources) {
  const labels = formatGrammarLessonList(lessonSources);
  return labels.length ? `Bài học gợi ý: ${labels.join(', ')}` : '';
}

export function grammarQuestionFormatLabel(question) {
  if (!question || typeof question !== 'object') return 'Câu hỏi';
  const code = typeof question.format_code === 'string' ? question.format_code.trim() : '';
  if (question.type === 'writing' || /^E[123]$/i.test(code)) {
    return question.supplementary ? 'Viết câu bổ sung' : 'Viết câu';
  }
  return 'Trắc nghiệm';
}

/** @type {('again' | 'hard' | 'good' | 'easy')[]} */
export const SRS_RATINGS = ['again', 'hard', 'good', 'easy'];

/** @type {Record<'again' | 'hard' | 'good' | 'easy', string>} */
export const SRS_RATING_LABELS = {
  again: 'Chưa nhớ',
  hard: 'Khó nhớ',
  good: 'Nhớ',
  easy: 'Rất dễ',
};

export function srsRatingLabel(rating) {
  const key = typeof rating === 'string' ? rating.trim() : '';
  return Object.hasOwn(SRS_RATING_LABELS, key) ? SRS_RATING_LABELS[key] : 'Chưa đánh giá';
}
