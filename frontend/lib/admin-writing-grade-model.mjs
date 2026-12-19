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
  { key: 'ai-content', tab: 'baimau', title: '🤖 AI check', rows: 6, hint: 'Có thể xóa toàn bộ nội dung mục này và lưu bản nháp. Mục này chỉ dùng nội bộ cho admin/giáo viên — học viên không thấy mục này.' },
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

export function applyHumanCriterionBands(feedback, criterionBands, options = {}) {
  const { preserveOverall = false } = options || {};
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
  if (!preserveOverall) {
    const overall = computeIeltsOverallFromCriteria(prevCriteria);
    base.overallBandScore = overall != null ? overall : null;
  }
  return base;
}

/**
 * The per-criterion comment boxes (WR-GRADE-CRITERION-FEEDBACK-1). A slot gets a
 * box only when its criteria entry is an object whose `feedback` is a string (or
 * absent); anything else (array, number, missing entry) stays JSON-only.
 * @returns {{ slot: string, label: string, text: string }[]}
 */
export function extractCriterionTexts(criteriaFeedback) {
  const src = criteriaFeedback && typeof criteriaFeedback === 'object' ? criteriaFeedback : {};
  const out = [];
  for (const [slot, label] of CRITERION_BAND_SLOTS) {
    const entry = src[slot];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.feedback != null && typeof entry.feedback !== 'string') continue;
    out.push({ slot, label, text: entry.feedback ?? '' });
  }
  return out;
}

/**
 * Writes only `criteriaFeedback[slot].feedback`. bandScore, title, explanation,
 * the other three criteria and overallBandScore stay as they are (it never calls
 * applyHumanCriterionBands, which recomputes overall). A slot that has no object
 * is not created; an unknown slot or a non-string value returns `feedback` as is.
 */
export function applyCriterionText(feedback, slot, value) {
  if (!CRITERION_BAND_SLOTS.some(([key]) => key === slot) || typeof value !== 'string') return feedback;
  const criteria = feedback && typeof feedback === 'object' ? feedback.criteriaFeedback : null;
  const entry = criteria && typeof criteria === 'object' ? criteria[slot] : null;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return feedback;
  return { ...feedback, criteriaFeedback: { ...criteria, [slot]: { ...entry, feedback: value } } };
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

export const MISTAKE_REQUIRED_FIELDS = Object.freeze([
  'original',
  'mistakeType',
  'explanation',
  'suggestion',
  'criterion',
]);

export const MISTAKE_REQUIRED_FIELD_LABELS = Object.freeze({
  original: 'Câu gốc',
  mistakeType: 'Loại lỗi',
  explanation: 'Giải thích',
  suggestion: 'Câu sửa',
  criterion: 'Tiêu chí',
});

/**
 * Determine whether the structured mistake card editor can open for a value.
 * Non-array values fall back to the existing raw JSON textarea editor.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function canEditMistakeCards(value) {
  return Array.isArray(value);
}

/**
 * Validate all 5 required WritingFeedback.mistakeAnalysis fields on an entry.
 *
 * @param {unknown} entry
 * @returns {{ ok: boolean, missingFields: string[], error: string }}
 */
export function validateMistakeEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return {
      ok: false,
      missingFields: [...MISTAKE_REQUIRED_FIELDS],
      error: 'Thẻ lỗi sai không hợp lệ.',
    };
  }
  const record = /** @type {Record<string, unknown>} */ (entry);
  const missingFields = MISTAKE_REQUIRED_FIELDS.filter(
    (field) => typeof record[field] !== 'string' || !record[field].trim(),
  );
  if (missingFields.length > 0) {
    const labels = missingFields.map((field) => MISTAKE_REQUIRED_FIELD_LABELS[field] || field);
    return {
      ok: false,
      missingFields,
      error: `Không thể lưu khi còn trống: ${labels.join(', ')}.`,
    };
  }
  return { ok: true, missingFields: [], error: '' };
}

/**
 * Update a mistake entry by index while preserving `mistakeType`, `criterion`,
 * and any extra fields already present on the draft object.
 *
 * @param {unknown} list
 * @param {number} index
 * @param {{ original?: string, suggestion?: string, explanation?: string }} patch
 * @returns {{ ok: boolean, error: string, missingFields: string[], items: Record<string, unknown>[] }}
 */
export function updateMistakeEntry(list, index, patch) {
  const source = Array.isArray(list) ? list : [];
  if (!Number.isInteger(index) || index < 0 || index >= source.length) {
    return {
      ok: false,
      error: 'Không tìm thấy thẻ lỗi cần sửa.',
      missingFields: [],
      items: /** @type {Record<string, unknown>[]} */ (source),
    };
  }
  const current = source[index];
  const base = current && typeof current === 'object' && !Array.isArray(current)
    ? { .../** @type {Record<string, unknown>} */ (current) }
    : {};
  const nextItem = {
    ...base,
    ...(typeof patch?.original === 'string' ? { original: patch.original.trim() } : {}),
    ...(typeof patch?.suggestion === 'string' ? { suggestion: patch.suggestion.trim() } : {}),
    ...(typeof patch?.explanation === 'string' ? { explanation: patch.explanation.trim() } : {}),
  };
  const check = validateMistakeEntry(nextItem);
  if (!check.ok) {
    return {
      ok: false,
      error: check.error,
      missingFields: check.missingFields,
      items: /** @type {Record<string, unknown>[]} */ (source),
    };
  }
  return {
    ok: true,
    error: '',
    missingFields: [],
    items: source.map((item, idx) => (idx === index ? nextItem : item)),
  };
}

/**
 * Remove a mistake entry at `index`, always returning an array (`[]` when empty,
 * never `null`).
 *
 * @param {unknown} list
 * @param {number} index
 * @returns {Record<string, unknown>[]}
 */
export function removeMistakeAtIndex(list, index) {
  if (!Array.isArray(list)) return [];
  if (!Number.isInteger(index) || index < 0 || index >= list.length) {
    return [...list];
  }
  return list.filter((_, idx) => idx !== index);
}

/**
 * Shift `sentenceRewrites[].mistakes_addressed` indices when a mistake at
 * `removedIndex` is deleted (drops `removedIndex` and decrements indices > `removedIndex`).
 *
 * @param {unknown} sentenceRewrites
 * @param {number} removedIndex
 * @returns {unknown}
 */
export function shiftSentenceRewriteAddresses(sentenceRewrites, removedIndex) {
  if (!Array.isArray(sentenceRewrites) || !Number.isInteger(removedIndex) || removedIndex < 0) {
    return sentenceRewrites;
  }
  return sentenceRewrites.map((rewrite) => {
    if (!rewrite || typeof rewrite !== 'object' || Array.isArray(rewrite)) return rewrite;
    const record = /** @type {Record<string, unknown>} */ (rewrite);
    if (!Array.isArray(record.mistakes_addressed)) return rewrite;
    const shifted = [];
    for (const rawIndex of record.mistakes_addressed) {
      if (!Number.isInteger(rawIndex) || rawIndex < 0) continue;
      if (rawIndex === removedIndex) continue;
      shifted.push(rawIndex > removedIndex ? rawIndex - 1 : rawIndex);
    }
    return { ...record, mistakes_addressed: shifted };
  });
}

/**
 * Card editors for the Coherence and Idea Development sections
 * (WR-GRADE-COHERENCE-IDEA-CARDS-1). Each entry is one card the grader can
 * edit, drop or restore. Text fields map to WritingFeedback in
 * backend/models/writing_feedback.py: CoherenceAnalysisItem (location optional)
 * and IdeaDevelopmentAnalysis (`paragraph` int is kept as is, never edited).
 * `suggestion` is SuggestionInstructionExample (example optional).
 */
export const ANALYSIS_CARD_SECTIONS = Object.freeze({
  coherence: Object.freeze({
    fields: Object.freeze([
      Object.freeze({ key: 'location', label: 'Vị trí', required: false }),
      Object.freeze({ key: 'issue', label: 'Vấn đề', required: true }),
      Object.freeze({ key: 'explanation', label: 'Giải thích', required: true }),
    ]),
  }),
  'idea-development': Object.freeze({
    fields: Object.freeze([
      Object.freeze({ key: 'originalIdea', label: 'Ý gốc', required: true }),
      Object.freeze({ key: 'issue', label: 'Vấn đề', required: true }),
      Object.freeze({ key: 'explanation', label: 'Giải thích', required: true }),
    ]),
  }),
});

export const ANALYSIS_SUGGESTION_FIELDS = Object.freeze([
  Object.freeze({ key: 'instruction', label: 'Hướng sửa', required: true }),
  Object.freeze({ key: 'example', label: 'Ví dụ', required: false }),
]);

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isOptionalString(value) {
  return value === undefined || typeof value === 'string';
}

/**
 * Cards open only for an array whose every entry is an object with an object
 * `suggestion` and string (or absent) text fields. `null` (analysis level too
 * low), a string `suggestion` or any other shape keeps the raw JSON editor.
 *
 * @param {string} sectionKey
 * @param {unknown} value
 * @returns {boolean}
 */
export function canEditAnalysisCards(sectionKey, value) {
  const config = ANALYSIS_CARD_SECTIONS[sectionKey];
  if (!config || !Array.isArray(value)) return false;
  return value.every((entry) => (
    isPlainRecord(entry)
    && config.fields.every((field) => isOptionalString(entry[field.key]))
    && isPlainRecord(entry.suggestion)
    && ANALYSIS_SUGGESTION_FIELDS.every((field) => isOptionalString(entry.suggestion[field.key]))
  ));
}

/**
 * The text a card form starts with: one string per editable field, '' when
 * the key is absent.
 *
 * @param {string} sectionKey
 * @param {unknown} entry
 * @returns {Record<string, string>}
 */
export function analysisCardFormValues(sectionKey, entry) {
  const config = ANALYSIS_CARD_SECTIONS[sectionKey];
  const record = isPlainRecord(entry) ? entry : {};
  const suggestion = isPlainRecord(record.suggestion) ? record.suggestion : {};
  const out = {};
  for (const field of config ? config.fields : []) {
    out[field.key] = typeof record[field.key] === 'string' ? record[field.key] : '';
  }
  for (const field of ANALYSIS_SUGGESTION_FIELDS) {
    out[field.key] = typeof suggestion[field.key] === 'string' ? suggestion[field.key] : '';
  }
  return out;
}

/**
 * Required fields are checked after trim(): Coherence needs issue,
 * explanation and suggestion.instruction; Idea Development also originalIdea.
 *
 * @param {string} sectionKey
 * @param {unknown} entry
 * @returns {{ ok: boolean, missingFields: string[], error: string }}
 */
export function validateAnalysisEntry(sectionKey, entry) {
  const config = ANALYSIS_CARD_SECTIONS[sectionKey];
  if (!config || !isPlainRecord(entry)) {
    return { ok: false, missingFields: [], error: 'Thẻ nhận xét không hợp lệ.' };
  }
  const missing = [];
  for (const field of config.fields) {
    if (field.required && (typeof entry[field.key] !== 'string' || !entry[field.key].trim())) missing.push(field);
  }
  const suggestion = isPlainRecord(entry.suggestion) ? entry.suggestion : {};
  for (const field of ANALYSIS_SUGGESTION_FIELDS) {
    if (field.required && (typeof suggestion[field.key] !== 'string' || !suggestion[field.key].trim())) missing.push(field);
  }
  if (missing.length > 0) {
    return {
      ok: false,
      missingFields: missing.map((field) => field.key),
      error: `Không thể lưu khi còn trống: ${missing.map((field) => field.label).join(', ')}.`,
    };
  }
  return { ok: true, missingFields: [], error: '' };
}

function patchTextFields(source, fields, patch) {
  const changes = {};
  for (const field of fields) {
    const next = patch?.[field.key];
    if (typeof next !== 'string' || next === source[field.key]) continue;
    const trimmed = next.trim();
    // Never add a key the original did not have just because the box was left empty.
    if (source[field.key] === undefined && !trimmed) continue;
    changes[field.key] = trimmed;
  }
  return changes;
}

/**
 * Apply a card form to one entry. The original object is spread so unknown
 * keys and `paragraph` stay exactly as they were; `suggestion` becomes
 * `{ ...original.suggestion, instruction, example }`. A field whose text was
 * not changed keeps its original value byte for byte.
 *
 * @param {string} sectionKey
 * @param {unknown} entry
 * @param {Record<string, string>} patch
 * @returns {{ ok: boolean, error: string, missingFields: string[], item: Record<string, unknown> }}
 */
export function applyAnalysisCardEdit(sectionKey, entry, patch) {
  const config = ANALYSIS_CARD_SECTIONS[sectionKey];
  const source = isPlainRecord(entry) ? entry : {};
  if (!config) {
    return { ok: false, error: 'Mục này không có thẻ sửa.', missingFields: [], item: source };
  }
  const sourceSuggestion = isPlainRecord(source.suggestion) ? source.suggestion : {};
  const topChanges = patchTextFields(source, config.fields, patch);
  const suggestionChanges = patchTextFields(sourceSuggestion, ANALYSIS_SUGGESTION_FIELDS, patch);
  const item = Object.keys(suggestionChanges).length > 0
    ? { ...source, ...topChanges, suggestion: { ...sourceSuggestion, ...suggestionChanges } }
    : { ...source, ...topChanges };
  const check = validateAnalysisEntry(sectionKey, item);
  if (!check.ok) return { ok: false, error: check.error, missingFields: check.missingFields, item: source };
  return { ok: true, error: '', missingFields: [], item };
}

/**
 * @param {unknown} value
 * @returns {{ id: number, originalIndex: number, removed: boolean, data: Record<string, unknown> }[]}
 */
export function createAnalysisCardEntries(value) {
  if (!Array.isArray(value)) return [];
  return value.map((entry, index) => ({
    id: index + 1,
    originalIndex: index,
    removed: false,
    data: isPlainRecord(entry) ? { ...entry } : {},
  }));
}

/**
 * Mark a card dropped (removed=true) or restored (removed=false). Order and
 * data are untouched, so undo returns the card to its original place.
 */
export function setAnalysisCardRemoved(entries, id, removed) {
  return (Array.isArray(entries) ? entries : []).map((entry) => (
    entry.id === id ? { ...entry, removed: Boolean(removed) } : entry
  ));
}

/**
 * The section value to store after the card editor. A non-array original
 * (null stays null) is returned unchanged; `[]` only when the original was an
 * array and every card was dropped.
 *
 * @param {unknown} originalValue
 * @param {{ removed: boolean, data: Record<string, unknown> }[]} entries
 * @returns {unknown}
 */
export function collectAnalysisCards(originalValue, entries) {
  if (!Array.isArray(originalValue)) return originalValue;
  return (Array.isArray(entries) ? entries : []).filter((entry) => !entry.removed).map((entry) => entry.data);
}
