import { foldVietnamese } from './vi-fold.mjs';

const TEXT = (value) => typeof value === 'string' ? value.trim() : '';
const STATUS = new Set(['draft', 'published', 'archived']);
const MODE = new Set(['sequential', 'retake']);
const SECTION = new Set(['not_started', 'listening', 'reading', 'writing', 'done']);
const KIND = new Set(['reading', 'listening', 'writing']);
const CONTENT_STATUS_LABEL = Object.freeze({
  draft: 'Bản nháp',
  published: 'Đã publish',
  archived: 'Đã lưu trữ',
});

function sourceList(raw, keys) {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== 'object') return null;
  for (const key of keys) if (Array.isArray(raw[key])) return raw[key];
  return null;
}

export function normalizeExam(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = TEXT(raw.id);
  const status = TEXT(raw.status) || 'draft';
  const examMode = TEXT(raw.exam_mode) || 'sequential';
  const activeSection = TEXT(raw.active_section) || 'not_started';
  if (!id || !STATUS.has(status) || !MODE.has(examMode) || !SECTION.has(activeSection)) return null;
  return {
    id,
    code: TEXT(raw.code),
    title: TEXT(raw.title),
    status,
    examMode,
    isOpen: raw.is_open === true,
    activeSection,
    writingStartedAt: TEXT(raw.writing_started_at) || null,
    cohortId: TEXT(raw.cohort_id) || null,
    listeningTestId: TEXT(raw.listening_test_id) || null,
    readingTestId: TEXT(raw.reading_test_id) || null,
    writingTask1PromptId: TEXT(raw.writing_task1_prompt_id) || null,
    writingTask2PromptId: TEXT(raw.writing_task2_prompt_id) || null,
    totalMinutes: Number.isFinite(Number(raw.total_minutes)) ? Number(raw.total_minutes) : null,
    readingMinutes: Number.isFinite(Number(raw.reading_minutes)) ? Number(raw.reading_minutes) : null,
    writingMinutes: Number.isFinite(Number(raw.writing_minutes)) ? Number(raw.writing_minutes) : null,
    webExplanationMode: TEXT(raw.web_explanation_mode) || 'with_result',
    webExplanationsReleasedAt: TEXT(raw.web_explanations_released_at) || null,
  };
}

export function normalizeExamList(raw) {
  const source = sourceList(raw, ['exams']);
  if (!source) return null;
  const rows = [];
  const seen = new Set();
  let malformedCount = 0;
  for (const item of source) {
    const row = normalizeExam(item);
    if (!row || seen.has(row.id)) {
      malformedCount += 1;
      continue;
    }
    seen.add(row.id);
    rows.push(row);
  }
  return { rows, malformedCount };
}

export function normalizePickerList(raw, keys = []) {
  const source = sourceList(raw, keys);
  if (!source) return null;
  return source.filter((row) => row && typeof row === 'object' && TEXT(row.id));
}

/**
 * Same rule as exam_has_writing() in mock_exam_service.py: a custom exam without
 * a Writing prompt has no Writing step, unless the room already opened one.
 */
function examHasWriting(exam) {
  return Boolean(exam?.writingTask1PromptId || exam?.writingTask2PromptId
    || exam?.writingStartedAt || exam?.activeSection === 'writing'
    || (!exam?.listeningTestId && !exam?.readingTestId));
}

export function configuredSections(exam) {
  if (!exam) return ['not_started', 'done'];
  const out = ['not_started'];
  if (exam.listeningTestId) out.push('listening');
  if (exam.readingTestId) out.push('reading');
  if (examHasWriting(exam)) out.push('writing');
  out.push('done');
  return out;
}

export function nextExamSection(exam, fromSection) {
  const sections = configuredSections(exam);
  const index = sections.indexOf(TEXT(fromSection));
  return index >= 0 && index + 1 < sections.length ? sections[index + 1] : null;
}

export function retakeServableSkills(exam) {
  const out = [];
  if (exam?.listeningTestId) out.push('listening');
  if (exam?.readingTestId) out.push('reading');
  // Always: a make-up test is mostly Writing, and the room shows "No question
  // available" when the prompt is missing.
  out.push('writing');
  return out;
}

const TASK_TYPE_LABEL = Object.freeze({
  task1_academic: 'Task 1 Academic', task1_general: 'Task 1 General Training', task2: 'Task 2',
});

/** What a create-form option adds after the paper's title: size of a short paper, type of a Writing prompt. */
export function pickerRowDetail(row) {
  if (row?.task_type) return TASK_TYPE_LABEL[row.task_type] || row.task_type;
  if (row?.test_type !== 'mini') return '';
  const size = [
    Number.isInteger(row.passage_count) && `${row.passage_count} passage`,
    Number.isInteger(row.total_questions) && `${row.total_questions} câu`,
  ].filter(Boolean).join(', ');
  return size ? `đề ngắn (${size})` : 'đề ngắn';
}

/**
 * What the teacher should know when the picked papers are not the full IELTS
 * format. Information only: every combination can be saved and published.
 * Each argument is the picked row (null = slot not used).
 * @typedef {{ test_type?: string | null, task_type?: string | null }} PickedPaper
 * @param {{ listening?: PickedPaper | null, reading?: PickedPaper | null, writing1?: PickedPaper | null, writing2?: PickedPaper | null }} picked
 */
export function customExamNotes({ listening = null, reading = null, writing1 = null, writing2 = null }) {
  if (!listening && !reading && !writing1 && !writing2) return [];
  const notes = [];
  const short = [listening?.test_type === 'mini' && 'Listening', reading?.test_type === 'mini' && 'Reading'].filter(Boolean);
  if (short.length) notes.push(`${short.join(' và ')} là đề ngắn: học viên nhận số câu đúng, không quy đổi band.`);
  const tasks = [writing1, writing2].filter(Boolean);
  const kinds = new Set(tasks.map((row) => String(row.task_type || '').startsWith('task1') ? 'task1' : 'task2'));
  if (tasks.length && kinds.size < 2) {
    notes.push(`Writing chỉ có ${kinds.has('task1') ? 'Task 1' : 'Task 2'}: hệ thống không tự tính band Writing, giám khảo nhập band khi duyệt.`);
  }
  const absent = [!listening && 'Listening', !reading && 'Reading', !tasks.length && 'Writing'].filter(Boolean);
  if (absent.length) notes.push(`Không có phần ${absent.join(', ')}; phòng thi bỏ qua phần này.`);
  return notes;
}

export const EXAM_MINUTES_ERROR = 'Nhập số phút từ 1 đến 180.';
export const SHORT_PAPER_MINUTES_NOTE = 'Đề ngắn: kiểm lại số phút, web không tự đổi.';

/** Strict integer minutes in [1, 180], or null for blank, 0, negative, fractional, or > 180. */
export function parseExamMinutes(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= 180 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 180 ? parsed : null;
}

export function buildExamCreatePayload(form) {
  const code = TEXT(form?.code);
  const title = TEXT(form?.title);
  const examMode = MODE.has(TEXT(form?.examMode)) ? TEXT(form.examMode) : 'sequential';
  const cohortId = TEXT(form?.cohortId);
  if (!code || !title) return { ok: false, error: 'Nhập mã đề và tiêu đề.' };
  if (examMode === 'sequential' && !cohortId) {
    return { ok: false, error: 'Chọn lớp tham gia cho đề sequential.' };
  }
  const readingMinutes = parseExamMinutes(form?.readingMinutes);
  const writingMinutes = parseExamMinutes(form?.writingMinutes);
  const totalMinutes = parseExamMinutes(form?.totalMinutes);
  if (readingMinutes === null || writingMinutes === null || totalMinutes === null) {
    return { ok: false, error: EXAM_MINUTES_ERROR };
  }
  return {
    ok: true,
    value: {
      code,
      title,
      exam_mode: examMode,
      total_minutes: totalMinutes,
      reading_minutes: readingMinutes,
      writing_minutes: writingMinutes,
      listening_test_id: TEXT(form?.listeningTestId) || null,
      reading_test_id: TEXT(form?.readingTestId) || null,
      private_content_copy: true,
      listening_is_public: form?.listeningTestId ? false : null,
      reading_is_public: form?.readingTestId ? false : null,
      writing_task1_prompt_id: TEXT(form?.writingTask1PromptId) || null,
      writing_task2_prompt_id: TEXT(form?.writingTask2PromptId) || null,
      cohort_id: cohortId || null,
      web_explanation_mode: ['disabled', 'with_result', 'admin_release'].includes(TEXT(form?.webExplanationMode))
        ? TEXT(form.webExplanationMode) : 'disabled',
      post_test_capture_required: form?.postTestCaptureRequired !== false,
    },
  };
}

export function normalizeProgress(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const activeSection = TEXT(raw.active_section);
  if (!SECTION.has(activeSection)) return null;
  const source = raw.sections && typeof raw.sections === 'object' ? raw.sections : {};
  const sections = {};
  for (const key of ['listening', 'reading', 'writing']) {
    const row = source[key] && typeof source[key] === 'object' ? source[key] : {};
    sections[key] = {
      submitted: Math.max(0, Number.parseInt(String(row.submitted ?? 0), 10) || 0),
      total: Math.max(0, Number.parseInt(String(row.total ?? 0), 10) || 0),
    };
  }
  return { activeSection, sections };
}

export function normalizeAssignments(raw) {
  const source = sourceList(raw, ['assignments']);
  if (!source) return null;
  return source.flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const userId = TEXT(row.user_id);
    if (!userId) return [];
    return [{
      userId,
      studentName: TEXT(row.student_name) || userId,
      skills: Array.isArray(row.skills) ? row.skills.map(TEXT).filter((skill) => ['listening', 'reading', 'writing'].includes(skill)) : [],
      openFrom: TEXT(row.open_from) || null,
      openUntil: TEXT(row.open_until) || null,
    }];
  });
}

export function normalizeRetestSummary(raw) {
  const source = sourceList(raw?.students || raw, ['students']);
  if (!source) return null;
  return source.flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const userId = TEXT(row.user_id);
    if (!userId) return [];
    return [{
      userId,
      studentName: TEXT(row.student_name) || userId,
      skills: Array.isArray(row.skills) ? row.skills.map(TEXT).filter((skill) => ['listening', 'reading', 'writing'].includes(skill)) : [],
    }];
  });
}

export function mergeRetestCandidates(rows, servableSkills = ['listening', 'reading', 'writing']) {
  const allowed = new Set(servableSkills);
  const merged = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.userId) continue;
    const current = merged.get(row.userId) || {
      userId: row.userId,
      studentName: row.studentName || row.userId,
      skills: new Set(),
    };
    for (const skill of Array.isArray(row.skills) ? row.skills : []) {
      if (allowed.has(skill)) current.skills.add(skill);
    }
    merged.set(row.userId, current);
  }
  return [...merged.values()].map((row) => ({
    userId: row.userId,
    studentName: row.studentName,
    skills: ['listening', 'reading', 'writing'].filter((skill) => row.skills.has(skill)),
  }));
}

export function normalizeExamContent(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  const rows = raw.items.flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const id = TEXT(row.id);
    const kind = TEXT(row.kind);
    if (!id || !KIND.has(kind)) return [];
    return [{
      id,
      kind,
      code: TEXT(row.code),
      title: TEXT(row.title),
      status: TEXT(row.status),
      courseLevel: TEXT(row.course_level),
      cohortIds: Array.isArray(row.cohort_ids) ? row.cohort_ids.map(String) : [],
      examOnly: row.exam_only === true,
      isPublic: row.is_public === true,
      mockExams: Array.isArray(row.mock_exams) ? row.mock_exams.flatMap((item) => {
        if (!item || typeof item !== 'object' || !TEXT(item.id)) return [];
        return [{ id: TEXT(item.id), code: TEXT(item.code), title: TEXT(item.title), status: TEXT(item.status) }];
      }) : [],
      publicPracticeEnabled: row.public_practice_enabled === true,
      webExplanationMode: TEXT(row.web_explanation_mode) || 'disabled',
      webExplanationReady: row.web_explanation_ready === true,
      webExplanationState: TEXT(row.web_explanation_state) || 'unknown',
      webExplanationCount: row.web_explanation_count == null ? null : Math.max(0, Number(row.web_explanation_count) || 0),
      webExplanationReadyCount: row.web_explanation_ready_count == null ? null : Math.max(0, Number(row.web_explanation_ready_count) || 0),
      publishReady: row.publish_ready === true,
      readinessReason: TEXT(row.readiness_reason),
    }];
  });
  return {
    rows,
    total: Number.isInteger(raw.total) && raw.total >= rows.length ? raw.total : rows.length,
    totalComplete: raw.total_complete === true,
    levels: Array.isArray(raw.levels) ? raw.levels.map(TEXT).filter(Boolean) : [],
    levelsComplete: raw.levels_complete === true,
    failedLevelKinds: Array.isArray(raw.failed_level_kinds) ? raw.failed_level_kinds.map(TEXT).filter((kind) => KIND.has(kind)) : [],
    failedKinds: Array.isArray(raw.failed_kinds) ? raw.failed_kinds.map(TEXT).filter((kind) => KIND.has(kind)) : [],
  };
}

export function legacyExamContentPage(raw, query) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  const needle = foldVietnamese(TEXT(query?.get('q')).slice(0, 100));
  const attention = TEXT(query?.get('attention')) || 'all';
  const limit = Math.min(100, Math.max(1, Number(query?.get('limit')) || 25));
  const offset = Math.max(0, Number(query?.get('offset')) || 0);
  if (!['all', 'action', 'unassigned', 'no-level', 'draft'].includes(attention)) return null;
  const matches = raw.items.filter((row) => {
    if (!row || typeof row !== 'object') return false;
    if (needle && ![row.id, row.code, row.title, row.course_level]
      .some((field) => foldVietnamese(field).includes(needle))) return false;
    const level = TEXT(row.course_level);
    const status = TEXT(row.status);
    if (attention === 'no-level') return !level;
    if (attention === 'draft') return status === 'draft';
    if (attention === 'unassigned') return Array.isArray(row.mock_exams) && row.mock_exams.length === 0;
    if (attention === 'action') return status !== 'archived' && (
      (row.kind !== 'writing' && (status !== 'published' || row.publish_ready !== true))
      || !level || (Array.isArray(row.cohort_ids) && row.cohort_ids.length === 0)
    );
    return true;
  }).sort((left, right) => {
    const first = String(left.kind || '').localeCompare(String(right.kind || ''));
    if (first) return first;
    const leftKey = String(left.code || left.title || '').toLocaleLowerCase();
    const rightKey = String(right.code || right.title || '').toLocaleLowerCase();
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1
      : String(left.id || '') < String(right.id || '') ? -1
        : String(left.id || '') > String(right.id || '') ? 1 : 0;
  });
  return {
    ...raw,
    items: matches.slice(offset, offset + limit),
    total: matches.length,
    total_complete: false,
    levels_complete: false,
    failed_level_kinds: [],
  };
}

export function examContentStatusLabel(value) {
  return CONTENT_STATUS_LABEL[TEXT(value)] || 'Không rõ trạng thái';
}

export function filterContentByLevel(rows, level) {
  if (level === null) return rows;
  return rows.filter((row) => row.courseLevel === level);
}

// Mock windows are Vietnam wall time regardless of the admin's browser zone
// (Vietnam has no DST, so the offset is a fixed +07:00 as in Writing).
const VIETNAM_DATE_TIME_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function vietnamDateTimeIn(days, now = Date.now()) {
  const parts = Object.fromEntries(VIETNAM_DATE_TIME_PARTS
    .formatToParts(new Date(now + days * 86_400_000))
    .filter(({ type }) => type !== 'literal').map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function vietnamDateIn(days, now = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(now)).filter(({ type }) => type !== 'literal').map(({ type, value }) => [type, value]));
  const date = new Date(`${parts.year}-${parts.month}-${parts.day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + Math.trunc(Number(days) || 0));
  return date.toISOString().slice(0, 10);
}

export function vietnamLocalToIso(value) {
  const text = TEXT(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(text)) return null;
  const iso = `${text.length === 16 ? `${text}:00` : text}+07:00`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

const VIETNAM_DISPLAY = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function formatVietnamDateTime(value) {
  const date = new Date(TEXT(value));
  return Number.isNaN(date.getTime()) ? '' : VIETNAM_DISPLAY.format(date);
}
