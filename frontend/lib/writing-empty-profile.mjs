import { routeFor } from './route-registry.mjs';

export const WRITING_UNASSIGNED_PROFILE_TITLE = 'Bạn chưa được xếp lớp, Writing sẽ mở khi giáo viên giao bài';

export function writingActivationHref() {
  return routeFor('/activate')?.status === 'live' ? '/activate' : null;
}

export function isWritingUnassignedProfileError(err) {
  return Number(err?.status) === 403
    && !err?.code
    && String(err?.message || '').trim() === WRITING_UNASSIGNED_PROFILE_TITLE;
}

export function renderWritingUnassignedProfileHtml(escapeHtml) {
  const esc = typeof escapeHtml === 'function' ? escapeHtml : (v) => String(v ?? '');
  const activateHref = writingActivationHref();
  const accountHref = routeFor('/account')?.status === 'live' ? '/account' : null;
  const hint = activateHref
    ? 'Nếu bạn có mã khác, nhập mã tại đây.'
    : 'Liên hệ giáo viên để được xếp lớp, hoặc xem khoá học của bạn trong Tài khoản.';
  const actions = activateHref
    ? `<a class="btn-primary" href="${esc(activateHref)}">Nhập mã kích hoạt</a><a class="btn-secondary" href="/home">Về Hôm nay</a>`
    : `<a class="btn-primary" href="/home">Về Hôm nay</a>${accountHref ? `<a class="btn-secondary" href="${esc(accountHref)}">Khoá học và lượt AI</a>` : ''}`;
  return '<div class="wd-empty" role="status">'
    + `<p class="wd-empty__title">${esc(WRITING_UNASSIGNED_PROFILE_TITLE)}</p>`
    + `<p class="wd-empty__hint">${esc(hint)}</p>`
    + `<div class="wd-empty__actions">${actions}</div>`
    + '</div>';
}
