// Pure helpers for /instructor/lesson-reports (LESSONREPORT-0043 FR-013).

export const LESSON_WEAK_PCT = 60;

/**
 * @param {unknown} raw
 * @returns {Array<{
 *   cohortId: string,
 *   cohortName: string,
 *   assignmentId: string,
 *   title: string,
 *   completionMode: string,
 *   dueAt: string | null,
 * }>}
 */
export function normalizeLessonReportAssignments(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const cohortId = typeof row.cohort_id === 'string' ? row.cohort_id.trim() : '';
    const assignmentId = typeof row.assignment_id === 'string' ? row.assignment_id.trim() : '';
    if (!cohortId || !assignmentId) continue;
    out.push({
      cohortId,
      cohortName: typeof row.cohort_name === 'string' && row.cohort_name.trim() ? row.cohort_name.trim() : cohortId,
      assignmentId,
      title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : 'Bài kiểm tra khoá',
      completionMode: typeof row.completion_mode === 'string' ? row.completion_mode : 'single_attempt',
      dueAt: typeof row.due_at === 'string' && row.due_at.trim() ? row.due_at : null,
    });
  }
  return out;
}

/**
 * @param {unknown} err
 * @returns {{ kind: 'not_found' | 'drift' | 'not_applicable' | 'forbidden' | 'error', message: string }}
 */
export function classifyLessonReportError(err) {
  const status = Number(err?.status ?? err?.response?.status ?? 0);
  const rawDetail = err?.detail ?? err?.data?.detail ?? err?.body?.detail ?? err?.message ?? '';
  const detailCode = typeof rawDetail === 'object' && rawDetail !== null ? String(rawDetail.code || '') : '';
  const rawCode = String(err?.code || detailCode || '');

  if (status === 404) {
    return { kind: 'not_found', message: 'Không tìm thấy.' };
  }
  if (status === 409 && (rawCode === 'lesson_report_revision_drift' || String(rawDetail).includes('revision_drift'))) {
    return {
      kind: 'drift',
      message: 'Đề đã bị sửa sau khi giao — báo cáo tạm khoá và không hiển thị số liệu.',
    };
  }
  if (status === 422 && (rawCode === 'lesson_report_not_applicable' || String(rawDetail).includes('not_applicable'))) {
    return {
      kind: 'not_applicable',
      message: 'Bài này không có báo cáo theo buổi.',
    };
  }
  if (status === 401 || status === 403) {
    return {
      kind: 'forbidden',
      message: 'Bạn không có quyền truy cập báo cáo này.',
    };
  }
  return {
    kind: 'error',
    message: 'Không đọc được báo cáo theo buổi. Vui lòng thử lại.',
  };
}

/** @param {unknown} pct */
export function isWeakPct(pct) {
  if (pct === null || pct === undefined || pct === '') return false;
  const value = Number(pct);
  return Number.isFinite(value) && value < LESSON_WEAK_PCT;
}

/** @param {unknown} pct */
export function formatLessonPct(pct) {
  if (pct === null || pct === undefined || pct === '') return '—';
  const value = Number(pct);
  if (!Number.isFinite(value)) return '—';
  return `${value.toFixed(1)}%`;
}

/**
 * @param {string} tag
 * @param {Array<{ tag: string, label?: string }>} lessons
 */
export function lessonLabel(tag, lessons = []) {
  if (tag === 'untagged') return 'Chưa gắn nhãn';
  const found = lessons.find((item) => item?.tag === tag);
  return found?.label || tag;
}

/** @param {string} state */
export function learnerStateLabel(state) {
  switch (state) {
    case 'no_account': return 'Chưa kích hoạt';
    case 'untouched': return 'Chưa mở bài';
    case 'in_progress': return 'Đang làm';
    case 'graded': return 'Đã chấm';
    case 'timed_out': return 'Hết giờ';
    case 'unreadable': return 'Không đọc được';
    default: return state || 'Không xác định';
  }
}

/** @param {string} asInstructor */
export function buildInstructorLessonReportsHref(asInstructor = '') {
  const clean = typeof asInstructor === 'string' ? asInstructor.trim() : '';
  return clean ? `/instructor/lesson-reports?as_instructor=${encodeURIComponent(clean)}` : '/instructor/lesson-reports';
}
