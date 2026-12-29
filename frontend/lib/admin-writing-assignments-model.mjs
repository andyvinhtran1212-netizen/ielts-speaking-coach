import { foldVietnamese } from './vi-fold.mjs';
import { promptCourses } from './writing-prompt-courses.mjs';

const STATUSES = new Set(['pending', 'in_progress', 'submitted', 'graded', 'delivered']);
const TASK_TYPES = new Set(['task1_academic', 'task1_general', 'task2']);
const objectOf = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
const textOf = (value) => typeof value === 'string' ? value.trim() : '';
const optionalText = (value) => textOf(value) || null;
const dateOf = (value) => {
  const text = optionalText(value);
  return text && !Number.isNaN(Date.parse(text)) ? text : null;
};

export function normalizeAssignment(raw) {
  const row = objectOf(raw);
  if (!row) return null;
  const id = textOf(row.id);
  const promptId = textOf(row.prompt_id);
  const studentId = textOf(row.student_id);
  const status = textOf(row.status);
  if (!id || !promptId || !studentId || !STATUSES.has(status)) return null;
  const promptRaw = Array.isArray(row.writing_prompts) ? row.writing_prompts[0] : row.writing_prompts;
  const studentRaw = Array.isArray(row.students) ? row.students[0] : row.students;
  const prompt = objectOf(promptRaw);
  const student = objectOf(studentRaw);
  const taskType = optionalText(prompt?.task_type);
  if (taskType && !TASK_TYPES.has(taskType)) return null;
  const minutes = row.time_limit_minutes == null ? null : Number(row.time_limit_minutes);
  if (minutes != null && (!Number.isInteger(minutes) || minutes < 1 || minutes > 180)) return null;
  if (Boolean(row.is_timed) !== (minutes != null)) return null;
  return {
    id, promptId, studentId, status,
    groupId: optionalText(row.assignment_group_id),
    cohortId: optionalText(row.cohort_id),
    name: optionalText(row.name),
    deadline: dateOf(row.deadline),
    instructions: optionalText(row.instructions),
    createdAt: dateOf(row.created_at),
    startedAt: dateOf(row.started_at),
    submittedAt: dateOf(row.submitted_at),
    gradedAt: dateOf(row.graded_at),
    deliveredAt: dateOf(row.delivered_at),
    essayId: optionalText(row.essay_id),
    allowSoftCheck: Boolean(row.allow_soft_check),
    isTimed: Boolean(row.is_timed),
    timeLimitMinutes: minutes,
    autoSubmitted: Boolean(row.auto_submitted),
    promptTitle: optionalText(prompt?.title),
    taskType,
    difficulty: optionalText(prompt?.difficulty),
    studentName: optionalText(student?.full_name),
    studentCode: optionalText(student?.student_code),
  };
}

/**
 * BL-05 — the guarded DELETE (A-08) only accepts a give the student has not
 * started: pending, no started_at, no essay. A draft can still make it 409,
 * so this only decides whether to offer the action, never the outcome.
 */
export function isAssignmentDeletable(row) {
  return Boolean(row) && row.status === 'pending' && !row.startedAt && !row.essayId;
}

/**
 * D-074 (WR-ADMIN-EXTEND-1) — only unsubmitted assignments can change deadline.
 */
export function isAssignmentDeadlineEditable(row) {
  return Boolean(row) && (row.status === 'pending' || row.status === 'in_progress');
}

const VN_WALL_TIME_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function vietnamDateParts(iso) {
  if (!iso || typeof iso !== 'string') return { date: '', time: '19:00' };
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return { date: '', time: '19:00' };
  const parts = Object.fromEntries(
    VN_WALL_TIME_FORMAT.formatToParts(parsed).map((part) => [part.type, part.value]),
  );
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${hour}:${parts.minute}`,
  };
}

export function vietnamWallTimeToIso(date, time) {
  const dateStr = typeof date === 'string' ? date.trim() : '';
  const timeStr = typeof time === 'string' ? time.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return { ok: false, error: 'Vui lòng chọn ngày hạn nộp hợp lệ.' };
  }
  if (!/^\d{2}:\d{2}$/.test(timeStr)) {
    return { ok: false, error: 'Vui lòng chọn giờ hạn nộp hợp lệ (giờ Việt Nam).' };
  }
  const iso = `${dateStr}T${timeStr}:00+07:00`;
  const roundTrip = vietnamDateParts(iso);
  if (roundTrip.date !== dateStr || roundTrip.time !== timeStr) {
    return { ok: false, error: 'Ngày hoặc giờ hạn nộp không hợp lệ.' };
  }
  return { ok: true, deadline: iso };
}

export function buildAssignmentDeadlinePatch({ clear = false, date = '', time = '' } = {}) {
  if (clear) return { ok: true, body: { deadline: null } };
  const converted = vietnamWallTimeToIso(date, time);
  if (!converted.ok) return converted;
  return { ok: true, body: { deadline: converted.deadline } };
}

export function cohortDeadlineExtendWarning(row) {
  return row?.cohortId ? 'Gia hạn riêng cho học viên này; các bạn khác trong lớp giữ hạn cũ.' : null;
}

/** BL-18 — `POST …/duplicates-preview` → { studentCount, duplicateStudentIds } or null. */
export function normalizeDuplicatesPreview(raw) {
  const payload = objectOf(raw);
  const count = payload?.student_count;
  const ids = payload?.duplicate_student_ids;
  if (!Number.isInteger(count) || count < 0 || !Array.isArray(ids) || !ids.every((id) => textOf(id))) return null;
  return { studentCount: count, duplicateStudentIds: [...new Set(ids.map(textOf))] };
}

export function normalizeAssignmentList(raw) {
  const payload = objectOf(raw);
  if (!payload || !Array.isArray(payload.assignments) || typeof payload.capped !== 'boolean') return null;
  const seen = new Set();
  const rows = payload.assignments.map(normalizeAssignment).filter((row) => row && !seen.has(row.id) && seen.add(row.id));
  return { rows, capped: payload.capped, malformedCount: payload.assignments.length - rows.length };
}

export function normalizePromptOptions(raw) {
  const payload = objectOf(raw);
  if (!payload || !Array.isArray(payload.prompts)) return null;
  const rows = payload.prompts.map((item) => {
    const row = objectOf(item); const id = textOf(row?.id); const title = textOf(row?.title); const taskType = textOf(row?.task_type);
    return id && title && TASK_TYPES.has(taskType) ? { id, title, taskType, difficulty: optionalText(row?.difficulty), courses: promptCourses(row?.tags) } : null;
  }).filter(Boolean);
  return { rows, malformedCount: payload.prompts.length - rows.length, capped: payload.prompts.length >= 500 };
}

export function normalizeStudentOptions(raw) {
  if (!Array.isArray(raw)) return null;
  const rows = raw.map((item) => {
    const row = objectOf(item); const id = textOf(row?.id);
    return id ? { id, name: optionalText(row?.full_name), code: optionalText(row?.student_code), cohortId: optionalText(row?.cohort_id) } : null;
  }).filter(Boolean);
  return { rows, malformedCount: raw.length - rows.length };
}

export function normalizeCohortOptions(raw) {
  const payload = objectOf(raw);
  if (!payload || !Array.isArray(payload.cohorts)) return null;
  const rows = payload.cohorts.map((item) => {
    const row = objectOf(item); const id = textOf(row?.id); const name = textOf(row?.name); const studentCount = Number(row?.student_count);
    return id && name && Number.isInteger(studentCount) && studentCount >= 0 ? { id, name, studentCount } : null;
  }).filter(Boolean);
  return { rows, malformedCount: payload.cohorts.length - rows.length };
}

export function normalizePromptDetail(raw, expectedId) {
  const parsed = normalizePromptOptions({ prompts: [raw] });
  const row = parsed?.rows?.[0] || null;
  return row?.id === textOf(expectedId) ? row : null;
}

export function normalizeStudentDetail(raw, expectedId) {
  const parsed = normalizeStudentOptions([raw]);
  const row = parsed?.rows?.[0] || null;
  return row?.id === textOf(expectedId) ? row : null;
}

export function normalizeCohortDetail(raw, expectedId) {
  const payload = objectOf(raw);
  const parsed = normalizeCohortOptions({ cohorts: [payload?.cohort] });
  const row = parsed?.rows?.[0] || null;
  return row?.id === textOf(expectedId) ? row : null;
}

export function assignmentFilters(raw = {}) {
  const status = STATUSES.has(textOf(raw.status)) ? textOf(raw.status) : 'all';
  return { status, cohort: textOf(raw.cohort), q: textOf(raw.q).slice(0, 120) };
}

export function assignmentPrefill(raw = {}) {
  const studentId = textOf(raw.studentId || raw.assign_student).slice(0, 128);
  const cohortId = textOf(raw.cohortId || raw.assign_cohort).slice(0, 128);
  const promptId = textOf(raw.promptId || raw.prompt_id).slice(0, 128);
  return {
    studentId: studentId && !cohortId ? studentId : '',
    cohortId: cohortId && !studentId ? cohortId : '',
    promptId,
    conflict: Boolean(studentId && cohortId),
  };
}

export function assignmentHref(filters, prefill = {}) {
  const normalized = assignmentFilters(filters); const params = new URLSearchParams();
  if (textOf(filters?.view) === 'so-giao') params.set('view', 'so-giao');
  if (normalized.status !== 'all') params.set('status', normalized.status);
  if (normalized.cohort) params.set('cohort', normalized.cohort);
  if (normalized.q) params.set('q', normalized.q);
  const target = assignmentPrefill(prefill);
  if (!target.conflict && target.studentId) params.set('assign_student', target.studentId);
  if (!target.conflict && target.cohortId) params.set('assign_cohort', target.cohortId);
  if (target.promptId) params.set('prompt_id', target.promptId);
  const query = params.toString(); return `/admin/writing/assignments${query ? `?${query}` : ''}`;
}

export function assignmentMatches(row, query) {
  const needle = foldVietnamese(textOf(query));
  if (!needle) return true;
  return foldVietnamese([row.name, row.promptTitle, row.studentName, row.studentCode].filter(Boolean).join(' ')).includes(needle);
}

export function filterAssignmentPrompts(prompts, promptCourse, promptQuery) {
  const needle = foldVietnamese(promptQuery);
  return (Array.isArray(prompts) ? prompts : []).filter((item) => (
    (!promptCourse || (promptCourse === 'unassigned' ? !item.courses.length : item.courses.includes(promptCourse)))
    && (!needle || foldVietnamese(`${item.title} ${item.taskType}`).includes(needle))
  ));
}

export function filterAssignmentStudents(students, studentQuery) {
  const needle = foldVietnamese(studentQuery);
  return (Array.isArray(students) ? students : []).filter((item) => (
    !needle || foldVietnamese(`${item.name || ''} ${item.code || ''}`).includes(needle)
  ));
}

export function groupAssignments(rows) {
  const groups = []; const byKey = new Map();
  for (const row of rows || []) {
    const key = row.groupId ? `group:${row.groupId}` : `single:${row.id}`;
    if (!byKey.has(key)) { const group = { key, groupId: row.groupId, name: row.name, createdAt: row.createdAt, rows: [] }; byKey.set(key, group); groups.push(group); }
    byKey.get(key).rows.push(row);
  }
  return groups;
}

export function validateAssignmentDraft(draft, promptCount, studentCount, cohortStudentCount) {
  if (!Number.isInteger(promptCount) || promptCount < 1) return { ok: false, error: 'Chọn ít nhất một đề Writing.' };
  if (promptCount > 20) return { ok: false, error: 'Mỗi lần chỉ được giao tối đa 20 đề.' };
  if (draft.mode === 'cohort') {
    if (!textOf(draft.cohortId)) return { ok: false, error: 'Chọn một lớp để tiếp tục.' };
    if (!Number.isInteger(cohortStudentCount) || cohortStudentCount < 1) return { ok: false, error: 'Lớp này chưa có học viên; không thể giao bài.' };
  } else {
    if (!Number.isInteger(studentCount) || studentCount < 1) return { ok: false, error: 'Chọn ít nhất một học viên.' };
    if (studentCount > 100) return { ok: false, error: 'Mỗi lần chỉ được giao tối đa 100 học viên.' };
  }
  const minutes = draft.isTimed ? Number(draft.timeLimitMinutes) : null;
  if (draft.isTimed && (!Number.isInteger(minutes) || minutes < 1 || minutes > 180)) return { ok: false, error: 'Thời gian bấm giờ thi thử phải từ 1 đến 180 phút.' };
  const deadline = textOf(draft.deadline);
  // datetime-local is Vietnam wall time, including when the admin is abroad.
  const deadlineIso = deadline ? `${deadline}:00+07:00` : null;
  if (deadline && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(deadline) || Number.isNaN(Date.parse(deadlineIso)))) return { ok: false, error: 'Hạn nộp không hợp lệ.' };
  return { ok: true, expectedCount: promptCount * (draft.mode === 'cohort' ? cohortStudentCount : studentCount), timeLimitMinutes: minutes, deadline: deadlineIso };
}

export function normalizeCreateReceipt(raw, expectedCount, requestId = '') {
  const payload = objectOf(raw); const count = Number(payload?.count); const groupId = textOf(payload?.group_id);
  if (!payload || !Number.isInteger(count) || count !== expectedCount || !groupId || !Array.isArray(payload.created) || payload.created.length !== count || !Array.isArray(payload.duplicates_warning)) return null;
  const ids = payload.created.map((item) => textOf(objectOf(item)?.id));
  if (ids.some((id) => !id) || new Set(ids).size !== count) return null;
  return { requestId: optionalText(requestId), assignmentIds: ids, firstId: ids[0], groupId, createdCount: count, duplicateStudentIds: payload.duplicates_warning.map(textOf).filter(Boolean) };
}

export function normalizeFanoutReceipt(raw, expectedStudents, expectedCount, requestId = '') {
  const payload = objectOf(raw); const students = Number(payload?.student_count); const count = Number(payload?.created_count); const groupId = textOf(payload?.group_id);
  if (!payload || students !== expectedStudents || count !== expectedCount || !groupId || !Array.isArray(payload.assignment_ids) || payload.assignment_ids.length !== count || !Array.isArray(payload.duplicates_warning)) return null;
  const ids = payload.assignment_ids.map(textOf);
  if (ids.some((id) => !id) || new Set(ids).size !== count) return null;
  return { requestId: optionalText(requestId), assignmentIds: ids, firstId: ids[0], groupId, createdCount: count, duplicateStudentIds: payload.duplicates_warning.map(textOf).filter(Boolean) };
}

export function receiptMatchesVerification(raw, receipt) {
  const payload = objectOf(raw); const requestId = textOf(payload?.request_id); const groupId = textOf(payload?.group_id); const expectedCount = Number(payload?.expected_count);
  if (!payload || !receipt?.requestId || requestId !== receipt.requestId || groupId !== receipt.groupId || expectedCount !== receipt.createdCount || !Array.isArray(payload.assignment_ids)) return null;
  const ids = payload.assignment_ids.map(textOf);
  if (ids.some((id) => !id) || ids.length !== receipt.createdCount || new Set(ids).size !== ids.length) return null;
  const expected = [...receipt.assignmentIds].sort(); const current = [...ids].sort();
  return expected.every((id, index) => id === current[index]) ? { requestId, groupId, assignmentIds: current } : null;
}

export function normalizeStoredAssignmentReceipt(raw) {
  const value = objectOf(raw); const requestId = textOf(value?.requestId); const firstId = textOf(value?.firstId); const groupId = textOf(value?.groupId); const createdCount = Number(value?.createdCount);
  const assignmentIds = Array.isArray(value?.assignmentIds) ? value.assignmentIds.map(textOf) : [];
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) || !firstId || !groupId || !Number.isInteger(createdCount) || createdCount < 1 || assignmentIds.length !== createdCount || assignmentIds.some((id) => !id) || new Set(assignmentIds).size !== createdCount || assignmentIds[0] !== firstId || !Array.isArray(value?.duplicateStudentIds)) return null;
  return { requestId, assignmentIds, firstId, groupId, createdCount, duplicateStudentIds: value.duplicateStudentIds.map(textOf).filter(Boolean) };
}

export function isDefinitiveClientRejection(status) {
  return Number.isInteger(status) && status >= 400 && status < 500 && ![408, 425, 429].includes(status);
}

export function normalizeStoredAssignmentRequest(raw) {
  const value = objectOf(raw); const requestId = textOf(value?.requestId); const path = textOf(value?.path); const body = objectOf(value?.body); const mode = textOf(value?.mode); const expectedStudents = Number(value?.expectedStudents); const expectedCount = Number(value?.expectedCount);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) return null;
  if (body?.request_id !== requestId || !['individual', 'cohort'].includes(mode)) return null;
  if ((mode === 'individual' && path !== '/admin/writing/assignments') || (mode === 'cohort' && path !== '/admin/writing/assignments/fan-out')) return null;
  if (!Number.isInteger(expectedStudents) || expectedStudents < 1 || expectedStudents > 10000 || !Number.isInteger(expectedCount) || expectedCount < 1 || expectedCount > 200000) return null;
  if (!Array.isArray(body.prompt_ids) || body.prompt_ids.length < 1 || body.prompt_ids.length > 20) return null;
  if (mode === 'individual' && (!Array.isArray(body.student_ids) || body.student_ids.length !== expectedStudents || expectedStudents > 100)) return null;
  if (mode === 'cohort' && !textOf(body.cohort_id)) return null;
  return { requestId, path, body, mode, expectedStudents, expectedCount };
}
