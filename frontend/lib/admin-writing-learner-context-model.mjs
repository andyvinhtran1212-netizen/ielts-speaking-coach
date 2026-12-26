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

function parseIsoMicros(value) {
  const raw = cleanText(value);
  if (!raw) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const fracMatch = normalized.match(/\.(\d+)(?=(?:[Zz]|[+-]\d{2}:?\d{2})$)/);
  const withoutFrac = fracMatch
    ? normalized.replace(/\.\d+(?=(?:[Zz]|[+-]\d{2}:?\d{2})$)/, '')
    : normalized;
  const baseMs = Date.parse(withoutFrac);
  if (!Number.isFinite(baseMs)) return null;
  const micros = fracMatch ? Number(fracMatch[1].slice(0, 6).padEnd(6, '0')) : 0;
  return BigInt(Math.trunc(baseMs)) * 1000n + BigInt(micros);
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
  {
    currentEssayId = '',
    currentSubmittedAt = null,
    learnerRef = null,
    resolveLiveHref = liveHref,
  } = {},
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
  const writingRows = [];
  for (let index = 0; index < payload.items.length; index += 1) {
    const item = payload.items[index];
    if (!item || typeof item !== 'object') continue;
    if (item.skill != null && item.skill !== 'writing') continue;
    const id = cleanText(item.id != null ? String(item.id) : '');
    if (!id) continue;
    writingRows.push({
      id,
      index,
      item,
      micros: parseIsoMicros(item.submitted_at),
    });
  }

  const matchedCurrent = currentId ? writingRows.find((row) => row.id === currentId) : null;
  const cutoffMicros = parseIsoMicros(currentSubmittedAt) ?? matchedCurrent?.micros ?? null;

  const priorRows = [];
  let excludedOtherCount = 0;
  for (const row of writingRows) {
    if (row.id === currentId) continue;
    if (cutoffMicros === null) {
      priorRows.push(row);
    } else if (row.micros !== null && row.micros < cutoffMicros) {
      priorRows.push(row);
    } else {
      excludedOtherCount += 1;
    }
  }

  priorRows.sort((a, b) => {
    if (a.micros !== null && b.micros !== null && a.micros !== b.micros) {
      return b.micros > a.micros ? 1 : -1;
    }
    return a.index - b.index;
  });

  const priorEssays = priorRows.slice(0, MAX_PRIOR_WRITING_ESSAYS).map(({ id, item }) => {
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

  const hasMore = Boolean(cleanText(payload.next_cursor));
  const totalPriorCount = priorRows.length;
  const isFirstEssay = totalPriorCount === 0 && excludedOtherCount === 0 && !hasMore;
  const emptyMessage =
    totalPriorCount > 0
      ? null
      : isFirstEssay
        ? 'Đây là bài đầu tiên của học viên này.'
        : hasMore
          ? 'Chưa có bài trước trong 30 bài gần nhất — mở hồ sơ học viên để xem lịch sử cũ hơn.'
          : 'Chưa có bài trước thời điểm nộp bài này.';

  const summaryParts = [];
  if (totalPriorCount === 0) {
    if (isFirstEssay) {
      summaryParts.push('Bài đầu tiên của học viên này');
    } else if (hasMore) {
      summaryParts.push('Chưa có bài trước trong 30 bài gần nhất');
    } else {
      summaryParts.push('Chưa có bài trước');
    }
  } else if (hasMore) {
    summaryParts.push(`${priorEssays.length}/${totalPriorCount}+ bài trước`);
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
    hasMore,
    emptyMessage,
    totalPriorCount,
    priorEssays,
    repeatedErrors,
    repeatedErrorsFailed,
    summaryText: summaryParts.join(' · '),
    profileHref: resolvedProfileHref,
  };
}
