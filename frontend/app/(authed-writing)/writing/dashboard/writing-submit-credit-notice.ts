// CREDITS-EMPTY-WIRE-ONLINE-1 (D-324): what a Writing submit says when the
// backend refuses it for credits or entitlement. Both submit paths (exam room
// and self-practice modal) read `detail.error_code` / `detail.credit_source`,
// the same contract Speaking uses; a bare 402/403 keeps each caller's own copy.
import { liveHref } from '@/components/ui/shell/learner-sections';

export type NoticeLink = { label: string; href: string };
export type SubmitCreditNotice = { text: string; links?: NoticeLink[] };

const resolve = (href: string) => liveHref({ href, today: null });

const OUT_OF_CREDITS = 'Bạn đã hết lượt chấm AI.';
const DRAFT_KEPT = 'Bài và bản nháp của bạn vẫn được giữ.';

/** The notice for a refused submit, or null when the error is not one of the known credit cases. */
export function submitCreditNotice(err: any, status: number | null | undefined): SubmitCreditNotice | null {
  const detail = err?.detail && typeof err.detail === 'object' ? err.detail : null;
  if (!detail) return null;

  if (detail.error_code === 'insufficient_credits') {
    if (detail.credit_source === 'class') {
      return { text: `${OUT_OF_CREDITS} Liên hệ giáo viên để được cấp thêm. ${DRAFT_KEPT}` };
    }
    const links: NoticeLink[] = [{ label: 'Xem khoá học và lượt AI', href: '/account' }];
    const contact = resolve('/contact');
    if (contact) links.push({ label: 'Liên hệ Aver', href: contact });
    return { text: `${OUT_OF_CREDITS} ${DRAFT_KEPT}`, links };
  }

  if (status === 403 && detail.error_code === 'no_entitlement') {
    // /courses answers 404 while public commerce is off, so the link is hidden until then.
    const courses = resolve('/courses');
    return {
      text: 'Khoá của bạn chưa gồm chấm Writing.',
      ...(courses ? { links: [{ label: 'Xem các khoá', href: courses }] } : {}),
    };
  }

  return null;
}
