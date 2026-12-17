// PUBLICSITE-0059 FR-014 (G05-T15; TrangLoi màn 4): the three "no access"
// cases, chosen by data and never by an HTTP code. They differ in cause and in
// the way out, so they are not one message:
//   signed_out      4a  no session → "Đăng nhập" (comes back to `next`)
//   no_entitlement  4b  session, but no course holds this content
//   expired         4c  the course has ended
// The main button always goes to the course page (or to sign-in in 4a); only
// 4b adds "Nhập mã kích hoạt của lớp", because the content may belong to an
// offline class course (Course 1–5), which cannot be bought on the web.
// Links to /courses go through `coursesHref`: with the commerce build flag off
// they are not drawn (no link to a 404).
import { Button } from './button';
import { PageState } from './page-state';
import styles from './access-denied.module.css';
import { accessActionLabel } from '@/lib/course-access-labels.mjs';
import { coursesHref } from '@/lib/public-commerce.mjs';

export type AccessDeniedReason = 'signed_out' | 'no_entitlement' | 'expired';

export type AccessDeniedProps = {
  reason: AccessDeniedReason;
  /** `online`: sold on the web. `class`: an offline class course (Course 1–5). */
  courseKind?: 'online' | 'class' | null;
  courseSlug?: string | null;
  /** Shown in 4c; omitted words are left out, never printed as a placeholder. */
  courseTitle?: string | null;
  /** dd/mm/yyyy of the end of access, 4c only. */
  expiredOn?: string | null;
  /** Where sign-in returns to (4a). Must be a path on this site. */
  next?: string | null;
  /** Where "Nhập mã kích hoạt" goes (4b); defaults to /login, whose routing opens the code dialog, or null when activation is unavailable. */
  activationHref?: string | null;
};

/** `/login?next=<path>` for a same-site path, else plain `/login`. */
export function loginHref(next: string | null | undefined): string {
  if (typeof next !== 'string' || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/login';
  return `/login?next=${encodeURIComponent(next)}`;
}

export function AccessDenied({
  reason, courseKind = null, courseSlug = null, courseTitle = null, expiredOn = null, next = null, activationHref = '/login',
}: AccessDeniedProps) {
  const catalogue = coursesHref(undefined);
  const courseHref = courseSlug ? coursesHref(courseSlug) : null;

  if (reason === 'signed_out') {
    return (
      <PageState
        kind="locked"
        label="Cần đăng nhập"
        title="Bạn cần đăng nhập để xem trang này"
        body="Trang này dành cho học viên đã đăng nhập. Đăng nhập, bạn sẽ quay lại đúng trang này."
        action={(
          <div className={styles.actions}>
            <Button href={loginHref(next)} variant="primary">Đăng nhập</Button>
            {catalogue ? <Button href={catalogue} variant="secondary">Xem các khoá</Button> : null}
          </div>
        )}
      />
    );
  }

  if (reason === 'no_entitlement') {
    const body = activationHref
      ? 'Nội dung này thuộc một khoá mà tài khoản của bạn chưa có. Khoá online: xem danh mục để đăng ký. Khoá của lớp offline: nhập mã kích hoạt do admin hoặc giáo viên cấp.'
      : 'Nội dung này thuộc một khoá mà tài khoản của bạn chưa có. Khoá online: xem danh mục để đăng ký. Khoá của lớp offline: nhắn giáo viên để được mở bài.';
    return (
      <PageState
        kind="locked"
        title="Khoá của bạn chưa có nội dung này"
        body={body}
        action={(
          <div className={styles.actions}>
            {catalogue ? <Button href={courseHref ?? catalogue} variant="primary">Xem các khoá online</Button> : null}
            {activationHref ? <Button href={activationHref} variant={catalogue ? 'secondary' : 'primary'}>Nhập mã kích hoạt của lớp</Button> : null}
            {!catalogue && !activationHref ? <Button href="/home" variant="primary">Về Hôm nay</Button> : null}
          </div>
        )}
      />
    );
  }

  const title = courseTitle ? `${courseTitle} đã hết hạn` : 'Khoá này đã hết hạn';
  const when = expiredOn ? ` vào ${expiredOn}` : '';
  const online = courseKind !== 'class';
  return (
    <PageState
      kind="locked"
      label="Hết hạn"
      title={title}
      body={`Thời hạn truy cập khoá này đã kết thúc${when}. ${online
        ? 'Khoá online: đăng ký lại trên trang khoá.'
        : 'Khoá của lớp: hỏi giáo viên để được cấp lại quyền.'}`}
      action={(
        <div className={styles.actions}>
          {online && (courseHref ?? catalogue)
            ? <Button href={(courseHref ?? catalogue) as string} variant="primary">{accessActionLabel('expired')}</Button>
            : null}
          {!online && catalogue ? <Button href={catalogue} variant="secondary">Xem các khoá</Button> : null}
          <Button href="/home" variant={online && (courseHref ?? catalogue) ? 'text' : 'primary'}>Về Hôm nay</Button>
        </div>
      )}
    />
  );
}
