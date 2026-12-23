function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function nullableText(value) {
  const out = text(value).trim();
  return out || null;
}

function finite(value) {
  if (value == null || value === '') return null;
  const out = Number(value);
  return Number.isFinite(out) ? out : null;
}

function count(value) {
  return Math.max(0, finite(value) || 0);
}

function fold(value) {
  return text(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLocaleLowerCase('vi-VN');
}

export function normalizeAssignmentsPayload(value) {
  const payload = object(value);
  if (!Array.isArray(payload.assignments)) return null;
  const assignments = payload.assignments.map((item) => {
    const row = object(item);
    const id = text(row.id);
    const skill = text(row.skill);
    if (!id || !['speaking', 'reading', 'listening', 'course', 'grammar'].includes(skill)) return null;
    const candidateProgress = row.progress == null ? null : object(row.progress);
    const rawProgress = candidateProgress
      && ['assigned', 'submitted', 'late', 'missing'].every((key) => finite(candidateProgress[key]) != null)
      ? candidateProgress : null;
    return {
      id,
      title: text(row.title) || 'Bài giao chưa đặt tên',
      skill,
      kind: row.kind === 'lesson' ? 'lesson' : 'daily',
      status: row.status === 'archived' ? 'archived' : 'published',
      due_at: nullableText(row.due_at),
      content_id: nullableText(row.content_id),
      content_config: object(row.content_config),
      recipient_scope: row.recipient_scope === 'subset' ? 'subset' : 'class',
      created_at: nullableText(row.created_at),
      timed_started_at: nullableText(row.timed_started_at),
      progress: rawProgress == null ? null : {
        assigned: count(rawProgress.assigned),
        submitted: count(rawProgress.submitted),
        late: count(rawProgress.late),
        missing: count(rawProgress.missing),
        no_account: count(rawProgress.no_account),
        left: count(rawProgress.left),
      },
    };
  }).filter(Boolean);
  return {
    assignments,
    reconcile_failed: payload.reconcile_failed === true,
    degraded: Array.isArray(payload.degraded) ? payload.degraded.map(text).filter(Boolean) : [],
  };
}

export function isOverdueAssignment(row, nowValue = Date.now()) {
  if (!row || row.status === 'archived') return false;
  const at = row.due_at ? Date.parse(row.due_at) : Number.NaN;
  return Number.isFinite(at) && at < nowValue;
}

export function assignmentSummary(assignments, nowValue = Date.now()) {
  const rows = Array.isArray(assignments) ? assignments : [];
  const dueSoon = nowValue + 48 * 60 * 60 * 1000;
  const isSoon = (row) => {
    const at = row?.due_at ? Date.parse(row.due_at) : Number.NaN;
    return row?.status !== 'archived' && Number.isFinite(at) && at >= nowValue && at <= dueSoon;
  };
  return {
    open: rows.filter((row) => row.status !== 'archived' && !isOverdueAssignment(row, nowValue)).length,
    dueSoon: rows.filter(isSoon).length,
    overdue: rows.filter((row) => isOverdueAssignment(row, nowValue)).length,
    closed: rows.filter((row) => row.status === 'archived').length,
  };
}

export function selectAssignments(assignments, filters = {}, nowValue = Date.now()) {
  const query = fold(text(filters.search).trim());
  const status = text(filters.status) || 'all';
  const soon = nowValue + 48 * 60 * 60 * 1000;
  return (Array.isArray(assignments) ? assignments : []).filter((row) => {
    const at = row.due_at ? Date.parse(row.due_at) : Number.NaN;
    const overdue = isOverdueAssignment(row, nowValue);
    const dueSoon = row.status !== 'archived' && Number.isFinite(at) && at >= nowValue && at <= soon;
    if (status === 'open' && (row.status === 'archived' || overdue)) return false;
    if (status === 'due-soon' && !dueSoon) return false;
    if (status === 'overdue' && !overdue) return false;
    if (status === 'archived' && row.status !== 'archived') return false;
    const cfg = object(row.content_config);
    const haystack = fold(`${row.title} ${row.skill} ${text(cfg.topic)} ${text(cfg.test_title)} ${text(cfg.lesson_id)}`);
    return !query || haystack.includes(query);
  });
}

/**
 * CLASS-GIVE-DUP-WARN-1 (#122 · D-473): find the first open (published) class
 * assignment targeting the exact same content as the current editor draft.
 * Returns null for lesson/speaking/course/grammar Diagnostic, archived rows,
 * null/missing assignments, or unselected content.
 */
export function openDuplicateOf(assignments, draft) {
  if (!Array.isArray(assignments) || !draft || draft.kind !== 'daily') return null;
  const skill = text(draft.skill);
  const contentId = text(draft.contentId);
  if (!contentId || !['reading', 'listening', 'grammar_lesson'].includes(skill)) return null;
  for (const row of assignments) {
    if (!row || row.status !== 'published') continue;
    if (skill === 'grammar_lesson') {
      const cfg = object(row.content_config);
      if (row.skill === 'grammar' && cfg.assignment_type === 'grammar_lesson' && text(cfg.lesson_id) === contentId) {
        return row;
      }
    } else if (row.skill === skill && text(row.content_id) === contentId) {
      return row;
    }
  }
  return null;
}

export function defaultVietnamDueDate(at = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false,
  }).formatToParts(at).reduce((out, part) => ({ ...out, [part.type]: part.value }), {});
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  if (Number(parts.hour) < 19) return day;
  const anchor = new Date(`${day}T12:00:00Z`);
  anchor.setUTCDate(anchor.getUTCDate() + 1);
  return anchor.toISOString().slice(0, 10);
}

export function homeworkDraft(at = new Date()) {
  return {
    kind: 'daily', skill: 'speaking', title: '', contentId: '', mode: 'practice', part: '1',
    questionMode: 'random', questionIds: [], dueDate: defaultVietnamDueDate(at), dueTime: '19:00',
    dueDays: '7', instructions: '', recipientScope: 'class', studentIds: [], passPct: '', retakeSize: '', completionMode: 'mastery', timeLimitMinutes: '', error: '',
    deliveryMode: 'standard', webExplanationMode: 'disabled', postTestCaptureRequired: true,
  };
}

const HOMEWORK_TITLE_MAX = 300;

/**
 * ADMIN-HOMEWORK-GIVE-NEXT-1 (#584 · D-692): mọi chỗ bỏ đề đang chọn đều đi qua
 * đây, để tên tự điền theo đề cũ không đi kèm đề mới. Tên đã sửa tay thì giữ.
 */
export function clearHomeworkContent(draft) {
  const autoTitle = text(draft.autoTitle);
  return {
    ...draft, contentId: '', questionIds: [], autoTitle: '', error: '',
    title: autoTitle && draft.title === autoTitle ? '' : draft.title,
  };
}

/** Chọn đề (hoặc bỏ chọn khi `item` rỗng) và tự điền tên bài theo tên đề. */
export function pickHomeworkContent(draft, item) {
  const next = {
    ...clearHomeworkContent(draft),
    passPct: '', retakeSize: '', completionMode: 'mastery', timeLimitMinutes: '',
    // Luyện kỹ năng: chỉ tích sẵn khi đúng bài này đủ transcript. Kho đề Listening
    // dùng `dictationMode`, là cách giao chứ không phải thuộc tính của đề nên giữ.
    dictationRequired: draft.dictationPreferred === true && item?.dictation_ready === true,
  };
  if (!item) return next;
  next.contentId = item.id;
  if (!text(next.title).trim()) {
    next.title = text(item.title).trim().slice(0, HOMEWORK_TITLE_MAX);
    next.autoTitle = next.title;
  }
  return next;
}

/**
 * Hộp giao bài kế tiếp cho cùng lớp: giữ cách giao vừa dùng, bỏ mọi thứ thuộc về
 * riêng đề trước. Hạn đã qua (giờ Việt Nam) về mặc định; học viên đã rời lớp bị
 * bỏ khỏi nhóm nhận nhưng phạm vi không bao giờ tự đổi sang cả lớp.
 */
export function nextHomeworkDraft(previous, members = [], at = new Date()) {
  const base = homeworkDraft(at);
  const inClass = new Set((Array.isArray(members) ? members : []).map((member) => member.student_id));
  const dueAt = previous.dueDate
    ? Date.parse(`${previous.dueDate}T${previous.dueTime || '19:00'}:00+07:00`) : Number.NaN;
  const keepDue = !previous.dueDate || dueAt > at.getTime();
  return {
    ...base,
    kind: previous.kind, skill: previous.skill, mode: previous.mode, part: previous.part,
    listeningLibrary: previous.listeningLibrary, drillGroup: previous.drillGroup,
    questionMode: previous.questionMode, deliveryMode: previous.deliveryMode,
    dictationMode: previous.dictationMode, dictationPreferred: previous.dictationPreferred,
    dueDays: previous.dueDays,
    dueDate: keepDue ? previous.dueDate : base.dueDate,
    dueTime: keepDue || previous.kind === 'lesson' ? previous.dueTime : base.dueTime,
    recipientScope: previous.recipientScope,
    studentIds: previous.studentIds.filter((id) => inClass.has(id)),
  };
}

export const EXPLANATION_NONE_MESSAGE = 'Đề này chưa có bộ lời giải tương tác nào gắn với đúng mã đề (0/40). Chọn “Không dùng lời giải tương tác”, hoặc gắn bộ lời giải cho đề này trước khi giao.';

export function validateHomeworkDraft(draft, catalog = [], questions = [], questionsPerGive = 1) {
  const title = text(draft?.title).trim();
  if (!title) return { ok: false, error: 'Nhập tên bài giao để tiếp tục.' };
  const contentId = text(draft?.contentId);
  const selected = (Array.isArray(catalog) ? catalog : []).find((item) => item.id === contentId);
  if (!contentId || !selected) return { ok: false, error: 'Chọn nội dung bài tập để tiếp tục.' };
  if (!selected.ready || (selected.already_given && selected.can_regive !== true)) return { ok: false, error: selected.reason || 'Nội dung này chưa giao được.' };
  if (selected.exam_only && draft.deliveryMode !== 'assigned_practice') {
    return { ok: false, error: 'Đề trong kho admin cần chọn “Giao luyện tập có kiểm soát”.' };
  }
  if (draft.recipientScope === 'subset' && !draft.studentIds?.length) return { ok: false, error: 'Chọn ít nhất một học viên nhận bài.' };
  // A paper with zero current explanation objects (e.g. a REVxx copy whose set is
  // still bound to the original Cambridge paper) cannot be approved on give.
  // Say so before the request instead of after an opaque database refusal.
  if (draft.webExplanationMode && draft.webExplanationMode !== 'disabled' && selected.explanation_state === 'none') {
    return { ok: false, error: EXPLANATION_NONE_MESSAGE };
  }
  if (draft.kind === 'lesson') {
    const dueDays = Number(draft.dueDays);
    if (!Number.isInteger(dueDays) || dueDays < 1 || dueDays > 90) return { ok: false, error: 'Số ngày được nộp phải từ 1 đến 90.' };
  }
  if (draft.kind !== 'lesson' && draft.dueDate) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(draft.dueDate);
    const parsed = match ? new Date(`${draft.dueDate}T00:00:00Z`) : null;
    if (!match || !parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== draft.dueDate) return { ok: false, error: 'Ngày hạn không hợp lệ.' };
  }
  if (draft.dueTime) {
    const match = /^(\d{2}):(\d{2})$/.exec(draft.dueTime);
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return { ok: false, error: 'Giờ hạn không hợp lệ.' };
  }
  const advancedVocabulary = selected.runtime === 'advanced_vocab';
  if (draft.skill === 'course' && !advancedVocabulary) {
    const completionMode = draft.completionMode === 'single_attempt' ? 'single_attempt' : 'mastery';
    const pass = draft.passPct === '' ? null : Number(draft.passPct);
    const retake = draft.retakeSize === '' ? null : Number(draft.retakeSize);
    const timeLimit = draft.timeLimitMinutes === '' ? null : Number(draft.timeLimitMinutes);
    if (completionMode === 'single_attempt' && selected.single_attempt_ready !== true) return { ok: false, error: 'Chế độ một lượt chỉ dùng cho bộ trắc nghiệm thuần.' };
    if (timeLimit != null && selected.single_attempt_ready !== true) return { ok: false, error: 'Giới hạn thời gian chỉ áp dụng cho bộ trắc nghiệm thuần.' };
    if (completionMode === 'mastery' && pass != null && (!Number.isInteger(pass) || pass < 50 || pass > 100)) return { ok: false, error: 'Ngưỡng đạt phải trong khoảng 50–100%.' };
    if (completionMode === 'mastery' && retake != null && (!Number.isInteger(retake) || retake < 5 || retake > 100)) return { ok: false, error: 'Số câu kiểm tra lại phải trong khoảng 5–100.' };
    if (timeLimit != null && (!Number.isInteger(timeLimit) || timeLimit < 1 || timeLimit > 720)) return { ok: false, error: 'Thời gian tối đa phải từ 1 đến 720 phút.' };
  }
  if (draft.questionMode === 'manual' && draft.skill === 'speaking' && draft.kind === 'daily') {
    const ready = new Set((Array.isArray(questions) ? questions : []).filter((item) => item.ready).map((item) => item.id));
    if (draft.questionIds.length !== questionsPerGive || draft.questionIds.some((id) => !ready.has(id))) {
      return { ok: false, error: `Chọn đúng ${questionsPerGive} câu đã sẵn sàng.` };
    }
  }
  if (draft.questionMode === 'manual' && draft.kind === 'lesson') {
    const ready = new Set((Array.isArray(questions) ? questions : []).filter((item) => item.ready).map((item) => item.id));
    if (!draft.questionIds.length || draft.questionIds.some((id) => !ready.has(id))) {
      return { ok: false, error: 'Chọn ít nhất một câu đã sẵn sàng trong bộ đề.' };
    }
  }
  const body = {
    skill: draft.kind === 'lesson' ? 'speaking' : draft.skill === 'grammar_lesson' ? 'grammar' : draft.skill,
    kind: draft.kind,
    title,
    content_id: contentId,
    due_time: draft.dueTime || null,
    instructions: nullableText(draft.instructions),
    student_ids: draft.recipientScope === 'subset' ? [...draft.studentIds] : null,
  };
  if (draft.kind === 'daily' && draft.skill === 'listening' && draft.listeningLibrary === 'drill') {
    if (draft.dictationRequired && !selected.dictation_ready) {
      return { ok: false, error: 'Bài này chưa đủ transcript để giao chép chính tả bắt buộc.' };
    }
    body.listening_skill_drill = true;
    body.dictation_required = draft.dictationRequired === true;
  }
  if (draft.kind === 'daily' && draft.skill === 'listening'
      && draft.listeningLibrary !== 'drill' && draft.deliveryMode === 'assigned_practice') {
    body.dictation_mode = ['optional', 'required'].includes(draft.dictationMode) ? draft.dictationMode : 'none';
  }
  if (draft.kind === 'lesson') {
    body.mode = draft.mode;
    body.due_days = Number(draft.dueDays);
    body.question_ids = draft.questionMode === 'manual' ? [...draft.questionIds] : null;
  } else {
    body.due_date = draft.dueDate || null;
    if (draft.skill === 'grammar') {
      body.content_id = null;
      body.grammar_length = contentId === 'master30-full' ? 'FULL' : 'QUICK';
      body.grammar_mode = 'REVIEW';
      body.grammar_module = 'GENERAL';
    }
    if (draft.skill === 'grammar_lesson') {
      body.content_id = null;
      body.grammar_lesson_id = contentId;
    }
    if (draft.skill === 'speaking') {
      body.topic = selected.title;
      body.mode = draft.mode;
      body.part = Number(draft.part);
      body.question_ids = draft.questionMode === 'manual' ? [...draft.questionIds] : null;
    }
    if (draft.skill === 'course' && !advancedVocabulary) {
      body.completion_mode = draft.completionMode === 'single_attempt' ? 'single_attempt' : 'mastery';
      if (body.completion_mode === 'mastery' && draft.passPct !== '') body.pass_pct = Number(draft.passPct);
      if (body.completion_mode === 'mastery' && draft.retakeSize !== '') body.retake_size = Number(draft.retakeSize);
      if (draft.timeLimitMinutes !== '') body.time_limit_minutes = Number(draft.timeLimitMinutes);
    }
    if (draft.skill === 'reading' || draft.skill === 'listening') {
      body.delivery_mode = draft.deliveryMode;
      body.web_explanation_mode = draft.webExplanationMode;
      body.post_test_capture_required = draft.webExplanationMode !== 'disabled'
        && draft.postTestCaptureRequired !== false;
    }
  }
  return { ok: true, body };
}

// Ngày theo giờ Việt Nam (DD/MM/YYYY) cho ghi chú "đã giao ngày …"; '' khi không đọc được.
export function vietnamDateLabel(value) {
  const date = new Date(text(value));
  if (!text(value) || Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric',
  }).format(date);
}

export function normalizeCatalog(value, kind, requestedSkill = '', requestedCohortId = '') {
  const payload = object(value);
  if (!Array.isArray(payload.items)) return null;
  if (kind === 'exam' && Array.isArray(payload.failed_kinds) && payload.failed_kinds.includes(requestedSkill)) return null;
  return payload.items.map((item) => {
    const row = object(item);
    const id = text(row.id);
    if (!id) return null;
    const cohortIds = Array.isArray(row.cohort_ids) ? row.cohort_ids.map(text).filter(Boolean) : [];
    const privatePaper = row.is_public === false || (row.is_public == null && row.exam_only === true);
    const scopeBlocked = kind === 'exam' && Boolean(requestedCohortId)
      && ((privatePaper && cohortIds.length === 0)
        || (cohortIds.length > 0 && !cohortIds.includes(requestedCohortId)));
    // The class-assignment screen already names the target class. Keep the
    // backend scope gate, but let the submit flow establish that scope through
    // the canonical /cohorts endpoint instead of forcing a second screen first.
    const already = row.already_given === true;
    // Backend nói nội dung nào giao lại được (bộ bài tập khoá) — khi đó "đã giao"
    // chỉ là ghi chú kèm ngày, không chặn chọn.
    const canRegive = already && row.can_regive === true;
    const lastGivenAt = nullableText(row.last_given_at);
    const givenDate = vietnamDateLabel(lastGivenAt);
    const runtime = nullableText(row.runtime);
    const published = row.is_published !== false;
    // Báo cáo săn lỗi #134: bộ từ vựng nâng cao chưa xuất bản vẫn `ready`, nên
    // validateHomeworkDraft cho giao dù đã hiện lý do "Chưa xuất bản để giao".
    const ready = (kind === 'exam' ? row.status === 'published' : row.ready === true)
      && !(runtime === 'advanced_vocab' && !published);
    let reason = null;
    if (already && !canRegive) reason = givenDate ? `Đã giao cho lớp này ngày ${givenDate}` : 'Đã giao cho lớp này';
    else if (runtime === 'advanced_vocab' && !published) reason = 'Chưa xuất bản để giao';
    else if (!ready) reason = kind === 'speaking' && row.voice_conflict === true
      ? 'Cần đồng bộ giọng đọc của chủ đề'
      : kind === 'speaking' && row.missing_audio === true
        ? 'Chủ đề chưa đủ bản đọc đề'
        : row.missing_audio ? `Thiếu audio cho ${count(row.missing_audio)} câu` : 'Đề đang draft hoặc chưa sẵn sàng';
    else if (scopeBlocked) reason = 'Sẽ gán phạm vi lớp khi giao';
    else if (kind === 'exam' && privatePaper) reason = 'Kho đề admin';
    else if (canRegive) reason = givenDate ? `Đã giao ngày ${givenDate} · giao lại được` : 'Đã từng giao · giao lại được';
    return {
      id, title: text(row.title) || 'Nội dung chưa đặt tên', code: nullableText(row.code),
      category: kind === 'speaking' ? nullableText(row.category) : null,
      part: finite(row.part), lesson_no: finite(row.lesson_no), ready, already_given: already,
      can_regive: canRegive, last_given_at: lastGivenAt,
      reason, exam_only: privatePaper, is_public: !privatePaper, cohort_ids: cohortIds,
      explanation_ready: row.web_explanation_ready === true,
      explanation_state: text(row.web_explanation_state) || 'unknown',
      explanation_count: row.web_explanation_count == null ? null : count(row.web_explanation_count),
      explanation_ready_count: row.web_explanation_ready_count == null ? null : count(row.web_explanation_ready_count),
      runtime,
      is_published: published,
      single_attempt_ready: row.single_attempt_ready === true,
    };
  }).filter(Boolean);
}

export function normalizeQuestions(value) {
  const payload = object(value);
  if (!Array.isArray(payload.items)) return null;
  return {
    questions_per_give: Math.max(1, finite(payload.questions_per_give) || payload.items.length || 1),
    items: payload.items.map((item) => {
      const row = object(item);
      const id = text(row.id);
      return id ? { id, text: text(row.question_text) || 'Câu hỏi chưa có nội dung', ready: row.giveable !== false && row.ready !== false, blocked_by: row.blocked_by === 'voice' ? 'voice' : row.blocked_by === 'audio' ? 'audio' : null, audio_url: nullableText(row.audio_url) } : null;
    }).filter(Boolean),
  };
}

export function dueParts(value) {
  if (!value) return { date: '', time: '19:00' };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { date: '', time: '19:00' };
  const options = { timeZone: 'Asia/Ho_Chi_Minh' };
  return {
    date: new Intl.DateTimeFormat('en-CA', { ...options, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date),
    time: new Intl.DateTimeFormat('en-GB', { ...options, hour: '2-digit', minute: '2-digit', hour12: false }).format(date),
  };
}

export function normalizeActionLog(value) {
  const payload = object(value);
  if (!Array.isArray(payload.actions)) return null;
  return {
    actions: payload.actions.map((item) => {
      const row = object(item);
      return {
        id: text(row.id) || `${text(row.created_at)}-${text(row.action)}`,
        action: text(row.action), created_at: nullableText(row.created_at), actor_email: nullableText(row.actor_email),
        assignment_title: nullableText(row.assignment_title), student_name: nullableText(row.student_name), details: object(row.details),
      };
    }),
    has_more: payload.has_more === true,
    next_before: nullableText(payload.next_before),
  };
}

/**
 * Build a whole-class copy-give payload for another cohort from the last
 * submitted assignment body, forcing `student_ids: null` (never omitting or
 * adding `recipient_scope`) and regenerating `give_request_id` only when the
 * original payload carried one.
 *
 * @param {Record<string, any>} body
 * @param {string} requestId
 * @returns {Record<string, any>}
 */
export function buildOtherClassGive(body, requestId) {
  const src = object(body);
  /** @type {Record<string, any>} */
  const next = {};
  for (const [key, val] of Object.entries(src)) {
    if (key === 'recipient_scope' || key === 'give_request_id') continue;
    next[key] = Array.isArray(val) ? [...val] : val;
  }
  next.student_ids = null;
  if (typeof src.give_request_id === 'string' && src.give_request_id.trim()) {
    next.give_request_id = requestId;
  }
  return next;
}
