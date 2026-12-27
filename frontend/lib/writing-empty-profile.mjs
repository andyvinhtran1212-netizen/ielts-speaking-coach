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

/** The words and links of the "not placed in a class yet" page, shared by both trees. */
export function writingUnassignedProfileCopy() {
  const activateHref = writingActivationHref();
  const accountHref = routeFor('/account')?.status === 'live' ? '/account' : null;
  return {
    title: WRITING_UNASSIGNED_PROFILE_TITLE,
    hint: activateHref
      ? 'Nếu bạn có mã khác, nhập mã tại đây.'
      : 'Liên hệ giáo viên để được xếp lớp, hoặc xem khoá học của bạn trong Tài khoản.',
    actions: activateHref
      ? [{ label: 'Nhập mã kích hoạt', href: activateHref }, { label: 'Về Hôm nay', href: '/home' }]
      : [{ label: 'Về Hôm nay', href: '/home' },
        ...(accountHref ? [{ label: 'Khoá học và lượt AI', href: accountHref }] : [])],
  };
}

export function renderWritingUnassignedProfileHtml(escapeHtml) {
  const esc = typeof escapeHtml === 'function' ? escapeHtml : (v) => String(v ?? '');
  const { title, hint, actions } = writingUnassignedProfileCopy();
  const links = actions
    .map(({ label, href }, i) => `<a class="${i ? 'btn-secondary' : 'btn-primary'}" href="${esc(href)}">${esc(label)}</a>`)
    .join('');
  return '<div class="wd-empty" role="status">'
    + `<p class="wd-empty__title">${esc(title)}</p>`
    + `<p class="wd-empty__hint">${esc(hint)}</p>`
    + `<div class="wd-empty__actions">${links}</div>`
    + '</div>';
}
