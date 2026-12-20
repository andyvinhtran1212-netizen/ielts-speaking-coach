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
 * Card editors for feedback sections that are a list of items
 * (WR-GRADE-COHERENCE-IDEA-CARDS-1, WR-GRADE-LEXICAL-CARDS-1). Each item is one
 * card the grader can edit, drop or restore. A section is either the list
 * itself (Coherence, Idea Development) or an object holding the list under
 * `listKey` (Lexical → `wordsToUpgrade`); other keys of that object are kept.
 *
 * Field shape: `key` (form key and property name), `parent` (nested object,
 * e.g. `suggestion`), `kind` ('text' | 'lines' = array of strings edited one
 * per line), `required` (non-empty after trim on every save),
 * `requiredOnEdit` (only checked on a card the grader just changed) and
 * `mustExist` (the key has to be present for cards to open at all).
 * Models: backend/models/writing_feedback.py CoherenceAnalysisItem,
 * IdeaDevelopmentAnalysis (`paragraph` int kept as is), LexicalAnalysis.
 */
const SUGGESTION_FIELDS = [
  { key: 'instruction', label: 'Hướng sửa', required: true, parent: 'suggestion' },
  { key: 'example', label: 'Ví dụ', required: false, parent: 'suggestion' },
];

function freezeSection(section) {
  return Object.freeze({
    ...section,
    fields: Object.freeze(section.fields.map((field) => Object.freeze({ kind: 'text', ...field }))),
  });
}

export const ANALYSIS_CARD_SECTIONS = Object.freeze({
  coherence: freezeSection({
    noun: 'ý',
    fields: [
      { key: 'location', label: 'Vị trí', required: false },
      { key: 'issue', label: 'Vấn đề', required: true },
      { key: 'explanation', label: 'Giải thích', required: true },
      ...SUGGESTION_FIELDS,
    ],
  }),
  'idea-development': freezeSection({
    noun: 'ý',
    fields: [
      { key: 'originalIdea', label: 'Ý gốc', required: true },
      { key: 'issue', label: 'Vấn đề', required: true },
      { key: 'explanation', label: 'Giải thích', required: true },
      ...SUGGESTION_FIELDS,
    ],
  }),
  'sentence-structure': freezeSection({
    noun: 'câu',
    listKey: 'sentenceUpgrades',
    fields: [
      { key: 'original', label: 'Câu gốc', required: true },
      { key: 'rewritten', label: 'Câu viết lại', required: true },
      { key: 'explanation', label: 'Giải thích', requiredOnEdit: true },
    ],
  }),
  lexical: freezeSection({
    noun: 'từ',
    listKey: 'wordsToUpgrade',
    fields: [
      { key: 'original', label: 'Từ gốc', required: true, mustExist: true },
      { key: 'context', label: 'Ngữ cảnh', required: true, mustExist: true },
      { key: 'category', label: 'Nhóm', required: true, mustExist: true },
      { key: 'suggestions', label: 'Gợi ý (mỗi dòng một gợi ý)', kind: 'lines', requiredOnEdit: true, mustExist: true },
    ],
  }),
});

/** Kept for callers of the first version: the nested suggestion fields. */
export const ANALYSIS_SUGGESTION_FIELDS = Object.freeze(SUGGESTION_FIELDS.map((field) => Object.freeze({ kind: 'text', ...field })));

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStringList(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function fieldHolder(entry, field) {
  if (!field.parent) return entry;
  return isPlainRecord(entry[field.parent]) ? entry[field.parent] : null;
}

function fieldValueOk(value, field) {
  if (value === undefined) return !field.mustExist;
  return field.kind === 'lines' ? isStringList(value) : typeof value === 'string';
}

function sectionList(config, value) {
  if (!config) return null;
  if (!config.listKey) return Array.isArray(value) ? value : null;
  return isPlainRecord(value) && Array.isArray(value[config.listKey]) ? value[config.listKey] : null;
}

/**
 * Cards open only when the section holds a list whose every entry is an
 * object with the expected keys of the expected types (a nested `parent`
 * must be an object). `null` (analysis level too low), a string `suggestion`
 * or any other shape keeps the raw JSON editor.
 *
 * @param {string} sectionKey
 * @param {unknown} value
 * @returns {boolean}
 */
export function canEditAnalysisCards(sectionKey, value) {
  const config = ANALYSIS_CARD_SECTIONS[sectionKey];
  const list = sectionList(config, value);
  if (!list) return false;
  return list.every((entry) => (
    isPlainRecord(entry)
    && config.fields.every((field) => {
      const holder = fieldHolder(entry, field);
      return holder !== null && fieldValueOk(holder[field.key], field);
    })
  ));
}

function readField(entry, field) {
  const holder = isPlainRecord(entry) ? fieldHolder(entry, field) : null;
  const value = holder ? holder[field.key] : undefined;
  if (field.kind === 'lines') return isStringList(value) ? value.join('\n') : '';
  return typeof value === 'string' ? value : '';
}

/**
 * The text a card form starts with: one string per editable field, '' when
 * the key is absent; a 'lines' field is joined one item per line.
 *
 * @param {string} sectionKey
 * @param {unknown} entry
 * @returns {Record<string, string>}
 */
export function analysisCardFormValues(sectionKey, entry) {
  const config = ANALYSIS_CARD_SECTIONS[sectionKey];
  const out = {};
  for (const field of config ? config.fields : []) out[field.key] = readField(entry, field);
  return out;
}

function isFieldEmpty(entry, field) {
  const holder = fieldHolder(entry, field);
  const value = holder ? holder[field.key] : undefined;
  if (field.kind === 'lines') return !isStringList(value) || value.every((item) => !item.trim());
  return typeof value !== 'string' || !value.trim();
}

function missingResult(missing) {
  return {
    ok: false,
    missingFields: missing.map((field) => field.key),
    error: `Không thể lưu khi còn trống: ${missing.map((field) => field.label).join(', ')}.`,
  };
}

/**
 * Required fields are checked after trim(). `requiredOnEdit` fields are not
 * checked here (an old card with an empty list still saves); see
 * applyAnalysisCardEdit.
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
  const missing = config.fields.filter((field) => field.required && isFieldEmpty(entry, field));
  return missing.length ? missingResult(missing) : { ok: true, missingFields: [], error: '' };
}

function parseLines(text) {
  return text.split('\n').map((line) => line.trim()).filter(Boolean);
}

/**
 * Apply a card form to one entry. The original object (and any nested
 * `parent` object) is spread, so unknown keys and `paragraph` stay exactly as
 * they were. A field whose text was not changed keeps its original value; an
 * absent optional key is not added while its box stays empty. A card that was
 * actually changed must also fill its `requiredOnEdit` fields.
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
  const changes = {};
  for (const field of config.fields) {
    const next = patch?.[field.key];
    if (typeof next !== 'string' || next === readField(source, field)) continue;
    const holder = fieldHolder(source, field) || {};
    let value;
    if (field.kind === 'lines') {
      value = parseLines(next);
      if (holder[field.key] === undefined && value.length === 0) continue;
    } else {
      value = next.trim();
      // Never add a key the original did not have just because the box was left empty.
      if (holder[field.key] === undefined && !value) continue;
    }
    const bucket = field.parent || '';
    changes[bucket] = { ...(changes[bucket] || {}), [field.key]: value };
  }
  let item = source;
  if (Object.keys(changes).length > 0) {
    item = { ...source, ...(changes[''] || {}) };
    for (const [parent, values] of Object.entries(changes)) {
      if (!parent) continue;
      item[parent] = { ...(isPlainRecord(source[parent]) ? source[parent] : {}), ...values };
    }
  }
  const check = validateAnalysisEntry(sectionKey, item);
  if (!check.ok) return { ok: false, error: check.error, missingFields: check.missingFields, item: source };
  if (item !== source) {
    const missing = config.fields.filter((field) => field.requiredOnEdit && isFieldEmpty(item, field));
    if (missing.length) {
      const result = missingResult(missing);
      return { ok: false, error: result.error, missingFields: result.missingFields, item: source };
    }
  }
  return { ok: true, error: '', missingFields: [], item: item === source ? { ...source } : item };
}

/**
 * @param {unknown} value  the section value
 * @param {string} [sectionKey]  needed for sections that hold the list under a key
 * @returns {{ id: number, originalIndex: number, removed: boolean, data: Record<string, unknown> }[]}
 */
export function createAnalysisCardEntries(value, sectionKey) {
  const config = sectionKey ? ANALYSIS_CARD_SECTIONS[sectionKey] : null;
  const list = config ? sectionList(config, value) : (Array.isArray(value) ? value : null);
  if (!list) return [];
  return list.map((entry, index) => ({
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
 * The section value to store after the card editor. A value without a card
 * list (null stays null) is returned unchanged. A plain list becomes the kept
 * items (`[]` only when every card was dropped); a section object keeps all
 * its other keys and gets the kept items under its `listKey`.
 *
 * @param {unknown} originalValue
 * @param {{ removed: boolean, data: Record<string, unknown> }[]} entries
 * @param {string} [sectionKey]
 * @returns {unknown}
 */
export function collectAnalysisCards(originalValue, entries, sectionKey) {
  const config = sectionKey ? ANALYSIS_CARD_SECTIONS[sectionKey] : null;
  const kept = (Array.isArray(entries) ? entries : []).filter((entry) => !entry.removed).map((entry) => entry.data);
  if (config?.listKey) {
    return sectionList(config, originalValue) ? { ...originalValue, [config.listKey]: kept } : originalValue;
  }
  return Array.isArray(originalValue) ? kept : originalValue;
}

/**
 * Form editors for feedback sections that are one object
 * (WR-GRADE-SENTENCE-STRUCTURE-FORM-1). Only the listed text fields are
 * editable; `readOnly` keys are shown and always saved back as they were.
 * Fields under a `parent` object appear only when that object exists. A field
 * marked `required` must not be empty (trim); any field that had text when the
 * section was opened cannot be saved empty either. Unknown keys are kept.
 */
export const ANALYSIS_FORM_SECTIONS = Object.freeze({
  // Phase 1.5c shape {summary, common_issues, complexity_indicator,
  // current_essay_observation, focus_theme{title, why, this_week_practice}}
  // (backend/models/writing_feedback.py sentenceStructureAnalysis). The
  // legacy {sentenceUpgrades} shape uses the card editor instead.
  'sentence-structure': Object.freeze({
    matches: (value) => isPlainRecord(value) && !('sentenceUpgrades' in value) && typeof value.summary === 'string',
    fields: Object.freeze([
      Object.freeze({ key: 'summary', label: 'Tóm tắt', required: true, kind: 'text' }),
      Object.freeze({ key: 'current_essay_observation', label: 'Nhận xét bài này', kind: 'text' }),
      Object.freeze({ key: 'title', label: 'Chủ đề tập trung', parent: 'focus_theme', kind: 'text' }),
      Object.freeze({ key: 'why', label: 'Vì sao', parent: 'focus_theme', kind: 'text' }),
      Object.freeze({ key: 'this_week_practice', label: 'Luyện tuần này', parent: 'focus_theme', kind: 'text' }),
    ]),
    readOnly: Object.freeze([
      Object.freeze({ key: 'common_issues', label: 'Lỗi hay gặp (số liệu, chỉ xem)' }),
      Object.freeze({ key: 'complexity_indicator', label: 'Độ phức tạp (chỉ xem)' }),
    ]),
  }),
  // WR-GRADE-RECURRING-FORM-1: {summary, improvements: [str], stillRecurring: [str]}
  // (backend/services/writing_history.py). The line lists open only when BOTH
  // lists are arrays of strings; stillRecurring as a string, dict or single
  // value (writing_feedback_consistency.py) keeps the JSON editor.
  recurring: Object.freeze({
    matches: (value) => isPlainRecord(value)
      && isStringList(value.improvements)
      && isStringList(value.stillRecurring),
    fields: Object.freeze([
      Object.freeze({ key: 'summary', label: 'Tóm tắt', kind: 'text' }),
      Object.freeze({ key: 'improvements', label: 'Đã tiến bộ', kind: 'list' }),
      Object.freeze({ key: 'stillRecurring', label: 'Vẫn lặp lại', kind: 'list' }),
    ]),
    readOnly: Object.freeze([]),
  }),
  // WR-GRADE-TRAJECTORY-TEXT-1: bandTrajectoryAnalysis is mostly computed.
  // Only trend_explanation and next_target are text; the numbers stay
  // read-only (writing_band_consistency.py sets current_band). See
  // trajectoryTextLocked for when even the text is locked.
  trajectory: Object.freeze({
    matches: (value) => isPlainRecord(value),
    fields: Object.freeze([
      Object.freeze({ key: 'trend_explanation', label: 'Giải thích xu hướng', kind: 'text' }),
      Object.freeze({ key: 'next_target', label: 'Mục tiêu kế tiếp', kind: 'text' }),
    ]),
    readOnly: Object.freeze([
      Object.freeze({ key: 'current_band', label: 'Band bài này (chỉ xem)' }),
      Object.freeze({ key: 'average_last_5', label: 'TB 5 bài gần nhất (chỉ xem)' }),
      Object.freeze({ key: 'trend', label: 'Xu hướng (chỉ xem)' }),
      Object.freeze({ key: 'criteria_breakdown', label: 'Theo tiêu chí (chỉ xem)' }),
    ]),
  }),
});

export const TRAJECTORY_TEXT_LOCK_MESSAGE = 'Chữ này sẽ được viết lại theo band mới khi lưu.';

function bandNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * The server rewrites trend_explanation and next_target
 * (writing_band_consistency.py align_overall_band_feedback) whenever a save
 * changes the overall band or current_band differs from it. So the two text
 * boxes are locked when:
 *  (a) the loaded trajectory's current_band differs from the loaded overall;
 *  (b) the overall or any of the 4 criterion bands differ from the loaded ones;
 *  (c) the overall about to be sent differs from the one the 4 criterion bands
 *      give (when all 4 are set).
 *
 * @param {Record<string, unknown>} current  feedback in the workspace now
 * @param {Record<string, unknown>} loaded   feedback as loaded from the server
 * @returns {boolean}
 */
export function trajectoryTextLocked(current, loaded) {
  const now = isPlainRecord(current) ? current : {};
  const base = isPlainRecord(loaded) ? loaded : {};
  const trajectory = isPlainRecord(base.bandTrajectoryAnalysis) ? base.bandTrajectoryAnalysis : {};
  if (bandNumber(trajectory.current_band) !== bandNumber(base.overallBandScore)) return true;
  if (bandNumber(now.overallBandScore) !== bandNumber(base.overallBandScore)) return true;
  const nowCriteria = isPlainRecord(now.criteriaFeedback) ? now.criteriaFeedback : {};
  const baseCriteria = isPlainRecord(base.criteriaFeedback) ? base.criteriaFeedback : {};
  for (const [slot] of CRITERION_BAND_SLOTS) {
    const a = isPlainRecord(nowCriteria[slot]) ? bandNumber(nowCriteria[slot].bandScore) : null;
    const b = isPlainRecord(baseCriteria[slot]) ? bandNumber(baseCriteria[slot].bandScore) : null;
    if (a !== b) return true;
  }
  const computed = computeIeltsOverallFromCriteria(now.criteriaFeedback);
  if (computed != null && computed !== bandNumber(now.overallBandScore)) return true;
  return false;
}

const TRAJECTORY_TEXT_KEYS = Object.freeze(['trend_explanation', 'next_target']);

export const TRAJECTORY_DRAFT_DISCARD_WARNING =
  'Band đã đổi nên phần sửa chữ ở Diễn biến band sẽ bị viết lại theo band mới khi lưu. '
  + 'Bấm "Bỏ phần sửa chữ" ở mục Diễn biến band rồi lưu lại.';

function trajectoryOf(feedback) {
  return isPlainRecord(feedback) && isPlainRecord(feedback.bandTrajectoryAnalysis)
    ? feedback.bandTrajectoryAnalysis
    : null;
}

/**
 * Whether trend_explanation / next_target in `current` differ from the
 * server-loaded feedback (a key present on one side only counts as a change).
 */
export function trajectoryTextEdited(current, loaded) {
  const now = trajectoryOf(current);
  const base = trajectoryOf(loaded);
  if (!now) return false;
  return TRAJECTORY_TEXT_KEYS.some((key) => now[key] !== (base ? base[key] : undefined));
}

/**
 * Put trend_explanation / next_target of `current` back to the server-loaded
 * values (removing a key the loaded feedback did not have). Other keys stay.
 * Returns `current` itself when nothing differs.
 */
export function restoreTrajectoryText(current, loaded) {
  if (!trajectoryTextEdited(current, loaded)) return current;
  const base = trajectoryOf(loaded) || {};
  const next = { ...trajectoryOf(current) };
  for (const key of TRAJECTORY_TEXT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(base, key)) next[key] = base[key];
    else delete next[key];
  }
  return { ...current, bandTrajectoryAnalysis: next };
}

function formFieldHolder(value, field) {
  if (!field.parent) return value;
  return value[field.parent] === undefined ? undefined : (isPlainRecord(value[field.parent]) ? value[field.parent] : null);
}

/**
 * The form opens only for the section's own shape whose editable fields are
 * strings (or absent) and whose `parent` objects are objects (or absent).
 * Anything else keeps the JSON editor; `null` stays JSON-only.
 */
export function canEditAnalysisForm(sectionKey, value) {
  const config = ANALYSIS_FORM_SECTIONS[sectionKey];
  if (!config || !config.matches(value)) return false;
  return config.fields.every((field) => {
    const holder = formFieldHolder(value, field);
    if (holder === undefined) return true;
    if (holder === null) return false;
    return field.kind === 'list' ? isStringList(holder[field.key]) : isOptionalString(holder[field.key]);
  });
}

function isOptionalString(value) {
  return value === undefined || typeof value === 'string';
}

/** Editable fields shown for this value (fields under a missing parent are hidden). */
export function analysisFormFields(sectionKey, value) {
  const config = ANALYSIS_FORM_SECTIONS[sectionKey];
  if (!config || !isPlainRecord(value)) return [];
  return config.fields.filter((field) => isPlainRecord(formFieldHolder(value, field)));
}

export function analysisFormValues(sectionKey, value) {
  const out = {};
  for (const field of analysisFormFields(sectionKey, value)) {
    const raw = formFieldHolder(value, field)[field.key];
    if (field.kind === 'list') out[field.key] = isStringList(raw) ? [...raw] : [];
    else out[field.key] = typeof raw === 'string' ? raw : '';
  }
  return out;
}

/**
 * Apply the form to the section object. Unchanged text keeps its original
 * value byte for byte; changed text is trimmed; an absent key is not added
 * while its box stays empty. `readOnly` keys and unknown keys are untouched.
 *
 * @returns {{ ok: boolean, error: string, missingFields: string[], value: unknown }}
 */
export function applyAnalysisFormEdit(sectionKey, value, patch) {
  if (!canEditAnalysisForm(sectionKey, value)) {
    return { ok: false, error: 'Mục này không có form sửa.', missingFields: [], value };
  }
  const changes = {};
  const missing = [];
  for (const field of analysisFormFields(sectionKey, value)) {
    const holder = formFieldHolder(value, field);
    const before = holder[field.key];
    const next = patch?.[field.key];
    if (field.kind === 'list') {
      // An unchanged list keeps the original array as is (even padded or
      // empty lines); an edited list is trimmed and empty lines dropped.
      if (!Array.isArray(next) || JSON.stringify(next) === JSON.stringify(before)) continue;
      const cleaned = next.filter((line) => typeof line === 'string').map((line) => line.trim()).filter(Boolean);
      if (JSON.stringify(cleaned) !== JSON.stringify(before)) {
        const bucket = field.parent || '';
        changes[bucket] = { ...(changes[bucket] || {}), [field.key]: cleaned };
      }
      continue;
    }
    let after = before;
    if (typeof next === 'string' && next !== (typeof before === 'string' ? before : '')) {
      const trimmed = next.trim();
      if (!(before === undefined && !trimmed)) {
        after = trimmed;
        const bucket = field.parent || '';
        changes[bucket] = { ...(changes[bucket] || {}), [field.key]: trimmed };
      }
    }
    const hadText = typeof before === 'string' && before.trim() !== '';
    const isEmpty = typeof after !== 'string' || !after.trim();
    if (isEmpty && (field.required || hadText)) missing.push(field);
  }
  if (missing.length) {
    return {
      ok: false,
      error: `Không thể lưu khi còn trống: ${missing.map((field) => field.label).join(', ')}.`,
      missingFields: missing.map((field) => field.key),
      value,
    };
  }
  if (Object.keys(changes).length === 0) return { ok: true, error: '', missingFields: [], value };
  const next = { ...value, ...(changes[''] || {}) };
  for (const [parent, values] of Object.entries(changes)) {
    if (parent) next[parent] = { ...value[parent], ...values };
  }
  return { ok: true, error: '', missingFields: [], value: next };
}

/** 'cards', 'form' or null (raw JSON only) for this section value. */
export function analysisEditorKind(sectionKey, value) {
  if (canEditAnalysisCards(sectionKey, value)) return 'cards';
  if (canEditAnalysisForm(sectionKey, value)) return 'form';
  return null;
}

// WR-GRADE-TAKEAWAYS-LINES-1 (item 287): Key takeaways as two plain text
// boxes, one idea per line, instead of the raw JSON editor.
const TAKEAWAY_LIST_KEYS = ['strengths', 'areasForImprovement'];

function takeawayListEditable(list) {
  if (list === undefined) return true;
  return Array.isArray(list)
    && list.every((item) => typeof item === 'string' && !/[\r\n]/.test(item));
}

/**
 * True when the value can be shown as two line boxes and written back without
 * loss. Anything else (a list that is not an array, a non-string item, the
 * legacy `areas_for_improvement` key, an item holding a line break) opens the
 * JSON editor directly. `null` shows two empty boxes.
 */
export function canEditTakeawayLines(value) {
  if (value == null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  if (Object.hasOwn(value, 'areas_for_improvement')) return false;
  return TAKEAWAY_LIST_KEYS.every((key) => takeawayListEditable(value[key]));
}

function takeawayListText(list) {
  return Array.isArray(list) ? list.map((item) => String(item)).join('\n') : '';
}

/** Box text for both lists: one item per line. */
export function takeawaysToLines(value) {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    strengths: takeawayListText(record.strengths),
    areas: takeawayListText(record.areasForImprovement),
  };
}

function takeawayLinesToList(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Build the keyTakeaways object from the two boxes: split by line, trim, drop
 * blank lines. Every other key in `original` is kept. A leading "- " or "• "
 * is left as typed.
 */
export function linesToTakeaways(strengths, areas, original) {
  const base = original && typeof original === 'object' && !Array.isArray(original) ? original : {};
  return {
    ...base,
    strengths: takeawayLinesToList(strengths),
    areasForImprovement: takeawayLinesToList(areas),
  };
}

/**
 * What to store when the boxes are saved. Text identical to what the boxes
 * showed on open returns `original` itself (same reference, `null` stays
 * `null`): blind grading restores the unredacted prose only when the saved
 * object equals the redacted one, so an unedited save must not normalise it.
 * When only one box changed, the other list is carried over untouched.
 */
export function applyTakeawayLines(original, lines) {
  const initial = takeawaysToLines(original);
  const strengthsEdited = lines.strengths !== initial.strengths;
  const areasEdited = lines.areas !== initial.areas;
  if (!strengthsEdited && !areasEdited) return original;
  const next = linesToTakeaways(lines.strengths, lines.areas, original);
  if (!strengthsEdited && Array.isArray(original?.strengths)) next.strengths = original.strengths;
  if (!areasEdited && Array.isArray(original?.areasForImprovement)) next.areasForImprovement = original.areasForImprovement;
  return next;
}

/** Which boxes were edited down to nothing (the learner will see no item). */
export function takeawayLinesEmptied(original, lines) {
  const initial = takeawaysToLines(original);
  return {
    strengths: lines.strengths !== initial.strengths && takeawayLinesToList(lines.strengths).length === 0,
    areas: lines.areas !== initial.areas && takeawayLinesToList(lines.areas).length === 0,
  };
}
