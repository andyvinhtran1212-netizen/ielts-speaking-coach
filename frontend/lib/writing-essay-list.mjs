// What one row of "Bài viết của tôi" (552) says and offers. Pure, so every
// status has one tested answer.

import { mockWithoutFeedback } from './result-pending-model.mjs';

export const ESSAY_FILTERS = ['all', 'delivered', 'pending', 'flagged'];

const WAITING = ['pending', 'submitted', 'grading'];
const REVIEWING = ['graded', 'reviewed'];

const TASKS = {
  task1_academic: 'Task 1 (Academic)',
  task1_general: 'Task 1 (General)',
  task2: 'Task 2',
};

export const FAILED_SELF_PRACTICE = 'Lần chấm này bị lỗi, không phải do bài của bạn. Nếu lượt chấm đã bị tính, hệ thống sẽ hoàn lại. Bạn có thể chọn đề khác trong Kho đề.';
export const FAILED_ASSIGNED = 'Lần chấm này bị lỗi, không phải do bài của bạn. Hãy nhắn giáo viên của bạn để được chấm lại.';

/** A mock-exam essay whose result is not public yet: returned, but nothing to open. */
function sealed(essay) {
  return essay?.status === 'delivered' && essay.result_sealed === true;
}

function bandText(value) {
  if (value === null || value === undefined || value === '') return null;
  const band = Number(value);
  return Number.isFinite(band) ? `Band ${band.toFixed(1)}` : null;
}

function dateText(iso) {
  const date = new Date(iso || NaN);
  return Number.isNaN(date.getTime())
    ? null
    : date.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

/** `filter=` of the address, or `all` for anything else. */
export function essayFilter(search) {
  const asked = new URLSearchParams(search || '').get('filter');
  return ESSAY_FILTERS.includes(asked) ? asked : 'all';
}

/** The same address with this filter; every other parameter stays. */
export function withEssayFilter(search, filter) {
  const params = new URLSearchParams(search || '');
  if (filter === 'all') params.delete('filter');
  else params.set('filter', filter);
  const query = params.toString();
  return query ? `?${query}` : '';
}

/** A flagged essay is listed both under its status and under "Bị đánh dấu", as before. */
export function filterEssays(essays, filter) {
  if (filter === 'delivered') return essays.filter((e) => e.status === 'delivered' && !sealed(e));
  if (filter === 'pending') return essays.filter((e) => !mockWithoutFeedback(e) && (WAITING.includes(e.status) || REVIEWING.includes(e.status) || sealed(e)));
  if (filter === 'flagged') return essays.filter((e) => Boolean(e.is_flagged));
  return essays;
}

/**
 * The flag wins over the status: no band, no download. `view` is the label of
 * the link to the result page, null when there is nothing to open.
 */
export function essayRow(essay) {
  const facts = [TASKS[essay.task_type] || 'Bài viết', dateText(essay.created_at), essay.is_self_practice ? 'Tự luyện' : null];
  const row = {
    prompt: String(essay.prompt_preview || '').trim() || '(Đề bài)',
    facts: facts.filter(Boolean).join(' · '),
    status: 'Chờ chấm',
    isNew: false,
    note: null,
    view: null,
    download: false,
    toPromptBank: false,
  };
  if (essay.is_flagged) return { ...row, status: 'Bị đánh dấu', view: 'Xem bài' };
  if (sealed(essay)) return { ...row, status: 'Chờ công bố' };
  if (essay.status === 'delivered') {
    return {
      ...row,
      status: bandText(essay.overall_band_score) || 'Đã chấm',
      isNew: Boolean(essay.has_new_feedback),
      view: 'Xem phiếu',
      download: true,
    };
  }
  if (mockWithoutFeedback(essay)) return { ...row, status: 'Chưa có phần chữa', view: 'Xem bài' };
  if (REVIEWING.includes(essay.status)) return { ...row, status: 'Đang duyệt', view: 'Xem bài' };
  if (essay.status === 'failed') {
    const own = Boolean(essay.is_self_practice);
    return { ...row, status: 'Chưa chấm được', note: own ? FAILED_SELF_PRACTICE : FAILED_ASSIGNED, toPromptBank: own };
  }
  return row;
}
