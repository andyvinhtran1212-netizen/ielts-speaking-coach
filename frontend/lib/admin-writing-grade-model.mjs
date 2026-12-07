export const ADMIN_GRADE_SECTIONS = [
  { key: 'criteria', tab: 'tongquan', title: '🎯 4 tiêu chí IELTS', rows: 14 },
  { key: 'overview', tab: 'tongquan', title: '📊 Tổng quan', rows: 5, string: true },
  { key: 'trajectory', tab: 'tongquan', title: '📈 Diễn biến band', rows: 10 },
  { key: 'mistakes', tab: 'loi', title: '❌ Lỗi sai', rows: 16 },
  { key: 'recurring', tab: 'loi', title: '🔁 Lỗi lặp lại', rows: 10 },
  { key: 'lexical', tab: 'nangcao', title: '📚 Lexical', rows: 12 },
  { key: 'sentence-structure', tab: 'nangcao', title: '🏗 Cấu trúc câu', rows: 12 },
  { key: 'coherence', tab: 'nangcao', title: '🧩 Coherence', rows: 12 },
  { key: 'idea-development', tab: 'nangcao', title: '💡 Idea Development', rows: 12 },
  { key: 'counterargument', tab: 'nangcao', title: '⚖ Counterargument', rows: 10 },
  { key: 'improved', tab: 'baimau', title: '✨ Bài cải thiện', rows: 20, string: true },
  { key: 'ai-content', tab: 'baimau', title: '🤖 AI check', rows: 6, hint: 'Có thể xóa toàn bộ nội dung mục này và lưu bản nháp. Nếu để trống, mục này sẽ không hiển thị với học viên.' },
  { key: 'key-takeaways', tab: 'baimau', title: '🎓 Key takeaways', rows: 8 },
];

export const ADMIN_GRADE_TABS = [
  { key: 'tongquan', icon: '📊', label: 'Tổng quan' },
  { key: 'loi', icon: '❌', label: 'Nhận xét lỗi' },
  { key: 'nangcao', icon: '🔬', label: 'Phân tích nâng cao' },
  { key: 'baimau', icon: '📚', label: 'Bài mẫu tham khảo' },
];

export const REGRADE_LEVELS = [
  { value: 1, label: 'L1 — Ngữ pháp cơ bản (~B4–5.5)' },
  { value: 2, label: 'L2 — Liên kết / mạch lạc (~B5.5–6.5)' },
  { value: 3, label: 'L3 — Ý tưởng / lập luận (~B6.5–7.5)' },
  { value: 4, label: 'L4 — Từ vựng / cấu trúc câu (~B7.5–8.5)' },
  { value: 5, label: 'L5 — Khắt khe, tinh tế (~B9)' },
];

export function selectKeyedAdminState(state, requestKey) {
  return requestKey && state?.key === requestKey
    ? state.value
    : { phase: 'loading' };
}

export function parseAdminGradeDraft(raw, stringSection = false) {
  if (stringSection) return { ok: true, value: raw };
  if (!String(raw).trim()) return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (error) {
    return { ok: false, error: `JSON không hợp lệ: ${error.message}` };
  }
}

export function adminGradeActionState(status) {
  return {
    canSave: status === 'graded' || status === 'reviewed',
    canDeliver: status === 'reviewed',
    canRevoke: status === 'delivered',
  };
}

export function adminGradeTaskLabel(taskType) {
  return ({
    task1_academic: 'Task 1 (Academic)',
    task1_general: 'Task 1 (General)',
    task2: 'Task 2',
  })[taskType] || taskType || 'Task —';
}

export function adminGradeRequestKey(accountId, essayId) {
  return accountId ? `${accountId}:${essayId || '__missing__'}` : '';
}

export function readAdminGradeQueue(storageValue, essayId, expected) {
  if (!storageValue || !expected?.accountId || typeof expected?.contextKey !== 'string') return null;
  try {
    const queue = JSON.parse(storageValue);
    if (!queue || queue.accountId !== expected.accountId || queue.contextKey !== expected.contextKey ||
      !Array.isArray(queue.ids) || !queue.ids.length || queue.ids.length > 50 ||
      queue.ids.some((id) => typeof id !== 'string' || !id)) return null;
    const index = queue.ids.indexOf(essayId);
    if (index < 0) return null;
    return {
      nextId: index + 1 < queue.ids.length ? queue.ids[index + 1] : null,
      inQueue: true,
    };
  } catch {
    return null;
  }
}

export function classifyInstructorReview(review, adminId) {
  if (!review) return { kind: 'missing' };
  if (review.status === 'delivered') return { kind: 'delivered', review };
  if (['claimed', 'edited'].includes(review.status) && review.claimed_by === adminId) {
    return { kind: 'mine', review };
  }
  if (['claimed', 'edited'].includes(review.status)) return { kind: 'locked', review };
  return { kind: 'queued', review };
}

export const CRITERION_BAND_SLOTS = Object.freeze([
  ['mainCriterion', 'Task Response / Achievement'],
  ['coherenceCohesion', 'Coherence & Cohesion'],
  ['lexicalResource', 'Lexical Resource'],
  ['grammaticalRange', 'Grammatical Range'],
]);

function parseCriterionIntBand(raw) {
  if (raw === '' || raw == null || typeof raw === 'boolean') return null;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0 || num > 9) return null;
  return num;
}

export function extractCriterionBands(criteriaFeedback) {
  const out = {};
  const src = criteriaFeedback && typeof criteriaFeedback === 'object' ? criteriaFeedback : {};
  for (const [slot] of CRITERION_BAND_SLOTS) {
    const entry = src[slot];
    const parsed = entry && typeof entry === 'object' ? parseCriterionIntBand(entry.bandScore) : null;
    out[slot] = parsed == null ? '' : String(parsed);
  }
  return out;
}

export function computeIeltsOverallFromCriteria(criteriaFeedback) {
  if (!criteriaFeedback || typeof criteriaFeedback !== 'object') return null;
  let sum = 0;
  for (const [slot] of CRITERION_BAND_SLOTS) {
    const entry = criteriaFeedback[slot];
    const parsed = entry && typeof entry === 'object' ? parseCriterionIntBand(entry.bandScore) : null;
    if (parsed == null) return null;
    sum += parsed;
  }
  const mean = sum / CRITERION_BAND_SLOTS.length;
  return Math.max(0, Math.min(9, Math.floor(mean * 2 + 0.5 + 1e-9) / 2));
}

export function isBlindGradingIncomplete(detail, feedback) {
  return Boolean(detail?.blind_grading_active)
    && computeIeltsOverallFromCriteria(feedback?.criteriaFeedback) == null;
}

export function applyHumanCriterionBands(feedback, criterionBands) {
  const base = feedback && typeof feedback === 'object' ? { ...feedback } : {};
  const prevCriteria = base.criteriaFeedback && typeof base.criteriaFeedback === 'object'
    ? { ...base.criteriaFeedback }
    : {};
  for (const [slot, defaultTitle] of CRITERION_BAND_SLOTS) {
    const existing = prevCriteria[slot] && typeof prevCriteria[slot] === 'object'
      ? prevCriteria[slot]
      : { title: defaultTitle, explanation: '', feedback: '' };
    const parsed = parseCriterionIntBand(criterionBands?.[slot]);
    prevCriteria[slot] = { ...existing, bandScore: parsed };
  }
  base.criteriaFeedback = prevCriteria;
  const overall = computeIeltsOverallFromCriteria(prevCriteria);
  base.overallBandScore = overall != null ? overall : null;
  return base;
}

export function formatReviewTimer(seconds) {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function formatReviewMinutesLabel(seconds) {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  const mins = Math.round((safe / 60) * 10) / 10;
  return Number.isInteger(mins) ? `${mins} phút` : `${mins.toFixed(1)} phút`;
}
