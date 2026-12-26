'use client';

// SachBaiTap §1 and §5: the learner's assigned activities, one section per
// assignment. `ExerciseBookAssignments` keeps the data; this file only draws.
import { Button, Notice, PageState } from '@/components/ui';
import { cx } from '@/components/ui/cx';
import type { LearnerAssignment, LearnerAssignmentActivity } from '@/lib/exercise-book/contract';
import { dueText, learnerReadinessText } from '@/lib/exercise-book/model';

import { reviewHref, runnerHref } from './exercise-book-links';
import { ErrorV2, LoadingV2 } from './exercise-book-states-v2';
import styles from './exercise-book-v2.module.css';

type RowState = { word: string; tone: 'muted' | 'accent' | 'ink' | 'mark'; action: string; open: boolean; reason?: string };

function rowState(activity: LearnerAssignmentActivity, pastDue: boolean): RowState {
  if (activity.readiness !== 'ready') {
    return {
      word: 'Chưa mở', tone: 'muted', action: 'Chưa làm được', open: false,
      reason: `${learnerReadinessText(activity.readiness_reasons)} · không tính vào số bài phải nộp`,
    };
  }
  const late = pastDue || activity.my_status === 'expired';
  if (activity.my_status === 'submitted') return { word: 'Đã nộp', tone: 'ink', action: 'Làm lại', open: !late };
  if (late) return { word: 'Quá hạn · chưa nộp', tone: 'mark', action: 'Hết hạn', open: false, reason: 'Đã quá hạn nộp.' };
  if (activity.my_status === 'in_progress') return { word: 'Đang làm', tone: 'accent', action: 'Làm tiếp', open: true };
  return { word: 'Chưa làm', tone: 'muted', action: 'Bắt đầu', open: true };
}

function ActivityRow({ activity, pastDue }: { activity: LearnerAssignmentActivity; pastDue: boolean }) {
  const state = rowState(activity, pastDue);
  const reasonId = `exercise-book-reason-${activity.item_id}-${activity.activity_id}`;
  const name = `Bài ${activity.position}`;
  const doing = state.open && activity.my_status === 'in_progress';
  const review = activity.my_status === 'submitted' && activity.latest_attempt_id;
  return (
    <li className={cx(styles.row, doing && styles.rowDoing, activity.readiness !== 'ready' && styles.rowLocked)}>
      <span className={styles.rowNum}>{name}</span>
      <div className={styles.rowMain}>
        <h3 className={styles.rowTitle}>{activity.title}</h3>
        {state.reason ? <p className={styles.rowMeta} id={reasonId}>{state.reason}</p> : null}
      </div>
      <span className={cx(styles.rowState, styles[state.tone])}>{state.word}</span>
      <div className={styles.rowActions}>
        {review ? <a className={styles.textAction} href={reviewHref(activity.latest_attempt_id!)} aria-label={`Xem lại ${name}`}>Xem lại</a> : null}
        {state.open
          ? <Button variant={doing ? 'primary' : 'secondary'} href={runnerHref(activity)} aria-label={`${state.action} ${name}`}>{state.action}</Button>
          : review ? null
            : <Button variant="secondary" disabled aria-label={`${state.action}: ${name}`} aria-describedby={reasonId}>{state.action}</Button>}
      </div>
    </li>
  );
}

function AssignmentSection({ assignment, now }: { assignment: LearnerAssignment; now: number }) {
  const due = dueText(assignment.due_at, now);
  const activities = [...assignment.activities].sort((left, right) => left.position - right.position);
  // Locked activities do not count toward completion (QA G11).
  const countable = activities.filter((activity) => activity.readiness === 'ready');
  const locked = activities.filter((activity) => activity.readiness !== 'ready');
  const done = countable.filter((activity) => activity.my_status === 'submitted').length;
  const missed = countable.filter((activity) => activity.my_status !== 'submitted').length;
  return (
    <section className={styles.assignment} aria-label={assignment.title}>
      <div className={styles.assignmentHead}>
        <h2 className={styles.assignmentTitle}>{assignment.title}</h2>
        <p className={cx(styles.due, due.past && styles.mark)}>{due.text}</p>
      </div>
      <p className={styles.progressLine}>
        {countable.length ? `Đã nộp ${done} trên ${countable.length} bài` : 'Chưa có bài nào mở'}
        {countable.length && locked.length ? ` · Bài ${locked.map((activity) => activity.position).join(', ')} chưa mở, không tính` : ''}
      </p>
      {due.past && missed > 0 ? (
        <Notice kind="warning" live="none" title="Đợt bài này đã hết hạn.">
          Bài chưa nộp thì không nộp được nữa; bài đã nộp vẫn xem lại được. Cần nộp muộn, hãy hỏi giáo viên giao lại.
        </Notice>
      ) : null}
      <ol className={styles.rows}>
        {activities.map((activity) => <ActivityRow key={activity.activity_id} activity={activity} pastDue={due.past} />)}
      </ol>
    </section>
  );
}

function HowItWorks() {
  return (
    <aside className={styles.aside} aria-label="Cách làm sách bài tập">
      <section className={styles.panel}>
        <h2 className={styles.panelTitle}>Cách làm một bài</h2>
        <ol className={styles.steps}>
          <li>Mở bài, nghe và trả lời. Câu trả lời tự lưu; nghe lại bao nhiêu lần cũng được.</li>
          <li>Bấm “Nộp bài”. Còn ô trống thì trang hỏi lại trước khi nộp.</li>
          <li>Sau khi nộp, xem đáp án tham chiếu và giải thích để tự đối chiếu. Bài không có điểm.</li>
        </ol>
      </section>
      <section className={styles.panel}>
        <h2 className={styles.panelTitle}>Hạn nộp</h2>
        <p>Tính theo giờ Việt Nam. Trước hạn, bài đã nộp có thể làm lại. Qua hạn thì không nộp được nữa, nhưng vẫn xem lại bài đã nộp.</p>
      </section>
      <section className={styles.panel}>
        <h2 className={styles.panelTitle}>Bài chưa mở</h2>
        <p>Bài thiếu audio hoặc đang kiểm tra lại đề vẫn hiện để bạn biết, nhưng chưa làm được và không tính vào số bài phải nộp.</p>
      </section>
    </aside>
  );
}

export function AssignmentsV2({ items, now, error, busy, hasMore, onReload, onMore }: {
  items: LearnerAssignment[] | null;
  now: number;
  error: string;
  busy: boolean;
  hasMore: boolean;
  onReload: () => void;
  onMore: () => void;
}) {
  const toClass = <a className={styles.textAction} href="/course/assigned">Về lớp học</a>;
  if (!items) {
    return error
      ? <ErrorV2 title="Không tải được danh sách bài" body={`${error} Câu trả lời đã lưu không bị ảnh hưởng.`} onRetry={onReload} retrying={busy}>{toClass}</ErrorV2>
      : <LoadingV2 title="Đang tải bài được giao" />;
  }
  if (!items.length) {
    return (
      <PageState kind="empty" headingLevel={1} title="Bạn chưa được giao bài nào trong sách bài tập"
        body="Khi giáo viên giao bài, bài sẽ hiện ở đây kèm hạn nộp."
        action={<span className={styles.actionRow}>{toClass}<a className={styles.textAction} href="/listening">Luyện Listening tự do</a></span>} />
    );
  }
  return (
    <>
      <header className={styles.header}>
        <h1 className={styles.title}>Sách bài tập Listening</h1>
        <p className={styles.subtitle}>
          Bài giáo viên giao cho lớp bạn. Bạn làm, nộp trước hạn, rồi tự đối chiếu với đáp án tham chiếu và lời giải thích.
          Không chấm điểm tự động, không tính lượt chấm AI.
        </p>
      </header>
      <div className={styles.columns}>
        <div className={styles.stack}>
          {items.map((assignment) => <AssignmentSection key={assignment.assignment_id} assignment={assignment} now={now} />)}
          {error ? <Notice kind="error" title="Chưa tải thêm được.">{error}</Notice> : null}
          {hasMore ? (
            <div className={styles.actionRow}>
              <Button variant="secondary" loading={busy} loadingLabel="Đang tải…" onClick={onMore}>{error ? 'Thử lại' : 'Xem thêm'}</Button>
            </div>
          ) : null}
        </div>
        <HowItWorks />
      </div>
    </>
  );
}
