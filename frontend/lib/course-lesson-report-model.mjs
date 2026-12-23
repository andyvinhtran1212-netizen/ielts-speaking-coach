const LESSON_TAG_STATES = new Set(['complete', 'partial', 'none']);
const REVISION_STATES = new Set(['verified', 'keys_verified', 'unknown']);
const LEARNER_STATES = new Set([
  'no_account',
  'untouched',
  'in_progress',
  'graded',
  'timed_out',
  'unreadable',
]);

export const LEARNER_STATE_LABELS = Object.freeze({
  no_account: 'Chưa kích hoạt',
  untouched: 'Chưa mở',
  in_progress: 'Đang làm',
  graded: 'Đã chốt',
  timed_out: 'Đã hết giờ',
  unreadable: 'Không đọc được',
});

export const SECTION_LABELS = Object.freeze({
  quiz: 'Trắc nghiệm',
  reading: 'Reading',
  listening: 'Listening',
  writing: 'Writing',
  speaking: 'Speaking',
});

const isObj = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const str = (value) => (typeof value === 'string' ? value : '');
const nullableStr = (value) => {
  const s = str(value).trim();
  return s ? s : null;
};
const countInt = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
};
const nullableFinite = (value) => {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
};
const strArray = (value) =>
  Array.isArray(value) ? value.map((item) => str(item).trim()).filter(Boolean) : [];

/**
 * Normalize raw GET .../lesson-report response strictly.
 * Returns null when required structural fields are missing or malformed so the UI
 * never fabricates zeros or empty states from a bad payload.
 */
export function normalizeLessonReport(raw) {
  if (!isObj(raw)) return null;
  if (!isObj(raw.assignment) || !isObj(raw.bank) || !isObj(raw.class)) return null;
  if (!Array.isArray(raw.lessons) || !Array.isArray(raw.learners)) return null;
  if (!Array.isArray(raw.class.lessons)) return null;

  const assignmentId = nullableStr(raw.assignment.id);
  const bankId = nullableStr(raw.bank.id);
  const quizQuestionCount = countInt(raw.bank.quiz_question_count);
  const counted = countInt(raw.class.counted);
  const assigned = countInt(raw.class.assigned);
  const lessonTags = str(raw.lesson_tags);
  const revisionState = str(raw.revision_state);

  if (
    !assignmentId ||
    !bankId ||
    quizQuestionCount === null ||
    counted === null ||
    assigned === null ||
    !LESSON_TAG_STATES.has(lessonTags) ||
    !REVISION_STATES.has(revisionState)
  ) {
    return null;
  }

  const lessons = [];
  for (const row of raw.lessons) {
    if (!isObj(row)) return null;
    const tag = nullableStr(row.tag);
    const label = nullableStr(row.label) || tag;
    const total = countInt(row.total);
    if (!tag || !label || total === null) return null;
    lessons.push({ tag, label, total });
  }

  const classLessons = [];
  for (const row of raw.class.lessons) {
    if (!isObj(row)) return null;
    const tag = nullableStr(row.tag);
    const correct = countInt(row.correct);
    const total = countInt(row.total);
    const weakLearners = countInt(row.weak_learners ?? 0);
    if (!tag || correct === null || total === null || weakLearners === null) return null;
    classLessons.push({
      tag,
      correct,
      total,
      pct: nullableFinite(row.pct),
      weak: Boolean(row.weak),
      weak_learners: weakLearners,
    });
  }

  const learners = [];
  for (const row of raw.learners) {
    if (!isObj(row)) return null;
    const studentId = nullableStr(row.student_id);
    const state = str(row.state);
    if (!studentId || !LEARNER_STATES.has(state)) return null;

    const cells = [];
    if (row.lessons !== undefined) {
      if (!Array.isArray(row.lessons)) return null;
      for (const cell of row.lessons) {
        if (!isObj(cell)) return null;
        const tag = nullableStr(cell.tag);
        const correct = countInt(cell.correct);
        const answered = countInt(cell.answered ?? 0);
        const total = countInt(cell.total);
        if (!tag || correct === null || answered === null || total === null) return null;
        cells.push({
          tag,
          correct,
          answered,
          total,
          pct: nullableFinite(cell.pct),
          weak: Boolean(cell.weak),
        });
      }
    }

    const unreadable = Boolean(row.unreadable) || state === 'unreadable';
    const baseline = row.baseline === 'first_attempt' ? 'first_attempt' : null;
    learners.push({
      student_id: studentId,
      name: nullableStr(row.name),
      student_code: nullableStr(row.student_code),
      state,
      unreadable,
      moved_or_archived: Boolean(row.moved_or_archived),
      score: nullableFinite(row.score),
      score_mismatch: Boolean(row.score_mismatch),
      reconciled: Boolean(row.reconciled),
      baseline,
      quiz_only: row.quiz_only === undefined ? true : Boolean(row.quiz_only),
      lessons: cells,
      weakest: strArray(row.weakest),
    });
  }

  const rawSources = isObj(raw.tag_sources) ? raw.tag_sources : {};
  const weakPctRaw = nullableFinite(raw.weak_pct);

  return {
    assignment: {
      id: assignmentId,
      title: nullableStr(raw.assignment.title),
      completion_mode: str(raw.assignment.completion_mode) || 'pass_threshold',
      due_at: nullableStr(raw.assignment.due_at),
      sealed: Boolean(raw.assignment.sealed),
    },
    bank: {
      id: bankId,
      code: nullableStr(raw.bank.code),
      title: nullableStr(raw.bank.title),
      quiz_question_count: quizQuestionCount,
    },
    lesson_tags: lessonTags,
    untagged_count: countInt(raw.untagged_count ?? 0) ?? 0,
    tag_sources: {
      meta: countInt(rawSources.meta ?? 0) ?? 0,
      skill: countInt(rawSources.skill ?? 0) ?? 0,
      item_key: countInt(rawSources.item_key ?? 0) ?? 0,
    },
    tag_conflicts: countInt(raw.tag_conflicts ?? 0) ?? 0,
    excluded_sections: strArray(raw.excluded_sections),
    revision_state: revisionState,
    weak_pct: weakPctRaw === null ? 60 : Math.trunc(weakPctRaw),
    lessons,
    class: {
      counted,
      assigned,
      sample_low: Boolean(raw.class.sample_low),
      lessons: classLessons,
      weakest: strArray(raw.class.weakest),
    },
    learners,
    unmatched_answers: countInt(raw.unmatched_answers ?? 0) ?? 0,
    stale: Boolean(raw.stale),
    warnings: strArray(raw.warnings),
  };
}

/**
 * Format a numeric percentage to one decimal place with '%' (e.g. 60 -> "60.0%").
 * Returns "—" when null/undefined/NaN so missing data never looks like 0%.
 */
export function formatLessonPct(pct) {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return '—';
  return `${pct.toFixed(1)}%`;
}

/**
 * Format correct/total ratio (e.g. "3/5"). Returns "—" if invalid.
 */
export function formatLessonRatio(correct, total) {
  if (
    typeof correct !== 'number' ||
    !Number.isFinite(correct) ||
    typeof total !== 'number' ||
    !Number.isFinite(total) ||
    total <= 0
  ) {
    return '—';
  }
  return `${Math.trunc(correct)}/${Math.trunc(total)}`;
}

/**
 * Map a learner state code to its Vietnamese display label.
 */
export function learnerStateLabel(state, unreadable = false) {
  if (unreadable || state === 'unreadable') return LEARNER_STATE_LABELS.unreadable;
  return LEARNER_STATE_LABELS[state] || 'Không rõ';
}

/**
 * Resolve a human label for a lesson tag from the report's lessons list.
 */
export function lessonLabelByTag(lessons, tag) {
  if (!Array.isArray(lessons)) return tag;
  const hit = lessons.find((item) => item && item.tag === tag);
  return hit && hit.label ? hit.label : tag;
}

/**
 * Format excluded section keys to Vietnamese labels.
 */
export function formatExcludedSections(keys) {
  if (!Array.isArray(keys)) return '';
  return keys.map((key) => SECTION_LABELS[key] || key).filter(Boolean).join(', ');
}

/**
 * Classify errors returned by GET .../lesson-report into explicit UI error kinds.
 * Never exposes numeric details for 409 revision drift (FR-008).
 */
export function classifyLessonReportError(caught) {
  const err = isObj(caught) || caught instanceof Error ? caught : {};
  const status = typeof err.status === 'number' ? err.status : null;
  const detailObj = isObj(err.detail) ? err.detail : null;
  const code =
    typeof err.code === 'string'
      ? err.code
      : detailObj && typeof detailObj.code === 'string'
        ? detailObj.code
        : null;

  if (status === 409 || code === 'lesson_report_revision_drift') {
    return {
      kind: 'revision_drift',
      message: 'Bộ đề đã bị sửa sau khi giao bài nên báo cáo theo buổi không hiển thị số liệu.',
    };
  }
  if (status === 422 || code === 'lesson_report_not_applicable') {
    return {
      kind: 'not_applicable',
      message: 'Bài này không có báo cáo theo buổi',
    };
  }
  if (status === 404) {
    return {
      kind: 'not_found',
      message: 'Không tìm thấy bài giao trong lớp này',
    };
  }

  const rawMsg =
    caught instanceof Error && caught.message
      ? caught.message
      : detailObj && typeof detailObj.detail === 'string'
        ? detailObj.detail
        : typeof err.detail === 'string'
          ? err.detail
          : 'Không đọc được báo cáo theo buổi.';

  return {
    kind: 'network',
    message: rawMsg || 'Không đọc được báo cáo theo buổi.',
  };
}
