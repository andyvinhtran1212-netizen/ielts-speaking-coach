import { routeFor } from './route-registry.mjs';

// The server's sentence (`writing_student.py`), only for recognising the refusal. Never shown.
export const WRITING_UNASSIGNED_PROFILE_TITLE = 'Bạn chưa được xếp lớp, Writing sẽ mở khi giáo viên giao bài';
// What the learner reads. It also has to be true for a course buyer, who has no teacher.
export const WRITING_EMPTY_PROFILE_TITLE = 'Bạn chưa có bài Writing nào';
export const WRITING_EMPTY_PROFILE_HINT = 'Bài giáo viên giao và bài bạn đã nộp sẽ hiện ở đây. Nếu bạn học lớp có giáo viên mà chưa thấy bài, hãy nhắn giáo viên thêm bạn vào lớp.';

export function writingActivationHref() {
  return routeFor('/activate')?.status === 'live' ? '/activate' : null;
}

export function isWritingUnassignedProfileError(err) {
  return Number(err?.status) === 403
    && !err?.code
    && String(err?.message || '').trim() === WRITING_UNASSIGNED_PROFILE_TITLE;
}

/** The words and links for an account with no Writing profile yet, shared by both trees. */
export function writingUnassignedProfileCopy() {
  const activateHref = writingActivationHref();
  const accountHref = routeFor('/account')?.status === 'live' ? '/account' : null;
  return {
    title: WRITING_EMPTY_PROFILE_TITLE,
    hint: WRITING_EMPTY_PROFILE_HINT,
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
