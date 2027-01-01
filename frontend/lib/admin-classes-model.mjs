import { foldVietnamese } from './vi-fold.mjs';

export { foldVietnamese };

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function nullableText(value) {
  const normalized = text(value).trim();
  return normalized || null;
}

function nullableCount(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

export function normalizeCourse(value) {
  const row = object(value);
  const id = text(row.id);
  if (!id) return null;
  return {
    id,
    code: text(row.code),
    name: text(row.name) || 'Khoá chưa đặt tên',
    is_active: row.is_active !== false,
    sort_order: Number.isFinite(Number(row.sort_order)) ? Number(row.sort_order) : 0,
  };
}

export function normalizeCoursesPayload(value) {
  const rows = Array.isArray(value) ? value : object(value).courses;
  return (Array.isArray(rows) ? rows : []).map(normalizeCourse).filter(Boolean);
}

export function normalizeCohort(value) {
  const row = object(value);
  const id = text(row.id);
  if (!id) return null;
  return {
    id,
    name: text(row.name) || 'Lớp chưa đặt tên',
    code_prefix: nullableText(row.code_prefix),
    description: nullableText(row.description),
    course_id: nullableText(row.course_id),
    course: normalizeCourse(row.course),
    member_count: nullableCount(row.member_count),
    unactivated_count: nullableCount(row.unactivated_count),
    is_active: row.is_active !== false,
    created_at: nullableText(row.created_at),
    updated_at: nullableText(row.updated_at),
  };
}

export function normalizeCohortsPayload(value) {
  const payload = object(value);
  const rows = Array.isArray(value) ? value : payload.cohorts;
  return {
    cohorts: (Array.isArray(rows) ? rows : []).map(normalizeCohort).filter(Boolean),
    rollup_failed: Boolean(payload.rollup_failed),
    course_lookup_failed: Boolean(payload.course_lookup_failed),
  };
}

export function selectCohorts(cohorts, filters = {}) {
  const status = text(filters.status) || 'all';
  const courseId = text(filters.courseId);
  const search = foldVietnamese(text(filters.search).trim());
  const metering = text(filters.metering);
  const legacyIds = filters.legacyCohortIds instanceof Set
    ? filters.legacyCohortIds
    : Array.isArray(filters.legacyCohortIds)
      ? new Set(filters.legacyCohortIds)
      : null;
  return (Array.isArray(cohorts) ? cohorts : []).filter((cohort) => {
    if (status === 'active' && !cohort.is_active) return false;
    if (status === 'archived' && cohort.is_active) return false;
    if (courseId && cohort.course_id !== courseId) return false;
    if (metering === 'legacy') {
      if (!legacyIds || !legacyIds.has(cohort.id)) return false;
    }
    if (!search) return true;
    return foldVietnamese(`${cohort.name || ''} ${cohort.code_prefix || ''}`).includes(search);
  });
}

export function parseClassesMeteringFilter(search = '') {
  const raw = text(search).replace(/^\?/, '');
  if (!raw) return 'all';
  const value = new URLSearchParams(raw).get('metering');
  return typeof value === 'string' && value.trim().toLowerCase() === 'legacy' ? 'legacy' : 'all';
}

export function normalizePendingLegacyPayload(value) {
  const payload = object(value);
  if (!Array.isArray(payload.items)) return null;
  const items = [];
  const ids = new Set();
  /** @type {Record<string, number>} */
  const pendingByCohortId = {};
  for (const raw of payload.items) {
    const item = object(raw);
    const cohortId = text(item.cohort_id).trim();
    if (!cohortId || ids.has(cohortId)) continue;
    ids.add(cohortId);
    const pendingMembers = nullableCount(item.pending_members);
    const members = nullableCount(item.members);
    items.push({
      cohort_id: cohortId,
      cohort_name: nullableText(item.cohort_name),
      course_code: nullableText(item.course_code),
      members,
      pending_members: pendingMembers,
    });
    if (pendingMembers != null) pendingByCohortId[cohortId] = pendingMembers;
  }
  return { items, ids, pendingByCohortId };
}

export function cohortSummary(cohorts, rollupFailed = false) {
  const rows = Array.isArray(cohorts) ? cohorts : [];
  const active = rows.filter((cohort) => cohort.is_active);
  const membersKnown = !rollupFailed
    && active.every((cohort) => cohort.member_count != null);
  const unactivatedKnown = !rollupFailed
    && active.every((cohort) => cohort.unactivated_count != null);
  return {
    active: active.length,
    total: rows.length,
    students: membersKnown
      ? active.reduce((sum, cohort) => sum + cohort.member_count, 0)
      : null,
    unactivated: unactivatedKnown
      ? active.reduce((sum, cohort) => sum + cohort.unactivated_count, 0)
      : null,
  };
}

export function courseOptionLabel(course) {
  const prefix = course.code ? `${course.code} — ` : '';
  return `${prefix}${course.name}${course.is_active ? '' : ' (đã lưu trữ)'}`;
}

/** @param {Record<string, any> | null} [cohort] */
export function cohortDraft(cohort = null) {
  const name = cohort?.name || '';
  const codePrefix = cohort?.code_prefix || '';
  const description = cohort?.description || '';
  const courseId = cohort?.course_id || '';
  return {
    id: cohort?.id || null,
    name,
    codePrefix,
    description,
    courseId,
    error: '',
    baseline: cohort?.id ? {
      name: text(name).trim(),
      course_id: text(courseId).trim() || null,
      code_prefix: text(codePrefix).trim() || null,
      description: text(description).trim() || null,
    } : null,
  };
}

/**
 * Mục 1260: diff normalized cohort PATCH body against the baseline snapshot
 * captured when the edit dialog opened. Never sends untouched fields.
 */
export function changedCohortBody(draft) {
  const validation = validateCohortDraft(draft);
  if (!validation.ok || !validation.body) return validation;
  const baseline = draft?.baseline;
  if (!baseline || !draft?.id) return { ...validation, changed: true };
  /** @type {Record<string, any>} */
  const body = {};
  for (const key of ['name', 'course_id', 'code_prefix', 'description']) {
    if (validation.body[key] !== baseline[key]) body[key] = validation.body[key];
  }
  return { ok: true, body, changed: Object.keys(body).length > 0 };
}

export function validateCohortDraft(draft) {
  const name = text(draft?.name).trim();
  const codePrefix = text(draft?.codePrefix).trim();
  const description = text(draft?.description).trim();
  const courseId = text(draft?.courseId).trim();
  if (!name) return { ok: false, error: 'Nhập tên lớp để tiếp tục.' };
  if (name.length > 200) return { ok: false, error: 'Tên lớp không được vượt quá 200 ký tự.' };
  if (codePrefix.length > 20) return { ok: false, error: 'Tiền tố mã không được vượt quá 20 ký tự.' };
  return {
    ok: true,
    body: {
      name,
      course_id: courseId || null,
      code_prefix: codePrefix || null,
      description: description || null,
    },
  };
}
