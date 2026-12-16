// Pure view-model for #229 / D-252 (WRITING-GRADE-LEARNER-CONTEXT-1):
// "Bài trước của học viên này" collapsible context block on /admin/writing/grade.

import { formatDay, profileHref } from './admin-learners-model.mjs';
import { liveHref } from './admin-todo-model.mjs';
import { adminGradeTaskLabel } from './admin-writing-grade-model.mjs';

export const MAX_PRIOR_WRITING_ESSAYS = 3;

export const LEARNER_WRITING_STATE_LABELS = Object.freeze({
  in_progress: 'Đang làm',
  submitted: 'Chờ trả bài',
  done: 'Đã trả bài',
  failed: 'Lỗi chấm',
  abandoned: 'Bỏ dở',
  other: 'Khác',
});

function cleanText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isSafeInternalHref(value) {
  const href = cleanText(value);
  return Boolean(href && /^\/(?!\/)/.test(href));
}

export function learnerRefForDetail(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const studentId = cleanText(detail.student?.id);
  return studentId ? `s-${studentId}` : null;
}

export function shouldShowLearnerWritingContext(detail) {
  if (!detail || typeof detail !== 'object') return false;
  if (Boolean(detail.blind_grading_active)) return false;
  if (detail.sitting_id !== null && detail.sitting_id !== undefined) return false;
  return learnerRefForDetail(detail) !== null;
}

export function learnerWritingAttemptsPath(detail) {
  const ref = learnerRefForDetail(detail);
  return ref ? `/admin/learners/${encodeURIComponent(ref)}/attempts?skill=writing` : null;
}

export function learnerWritingProfileHref(ref, { resolveLiveHref = liveHref } = {}) {
  const cleanRef = cleanText(ref);
  if (!cleanRef || typeof resolveLiveHref !== 'function') return null;
  return resolveLiveHref(profileHref(cleanRef)) || null;
}

export function buildLearnerWritingContextView(
  payload,
  { currentEssayId = '', learnerRef = null, resolveLiveHref = liveHref } = {},
) {
  const resolvedProfileHref = learnerWritingProfileHref(learnerRef, { resolveLiveHref });
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.items)) {
    return {
      ok: false,
      errorMessage: 'Chưa tải được bài trước của học viên này.',
      profileHref: resolvedProfileHref,
    };
  }

  const sourcesFailed = Array.isArray(payload.sources_failed) ? payload.sources_failed : [];
  if (sourcesFailed.includes('writing')) {
    return {
      ok: false,
      errorMessage: 'Chưa tải được bài trước của học viên này.',
      profileHref: resolvedProfileHref,
    };
  }

  const currentId = cleanText(String(currentEssayId ?? ''));
  const priorAll = payload.items.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (item.skill != null && item.skill !== 'writing') return false;
    const id = cleanText(item.id != null ? String(item.id) : '');
    if (!id) return false;
    return id !== currentId;
  });

  const priorEssays = priorAll.slice(0, MAX_PRIOR_WRITING_ESSAYS).map((item) => {
    const id = String(item.id).trim();
    const rawState = cleanText(item.state) || 'other';
    const state = Object.prototype.hasOwnProperty.call(LEARNER_WRITING_STATE_LABELS, rawState)
      ? rawState
      : 'other';
    const taskLabel = cleanText(item.title)
      || (cleanText(item.task_type) ? adminGradeTaskLabel(item.task_type) : 'Writing');
    return {
      id,
      dateLabel: formatDay(item.submitted_at),
      taskLabel,
      state,
      stateLabel: LEARNER_WRITING_STATE_LABELS[state],
      bandText: cleanText(item.result_text),
      openHref: isSafeInternalHref(item.open_href) ? item.open_href.trim() : null,
    };
  });

  const repeatedErrorsFailed = sourcesFailed.includes('writing_repeated_errors');
  const repeatedErrors = Array.isArray(payload.writing_repeated_errors)
    ? payload.writing_repeated_errors
        .filter((entry) => entry && typeof entry === 'object' && cleanText(entry.mistake_type))
        .map((entry) => ({
          mistakeType: String(entry.mistake_type).trim(),
          criterion: cleanText(entry.criterion),
          count: Number.isInteger(entry.count) && entry.count > 0 ? entry.count : null,
        }))
    : [];

  const totalPriorCount = priorAll.length;
  const isFirstEssay = totalPriorCount === 0;
  const summaryParts = [];
  if (isFirstEssay) {
    summaryParts.push('Bài đầu tiên của học viên này');
  } else {
    summaryParts.push(
      totalPriorCount > priorEssays.length
        ? `${priorEssays.length}/${totalPriorCount} bài trước`
        : `${priorEssays.length} bài trước`,
    );
  }
  if (repeatedErrors.length > 0) {
    summaryParts.push(`${repeatedErrors.length} lỗi lặp`);
  }

  return {
    ok: true,
    isFirstEssay,
    totalPriorCount,
    priorEssays,
    repeatedErrors,
    repeatedErrorsFailed,
    summaryText: summaryParts.join(' · '),
    profileHref: resolvedProfileHref,
  };
}
