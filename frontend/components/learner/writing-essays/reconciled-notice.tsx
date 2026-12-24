import { Notice } from '@/components/ui/notice';

import type { Reconciled } from './reconcile-submissions';
import styles from './reconciled-notice.module.css';
import type { WritingAssignment } from './use-writing-essays';

/** What came of the submissions this tab was unsure of. Without `assignments` the unanswered ones have no name. */
export function ReconciledNotice({ reconciled, assignments = null, className }: {
  reconciled: Reconciled;
  assignments?: WritingAssignment[] | null;
  className?: string;
}) {
  const { outcome, notGraded, unanswered } = reconciled;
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
        <Notice kind="warning" live="status" className={className}>
          Bài đã được nộp ở một tab khác. Danh sách đã được đồng bộ lại.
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
