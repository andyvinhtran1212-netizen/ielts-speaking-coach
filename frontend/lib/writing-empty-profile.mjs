import { routeFor } from './route-registry.mjs';

export const WRITING_UNASSIGNED_PROFILE_TITLE = 'Bạn chưa được xếp lớp, Writing sẽ mở khi giáo viên giao bài';

export function writingActivationHref() {
  return routeFor('/activate')?.status === 'live' ? '/activate' : '/login';
}

export function isWritingUnassignedProfileError(err) {
  return Number(err?.status) === 403
    && !err?.code
    && String(err?.message || '').trim() === WRITING_UNASSIGNED_PROFILE_TITLE;
}

export function renderWritingUnassignedProfileHtml(escapeHtml) {
  const esc = typeof escapeHtml === 'function' ? escapeHtml : (v) => String(v ?? '');
  return '<div class="wd-empty" role="status">'
    + `<p class="wd-empty__title">${esc(WRITING_UNASSIGNED_PROFILE_TITLE)}</p>`
    + '<p class="wd-empty__hint">Nếu bạn có mã khác, nhập mã tại đây.</p>'
    + '<div class="wd-empty__actions">'
    + `<a class="btn-primary" href="${esc(writingActivationHref())}">Nhập mã kích hoạt</a>`
    + '<a class="btn-secondary" href="/home">Về Hôm nay</a>'
    + '</div>'
    + '</div>';
}
