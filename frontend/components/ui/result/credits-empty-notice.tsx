import { formatRenewalStart } from '@/lib/account-model.mjs';
import { Button } from '../button';
import { ContactChannels, type ContactChannelsProps } from '../contact-channels';
import { Notice } from '../notice';

export type CreditsEmptyNoticeProps = {
  /** `detail.credit_source` of the 402 `insufficient_credits`; missing → generic line. */
  source?: 'online' | 'class' | null;
  /**
   * `can_renew` of the learner's course from GET /api/me/courses. `null` or
   * `undefined` means not known (not loaded or failed): no renew button and no
   * "contact Aver" line, because we cannot tell yet.
   */
  canRenew?: boolean | null;
  /** Where "Đăng ký lại khoá" goes (the course's enroll page). */
  renewHref?: string;
  /**
   * `/enroll/{code}` of the course's open renewal order. Wins over `canRenew`
   * on an online source: says the order is being handled, with "Xem đơn",
   * never a second "Đăng ký lại" (COURSE-RENEW-PENDING-ORDER-1).
   */
  renewOrderHref?: string;
  /** `ai_credits` of the public course product; without it the button drops "· kèm N lượt". */
  renewCredits?: number | null;
  /** Earliest future term start and credit balance for the same course (COURSE-RENEWED-TWO-ROWS-1). */
  nextStartsAt?: string | null;
  nextCredits?: number | null;
  /** `contact` of GET /api/public/site-info, for the "contact Aver" block. */
  contact?: ContactChannelsProps['contact'];
  /**
   * Where "Xem khoá học và lượt AI" goes (the skill hub passes the live
   * `/account` link). Shown on the generic and online lines only; a class
   * learner asks the teacher instead. Missing → no link.
   */
  accountHref?: string | null;
  /** Passed to `Notice`; the hub keeps its polite `status` (shown on load, not after an action). */
  live?: 'status' | 'alert' | 'none';
  /**
   * Replaces the default draft line when the caller knows what is really kept
   * (the Speaking hub: a take is not kept after leaving the player). Missing →
   * the default line, as on the Writing result.
   */
  draftNote?: string;
  className?: string;
};

const DRAFT_NOTE = 'Bài đang viết hoặc ghi âm được lưu nháp và không trừ lượt.';

function AccountLink({ href }: { href?: string | null }) {
  return href ? <> <a href={href}>Xem khoá học và lượt AI</a>.</> : null;
}

/**
 * Shared "Hết lượt chấm" block (RESULTSHEET-0065 FR-055). One block wherever a
 * 402 `insufficient_credits` or a zero balance appears. Copy never offers
 * to sell or quotes a price.
 */
export function CreditsEmptyNotice({
  source, canRenew, renewHref, renewOrderHref, renewCredits, nextStartsAt, nextCredits, contact, accountHref, live, draftNote = DRAFT_NOTE, className,
}: CreditsEmptyNoticeProps) {
  const title = 'Bạn đã hết lượt chấm AI.';

  if (source === 'online' && renewOrderHref) {
    return (
      <Notice
        kind="warning"
        title={title}
        live={live}
        className={className}
        action={<Button href={renewOrderHref} variant="primary" size="md">Xem đơn</Button>}
      >
        Đơn gia hạn của bạn đang được xử lý. {draftNote}<AccountLink href={accountHref} />
      </Notice>
    );
  }

  if (source === 'class') {
    return (
      <Notice kind="warning" title={title} live={live} className={className}>
        Liên hệ giáo viên để được cấp thêm. {draftNote}
      </Notice>
    );
  }

  if (source === 'online' && nextStartsAt && typeof nextCredits === 'number' && Number.isInteger(nextCredits) && nextCredits > 0) {
    const start = formatRenewalStart(nextStartsAt);
    if (start) {
      return (
        <Notice kind="warning" title={title} live={live} className={className}>
          {`Lượt của kỳ sau dùng được từ ${start.short}. ${draftNote}`}<AccountLink href={accountHref} />
        </Notice>
      );
    }
  }

  if (source === 'online' && canRenew === true) {
    const credits = typeof renewCredits === 'number' && Number.isInteger(renewCredits) && renewCredits > 0
      ? ` · kèm ${renewCredits} lượt` : '';
    return (
      <Notice
        kind="warning"
        title={title}
        live={live}
        className={className}
        action={renewHref ? <Button href={renewHref} variant="primary" size="md">{`Đăng ký lại khoá${credits}`}</Button> : undefined}
      >
        {draftNote}<AccountLink href={accountHref} />
      </Notice>
    );
  }

  if (source === 'online' && canRenew === false) {
    return (
      <div className={className}>
        <Notice kind="warning" title={title} live={live}>
          Liên hệ Aver để được cấp thêm lượt. {draftNote}<AccountLink href={accountHref} />
        </Notice>
        <ContactChannels contact={contact} />
      </div>
    );
  }

  return (
    <Notice kind="warning" title={title} live={live} className={className}>
      {draftNote}<AccountLink href={accountHref} />
    </Notice>
  );
}
