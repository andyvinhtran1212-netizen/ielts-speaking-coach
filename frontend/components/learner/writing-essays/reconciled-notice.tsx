import { Notice } from '@/components/ui/notice';
import { refusedNotice } from '@/lib/writing-submit-conflict.mjs';

import type { Reconciled } from './reconcile-submissions';
import styles from './reconciled-notice.module.css';
import type { WritingAssignment } from './use-writing-essays';

/** What came of the submissions this tab was unsure of. Without `assignments` the unanswered ones have no name. */
export function ReconciledNotice({ reconciled, assignments = null, draftsHref, className }: {
  reconciled: Reconciled;
  assignments?: WritingAssignment[] | null;
  /** Where the kept text can be copied, for a page that does not show it itself. */
  draftsHref?: string;
  className?: string;
}) {
  const { outcome, textKept, notGraded, unanswered } = reconciled;
  return (
    <>
      {notGraded.length ? (
        <Notice kind="warning" live="status" className={className}>
          {[...notGraded, 'Nếu bạn nghĩ đây là lỗi, vui lòng liên hệ giáo viên.'].join(' ')}
        </Notice>
      ) : null}
      {outcome === 'confirmed' && !notGraded.length ? (
        <Notice kind="success" className={className}>Đã đối chiếu: bài viết của bạn đã được nộp thành công.</Notice>
      ) : null}
      {outcome === 'superseded' ? (
        <Notice
          kind="warning"
          live="status"
          className={className}
          action={textKept && draftsHref ? <a className={styles.link} href={draftsHref}>Mở Bài viết của tôi</a> : undefined}
        >
          {refusedNotice('Bài đã được nộp ở một tab khác. Danh sách đã được đồng bộ lại.', textKept ? 'kept' : null)}
        </Notice>
      ) : null}
      {unanswered.map((assignmentId) => {
        const listed = assignments?.find((a) => a.id === assignmentId);
        const name = listed?.name || listed?.writing_prompts?.title;
        return (
          <Notice
            key={assignmentId}
            kind="warning"
            live="status"
            className={className}
            title={name ? `Bài “${name}” chưa nhận được xác nhận đã nộp.` : 'Có một bài nộp chưa nhận được xác nhận.'}
            action={(
              <a className={styles.link} href={`/writing/dashboard?assignment_id=${encodeURIComponent(assignmentId)}`}>
                Mở lại bài
              </a>
            )}
          >
            Mở lại bài để đối chiếu hoặc gửi lại an toàn với cùng mã yêu cầu.
          </Notice>
        );
      })}
    </>
  );
}
