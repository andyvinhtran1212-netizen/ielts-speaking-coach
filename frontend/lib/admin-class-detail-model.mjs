import { foldVietnamese } from './vi-fold.mjs';

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function nullableText(value) {
  const valueText = text(value).trim();
  return valueText || null;
}

function nullableNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function normalizeRosterPayload(value, cohortId) {
  const payload = object(value);
  const rawCohort = object(payload.cohort);
  const id = text(rawCohort.id);
  if (!id || (text(cohortId) && id !== text(cohortId)) || !Array.isArray(payload.members)) return null;
  const rawMembers = payload.members;
  const members = rawMembers.map((item) => {
    const row = object(item);
    const studentId = text(row.student_id);
    if (!studentId) return null;
    return {
      student_id: studentId,
      student_code: nullableText(row.student_code),
      name: text(row.name) || 'Học viên chưa đặt tên',
      user_id: nullableText(row.user_id),
      sessions: nullableNumber(row.sessions),
      sessions_completed: nullableNumber(row.sessions_completed),
      last_active: nullableText(row.last_active),
      ai_cost_usd: nullableNumber(row.ai_cost_usd),
    };
  }).filter(Boolean);
  return {
    cohort: {
      id,
      name: text(rawCohort.name) || 'Lớp chưa đặt tên',
      code_prefix: nullableText(rawCohort.code_prefix),
      description: nullableText(rawCohort.description),
      course_id: nullableText(rawCohort.course_id),
      is_active: rawCohort.is_active === true,
    },
    member_count: nullableNumber(payload.member_count) ?? rawMembers.length,
    discarded_member_count: rawMembers.length - members.length,
    members,
  };
}

export function normalizeCourseOptions(value) {
  const payload = object(value);
  return (Array.isArray(payload.courses) ? payload.courses : []).map((item) => {
    const row = object(item);
    const id = text(row.id);
    return id ? {
      id,
      code: text(row.code),
      name: text(row.name) || 'Khoá chưa đặt tên',
      is_active: row.is_active !== false,
    } : null;
  }).filter(Boolean);
}

export function selectRoster(members, filters = {}) {
  const query = foldVietnamese(text(filters.search));
  const account = text(filters.account) || 'all';
  return (Array.isArray(members) ? members : []).filter((member) => {
    if (account === 'activated' && !member.user_id) return false;
    if (account === 'unactivated' && member.user_id) return false;
    return !query || foldVietnamese(`${member.name} ${member.student_code || ''}`).includes(query);
  });
}

export function rosterSummary(members) {
  const rows = Array.isArray(members) ? members : [];
  const activated = rows.filter((member) => member.user_id).length;
  return { total: rows.length, activated, unactivated: rows.length - activated };
}

export function normalizeLessonsPayload(value) {
  const payload = object(value);
  return (Array.isArray(payload.lessons) ? payload.lessons : []).map((item) => {
    const row = object(item);
    const id = text(row.id);
    if (!id) return null;
    const attachments = (Array.isArray(row.attachments) ? row.attachments : []).map((itemAttachment) => {
      const attachment = object(itemAttachment);
      const label = text(attachment.label).trim();
      const url = text(attachment.url).trim();
      return label || url ? { label, url, is_safe: Boolean(label && /^https?:\/\//i.test(url)) } : null;
    }).filter(Boolean);
    return {
      id,
      title: text(row.title) || 'Buổi học chưa đặt tên',
      lesson_no: nullableNumber(row.lesson_no),
      lesson_date: nullableText(row.lesson_date),
      body_md: nullableText(row.body_md),
      attachments,
      is_published: Boolean(row.is_published),
      created_at: nullableText(row.created_at),
      updated_at: nullableText(row.updated_at),
    };
  }).filter(Boolean);
}

/** @param {Record<string, any> | null} [lesson] */
export function lessonDraft(lesson = null) {
  const attachments = Array.isArray(lesson?.attachments) ? lesson.attachments.map((item) => ({ ...item })) : [];
  return {
    id: lesson?.id || null,
    title: lesson?.title || '',
    lessonNo: lesson?.lesson_no == null ? '' : String(lesson.lesson_no),
    lessonDate: lesson?.lesson_date ? String(lesson.lesson_date).slice(0, 10) : '',
    body: lesson?.body_md || '',
    attachments,
    attachmentsTouched: false,
    isPublished: Boolean(lesson?.is_published),
    error: '',
    baseline: lesson?.id ? {
      title: text(lesson.title).trim(),
      lesson_no: lesson.lesson_no == null || String(lesson.lesson_no).trim() === '' ? null : Number(lesson.lesson_no),
      lesson_date: nullableText(lesson.lesson_date ? String(lesson.lesson_date).slice(0, 10) : ''),
      body_md: nullableText(lesson.body_md),
      is_published: Boolean(lesson.is_published),
      attachments: attachments.map((attachment) => ({
        label: text(attachment.label).trim(),
        url: text(attachment.url).trim(),
      })).filter((attachment) => attachment.label && attachment.url),
    } : null,
  };
}

/** @param {Array<{label?: string, url?: string}>} left @param {Array<{label?: string, url?: string}>} right */
export function sameAttachments(left, right) {
  if (left.length !== right.length) return false;
  return left.every((item, index) => item.label === right[index]?.label && item.url === right[index]?.url);
}

/**
 * Mục 1260: diff normalized lesson PATCH body against the baseline snapshot
 * captured when the edit dialog opened. Never sends untouched fields.
 */
export function changedLessonBody(draft) {
  const validation = validateLessonDraft(draft);
  if (!validation.ok || !validation.body) return validation;
  const baseline = draft?.baseline;
  if (!baseline || !draft?.id) return { ...validation, changed: true };
  /** @type {Record<string, any>} */
  const body = {};
  for (const key of ['title', 'lesson_no', 'lesson_date', 'body_md', 'is_published']) {
    if (validation.body[key] !== baseline[key]) body[key] = validation.body[key];
  }
  if (draft.attachmentsTouched && Array.isArray(validation.body.attachments)) {
    const baseAttachments = Array.isArray(baseline.attachments) ? baseline.attachments : [];
    if (!sameAttachments(validation.body.attachments, baseAttachments)) {
      body.attachments = validation.body.attachments;
    }
  }
  return { ok: true, body, changed: Object.keys(body).length > 0 };
}

export function validateLessonDraft(draft) {
  const title = text(draft?.title).trim();
  if (!title) return { ok: false, error: 'Nhập tiêu đề buổi học để tiếp tục.' };
  const lessonNoText = text(draft?.lessonNo).trim();
  const lessonNo = lessonNoText ? Number(lessonNoText) : null;
  if (lessonNo != null && (!Number.isInteger(lessonNo) || lessonNo < 1)) {
    return { ok: false, error: 'Số buổi phải là số nguyên từ 1 trở lên.' };
  }
  const attachments = Array.isArray(draft?.attachments) ? draft.attachments : [];
  for (const [index, attachment] of (draft?.attachmentsTouched ? attachments : []).entries()) {
    const label = text(attachment?.label).trim();
    const url = text(attachment?.url).trim();
    if (!label && !url) continue;
    if (!label || !url) return { ok: false, error: `Tài liệu ${index + 1} cần đủ tên và đường dẫn.` };
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: `Tài liệu ${index + 1} dùng liên kết cũ. Hãy đổi sang http:// hoặc https://, hoặc xóa tài liệu này.` };
  }
  const body = {
    title,
    lesson_no: lessonNo,
    lesson_date: nullableText(draft.lessonDate),
    body_md: nullableText(draft.body),
    is_published: Boolean(draft.isPublished),
  };
  if (draft?.attachmentsTouched) {
    body.attachments = attachments.map((attachment) => ({
      label: text(attachment.label).trim(), url: text(attachment.url).trim(),
    })).filter((attachment) => attachment.label && attachment.url);
  }
  return {
    ok: true,
    body,
  };
}

export function normalizeProgressPayload(value) {
  const payload = object(value);
  const degraded = (Array.isArray(payload.degraded) ? payload.degraded : []).filter((item) => typeof item === 'string');
  const students = (Array.isArray(payload.students) ? payload.students : []).map((item) => {
    const row = object(item);
    const id = text(row.student_id);
    if (!id) return null;
    const rawSkills = object(row.skills);
    const skills = {};
    for (const key of ['speaking', 'writing', 'reading', 'listening']) {
      const raw = rawSkills[key];
      if (raw == null) { skills[key] = null; continue; }
      const skill = object(raw);
      skills[key] = {
        attempts: Math.max(0, nullableNumber(skill.attempts) || 0),
        last_activity: nullableText(skill.last_activity),
        last_band: nullableNumber(skill.last_band),
        recent_bands: (Array.isArray(skill.recent_bands) ? skill.recent_bands : []).map(nullableNumber).filter((band) => band != null),
      };
    }
    const rawHomework = row.homework == null ? null : object(row.homework);
    return {
      student_id: id,
      student_code: nullableText(row.student_code),
      name: text(row.name) || 'Học viên chưa đặt tên',
      activated: Boolean(row.activated),
      target_band: nullableNumber(row.target_band),
      skills,
      homework: rawHomework == null ? null : {
        assigned: Math.max(0, nullableNumber(rawHomework.assigned) || 0),
        submitted: Math.max(0, nullableNumber(rawHomework.submitted) || 0),
        late: Math.max(0, nullableNumber(rawHomework.late) || 0),
        missing: Math.max(0, nullableNumber(rawHomework.missing) || 0),
        on_time_pct: nullableNumber(rawHomework.on_time_pct),
      },
    };
  }).filter(Boolean);
  return { students, degraded };
}

export function latestSkillActivity(skills) {
  const stamps = Object.values(object(skills)).map((skill) => object(skill).last_activity).filter(Boolean);
  const parsed = stamps.map((stamp) => ({ stamp, time: Date.parse(stamp) })).filter((item) => Number.isFinite(item.time));
  return parsed.sort((left, right) => right.time - left.time)[0]?.stamp || null;
}

function skillActivityMeta(skills) {
  const skillMap = object(skills);
  const known = Object.values(skillMap).some((skill) => skill != null);
  const stamp = latestSkillActivity(skillMap);
  const time = stamp ? Date.parse(stamp) : NaN;
  return { known, time: Number.isFinite(time) ? time : null };
}

export function unsubmittedHomeworkCount(homework) {
  if (!homework) return null;
  return Math.max(0, homework.assigned - homework.submitted);
}

export function selectProgressRows(students, options = {}) {
  const rows = Array.isArray(students) ? students : [];
  const filter = text(options.filter) || 'all';
  const sort = text(options.sort) || 'default';
  const filtered = rows
    .filter((row) => filter !== 'unsubmitted' || (unsubmittedHomeworkCount(row?.homework) ?? 0) > 0)
    .map((row, index) => ({ row, index }));

  if (sort === 'missing_desc') {
    filtered.sort((left, right) => {
      const aCount = unsubmittedHomeworkCount(left.row?.homework);
      const bCount = unsubmittedHomeworkCount(right.row?.homework);
      const aRank = aCount == null ? 2 : aCount > 0 ? 0 : 1;
      const bRank = bCount == null ? 2 : bCount > 0 ? 0 : 1;
      if (aRank !== bRank) return aRank - bRank;
      if (aRank === 0 && aCount !== bCount) return bCount - aCount;
      if (aRank === 0 && left.row.homework.missing !== right.row.homework.missing) {
        return right.row.homework.missing - left.row.homework.missing;
      }
      return left.index - right.index;
    });
  } else if (sort === 'activity_desc' || sort === 'activity_asc') {
    const asc = sort === 'activity_asc';
    filtered.sort((left, right) => {
      const a = skillActivityMeta(left.row?.skills);
      const b = skillActivityMeta(right.row?.skills);
      const aGroup = !a.known ? 2 : a.time == null ? (asc ? 0 : 1) : (asc ? 1 : 0);
      const bGroup = !b.known ? 2 : b.time == null ? (asc ? 0 : 1) : (asc ? 1 : 0);
      if (aGroup !== bGroup) return aGroup - bGroup;
      if (a.time != null && b.time != null && a.time !== b.time) {
        return asc ? a.time - b.time : b.time - a.time;
      }
      return left.index - right.index;
    });
  }

  return filtered.map((item) => item.row);
}

function formatReminderDayMonth(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now());
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
  }).formatToParts(date);
  const day = parts.find((part) => part.type === 'day')?.value || '';
  const month = parts.find((part) => part.type === 'month')?.value || '';
  return day && month ? `${day}/${month}` : '';
}

function reminderStudentLabel(row) {
  const rawName = text(row?.name).trim();
  if (rawName && rawName !== 'Học viên chưa đặt tên') return rawName;
  const code = text(row?.student_code).trim();
  if (code) return code;
  return '(chưa có tên)';
}

/**
 * @param {{ degraded?: string[], students?: Array<{ homework?: unknown }> } | null | undefined} progress
 * @param {string | null | undefined} progressError
 * @returns {boolean}
 */
export function isProgressHomeworkComplete(progress, progressError) {
  if (progressError || !progress) return false;
  const degraded = Array.isArray(progress.degraded) ? progress.degraded : [];
  if (degraded.includes('homework') || degraded.includes('homework_stale')) return false;
  const students = Array.isArray(progress.students) ? progress.students : [];
  if (!students.length || students.every((row) => row?.homework == null)) return false;
  return true;
}

/**
 * Build a chat-ready reminder summary for active students with unsubmitted homework.
 * @param {string | Array<Record<string, any>>} rowsOrClassName
 * @param {Array<Record<string, any>> | { className?: string, now?: Date | string | number }} [maybeRows]
 * @param {{ now?: Date | string | number } | Date | string | number} [options]
 * @returns {{ text: string, count: number }}
 */
export function buildUnsubmittedReminder(rowsOrClassName, maybeRows = undefined, options = undefined) {
  const firstIsRows = Array.isArray(rowsOrClassName);
  const firstOptions = firstIsRows && maybeRows && !Array.isArray(maybeRows) && typeof maybeRows === 'object'
    ? maybeRows
    : {};
  const secondOptions = !firstIsRows && options && typeof options === 'object' && !(options instanceof Date)
    ? options
    : {};
  const rawRows = firstIsRows ? rowsOrClassName : (Array.isArray(maybeRows) ? maybeRows : []);
  const className = firstIsRows ? text(firstOptions.className).trim() : text(rowsOrClassName).trim();
  const rawNow = firstIsRows
    ? firstOptions.now
    : (options instanceof Date || typeof options === 'string' || typeof options === 'number'
      ? options
      : secondOptions.now);

  const lines = [];
  for (const row of rawRows) {
    if (!row || typeof row !== 'object') continue;
    if (row.activated === false) continue;
    const unsubmitted = unsubmittedHomeworkCount(row.homework);
    if (unsubmitted == null || unsubmitted <= 0) continue;
    const missing = Math.max(0, Math.trunc(nullableNumber(row.homework?.missing) || 0));
    const overdueSuffix = missing > 0 ? ` (${missing} quá hạn)` : '';
    lines.push(`• ${reminderStudentLabel(row)}: ${unsubmitted} bài chưa nộp${overdueSuffix}`);
  }

  if (!lines.length) return { text: '', count: 0 };

  const dayMonth = formatReminderDayMonth(rawNow ?? new Date());
  const dateSuffix = dayMonth ? ` (${dayMonth})` : '';
  const classPrefix = className
    ? (/^lớp\s+/i.test(className) ? `${className} — ` : `Lớp ${className} — `)
    : '';
  const header = classPrefix ? `${classPrefix}nhắc nộp bài${dateSuffix}` : `Nhắc nộp bài${dateSuffix}`;
  return {
    text: `${header}\n${lines.join('\n')}`,
    count: lines.length,
  };
}

/**
 * @param {string | Array<Record<string, any>>} rowsOrClassName
 * @param {Array<Record<string, any>> | { className?: string, now?: Date | string | number }} [maybeRows]
 * @param {{ now?: Date | string | number } | Date | string | number} [options]
 * @returns {string}
 */
export function reminderText(rowsOrClassName, maybeRows = undefined, options = undefined) {
  return buildUnsubmittedReminder(rowsOrClassName, maybeRows, options).text;
}

export function normalizeStudentOptions(value) {
  if (!Array.isArray(value)) return null;
  return value.map((item) => {
    const row = object(item);
    const id = text(row.id);
    const cohorts = Array.isArray(row.cohorts) ? row.cohorts.map((item) => {
      const membership = object(item);
      const cohortId = text(membership.id);
      return cohortId ? { id: cohortId, name: nullableText(membership.name),
        is_primary: Boolean(membership.is_primary) } : null;
    }).filter(Boolean) : [];
    return id ? {
      id,
      student_code: text(row.student_code) || 'Chưa có mã',
      full_name: text(row.full_name) || 'Học viên chưa đặt tên',
      cohort_id: nullableText(row.cohort_id),
      cohort_name: nullableText(row.cohort_name),
      cohorts,
      membership_lookup_failed: Boolean(row.membership_lookup_failed),
      cohort_lookup_failed: Boolean(row.cohort_lookup_failed),
    } : null;
  }).filter(Boolean);
}

export function normalizeRepeatErrorsPayload(value, cohortId) {
  const payload = object(value);
  const payloadCohort = text(payload.cohort_id).trim();
  if (!payloadCohort || (text(cohortId) && payloadCohort !== text(cohortId))) return null;
  if (!Array.isArray(payload.items)) return null;
  const windowDays = nullableNumber(payload.window_days);
  const items = payload.items.slice(0, 3).map((entry) => {
    const row = object(entry);
    const slug = text(row.slug).trim();
    const title = text(row.title).trim();
    if (!slug || !title || !Array.isArray(row.students)) return null;
    const students = row.students.map((item) => {
      const student = object(item);
      const ref = text(student.ref).trim();
      const studentId = text(student.student_id).trim();
      const name = text(student.name).trim();
      const count = nullableNumber(student.count);
      const of = nullableNumber(student.of);
      if (!ref || !studentId || !name || count == null || count < 1 || of == null || of < 1) return null;
      return { ref, student_id: studentId, name, count: Math.trunc(count), of: Math.trunc(of) };
    }).filter(Boolean);
    if (!students.length) return null;
    const rawHref = text(row.grammar_href).trim();
    const grammarHref = rawHref.startsWith('/grammar/') ? rawHref : null;
    const reportedCount = nullableNumber(row.student_count);
    return {
      slug,
      title,
      category: text(row.category).trim(),
      grammar_href: grammarHref,
      student_count: reportedCount != null && reportedCount >= students.length ? Math.trunc(reportedCount) : students.length,
      students,
    };
  }).filter(Boolean);
  return {
    cohort_id: payloadCohort,
    window_days: windowDays != null && windowDays >= 1 ? Math.trunc(windowDays) : 30,
    practice_events_unavailable: payload.practice_events_unavailable === true,
    items,
  };
}

export function normalizeScopedRepeatErrorsPayload(value) {
  const payload = object(value);
  if (!Array.isArray(payload.classes)) return [];
  return payload.classes.map((entry) => {
    const row = object(entry);
    const cohortId = text(row.cohort_id).trim();
    const cohortName = text(row.cohort_name).trim() || 'Lớp';
    if (!cohortId) return null;
    const normalized = normalizeRepeatErrorsPayload(row, cohortId);
    if (!normalized || !normalized.items.length) return null;
    return { ...normalized, cohort_name: cohortName };
  }).filter(Boolean);
}

/**
 * Build the post-assign status/warning banner from `POST /admin/cohorts/{id}/students`
 * or `POST /admin/cohorts/{id}/students/bulk` (CLASS-LATE-JOINER-BACKFILL-1 / D-294).
 *
 * @param {string} baseText
 * @param {unknown} response
 * @returns {{ kind: 'success' | 'warning'; text: string }}
 */
export function formatLateJoinerAssignBanner(baseText, response) {
  const row = object(response);
  const failed = row.backfill_failed === true;
  const partial = row.backfill_partial === true;
  const rawCount = nullableNumber(row.backfilled);
  const backfilled = rawCount != null && Number.isInteger(rawCount) && rawCount > 0 ? rawCount : 0;

  if (failed) {
    return {
      kind: 'warning',
      text: `${baseText} Chưa thêm được bài đang mở. Dùng nút Bù ở từng bài.`,
    };
  }
  if (partial) {
    return {
      kind: 'warning',
      text: `${baseText} Đã thêm bài sổ lớp; bài Writing đang mở hãy bù ở màn Writing.`,
    };
  }
  if (backfilled > 0) {
    return {
      kind: 'success',
      text: `${baseText} Đã thêm ${backfilled} bài đang mở cho học viên.`,
    };
  }
  return { kind: 'success', text: baseText };
}
