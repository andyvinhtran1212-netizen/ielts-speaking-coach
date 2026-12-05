'use client';

import { useCallback, useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { useExerciseBookApi } from '@/lib/exercise-book/api-context';
import type { LearnerActivityStatus, LearnerAssignment, LearnerAssignmentActivity } from '@/lib/exercise-book/contract';
import { errorText, formatVnTime, readinessText } from '@/lib/exercise-book/model';

import { reviewHref } from './exercise-book-runner';
import styles from './exercise-book-v2.module.css';

const MY_STATUS: Record<LearnerActivityStatus, string> = {
  not_started: 'Chưa làm',
  in_progress: 'Đang làm',
  submitted: 'Đã nộp',
  expired: 'Quá hạn',
};

export const runnerHref = (activity: Pick<LearnerAssignmentActivity, 'test_id' | 'item_id'>) =>
  `/listening/exercise-book/tests/${encodeURIComponent(activity.test_id)}?class_item=${encodeURIComponent(activity.item_id)}`;

function ActivityRow({ activity, pastDue, embedded }: { activity: LearnerAssignmentActivity; pastDue: boolean; embedded?: boolean }) {
  const reasonId = `exercise-book-reason-${activity.item_id}-${activity.activity_id}`;
  const locked = activity.readiness !== 'ready';
  const open = !locked && !pastDue && activity.my_status !== 'expired';
  const action = activity.my_status === 'in_progress' ? 'Làm tiếp' : activity.my_status === 'submitted' ? 'Làm lại' : 'Bắt đầu';
  if (embedded) {
    return (
      <li className={styles.activityRow}>
        <h3 className={styles.activityTitle}>{activity.position}. {activity.title}</h3>
        <p className={styles.metaText}>Trạng thái: {MY_STATUS[activity.my_status]}</p>
        {locked && <p className={styles.metaText} id={reasonId}>{readinessText(activity.readiness_reasons)}</p>}
        {!locked && !open && <p className={styles.metaText} id={reasonId}>Đã quá hạn nộp.</p>}
        <div className={styles.activityActions}>
          {open
            ? <a className={styles.primaryBtn} href={runnerHref(activity)}>{action}</a>
            : <button type="button" className={styles.secondaryBtn} disabled aria-describedby={reasonId}>{action}</button>}
          {activity.my_status === 'submitted' && activity.latest_attempt_id && (
            <a className={styles.secondaryBtn} href={reviewHref(activity.latest_attempt_id)}>Xem tự đối chiếu</a>
          )}
        </div>
      </li>
    );
  }
  return (
    <li className="programme-review-item">
      <h3>{activity.position}. {activity.title}</h3>
      <p>Trạng thái: {MY_STATUS[activity.my_status]}</p>
      {locked && <p id={reasonId}>{readinessText(activity.readiness_reasons)}</p>}
      {!locked && !open && <p id={reasonId}>Đã quá hạn nộp.</p>}
      {open
        ? <a className="programme-submit" href={runnerHref(activity)} style={{ minHeight: 44, display: 'inline-flex', alignItems: 'center' }}>{action}</a>
        : <button type="button" disabled aria-describedby={reasonId} style={{ minHeight: 44 }}>{action}</button>}
      {activity.my_status === 'submitted' && activity.latest_attempt_id && (
        <a href={reviewHref(activity.latest_attempt_id)} style={{ minHeight: 44, display: 'inline-flex', alignItems: 'center', marginInlineStart: 12 }}>Xem tự đối chiếu</a>
      )}
    </li>
  );
}

function AssignmentCard({ assignment, now, embedded }: { assignment: LearnerAssignment; now: number; embedded?: boolean }) {
  const due = Date.parse(assignment.due_at);
  const pastDue = Number.isFinite(due) && due <= now;
  // Locked activities do not count toward completion (QA G11).
  const countable = assignment.activities.filter((activity) => activity.readiness === 'ready');
  const done = countable.filter((activity) => activity.my_status === 'submitted').length;
  return (
    <section className={embedded ? styles.assignmentCard : 'programme-result'} aria-label={assignment.title}>
      <h2 className={embedded ? styles.assignmentTitle : undefined}>{assignment.title}</h2>
      <p className={embedded ? styles.metaText : undefined}>Hạn nộp: {formatVnTime(assignment.due_at)}{pastDue ? ' · đã quá hạn' : ''}</p>
      <p className={embedded ? styles.metaText : undefined}>Đã nộp {done}/{countable.length} activity</p>
      <progress className={embedded ? styles.progress : undefined} value={done} max={Math.max(countable.length, 1)} aria-label={`Đã nộp ${done} trên ${countable.length} activity`} />
      <ol className={embedded ? styles.activityList : undefined} style={embedded ? undefined : { listStyle: 'none', padding: 0 }}>
        {[...assignment.activities].sort((left, right) => left.position - right.position).map((activity) => (
          <ActivityRow key={activity.activity_id} activity={activity} pastDue={pastDue} embedded={embedded} />
        ))}
      </ol>
    </section>
  );
}

export function ExerciseBookAssignments({ embedded = false }: { embedded?: boolean } = {}) {
  const { status, user } = useAuth();
  const ShellTag = embedded ? 'div' : 'main';
  const shellClass = embedded ? styles.surface : 'programme-runner';
  if (status === 'signed-out') {
    return (
      <ShellTag className={shellClass}>
        <a className={embedded ? styles.primaryBtn : undefined} href="/login">Đăng nhập để xem bài được giao</a>
      </ShellTag>
    );
  }
  if (status !== 'signed-in') {
    return (
      <ShellTag className={shellClass}>
        <p className={embedded ? styles.noticeBox : undefined} role="status">Đang kiểm tra đăng nhập…</p>
      </ShellTag>
    );
  }
  return <AssignmentsSession key={user?.id || ''} embedded={embedded} />;
}

function AssignmentsSession({ embedded = false }: { embedded?: boolean }) {
  const api = useExerciseBookApi();
  const [items, setItems] = useState<LearnerAssignment[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(0);

  const load = useCallback(async (next: string | null) => {
    setBusy(true);
    setError('');
    try {
      const page = await api.listMyAssignments({ cursor: next });
      setNow(Date.now());
      setItems((current) => (next && current ? [...current, ...page.items] : page.items));
      setCursor(page.next_cursor);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }, [api]);

  useEffect(() => { void load(null); }, [load]);

  const ShellTag = embedded ? 'div' : 'main';
  return (
    <ShellTag className={embedded ? styles.surface : 'programme-runner'}>
      <header className={embedded ? styles.header : 'programme-runner__header'}>
        {embedded ? <p className={styles.eyebrow}>Sách bài tập</p> : null}
        <h1 className={embedded ? styles.title : undefined}>Sách bài tập được giao</h1>
        <p className={embedded ? styles.subtitle : undefined}>Listening · tự đối chiếu sau khi nộp, không chấm điểm tự động</p>
      </header>
      {error && (
        <div role="alert" className={embedded ? styles.alertBox : undefined}>
          <p>{error}</p>
          <div className={embedded ? styles.actionRow : undefined}>
            <button type="button" className={embedded ? styles.secondaryBtn : undefined} disabled={busy} onClick={() => void load(null)}>Thử lại</button>
          </div>
        </div>
      )}
      {!items && !error && <p className={embedded ? styles.noticeBox : undefined} role="status">Đang tải bài được giao…</p>}
      {items && !items.length && <p className={embedded ? styles.noticeBox : undefined}>Bạn chưa được giao bài nào trong sách bài tập.</p>}
      {items?.map((assignment) => <AssignmentCard key={assignment.assignment_id} assignment={assignment} now={now} embedded={embedded} />)}
      {cursor && (
        <div className={embedded ? styles.actionRow : undefined}>
          <button type="button" className={embedded ? styles.secondaryBtn : undefined} disabled={busy} onClick={() => void load(cursor)}>
            {busy ? 'Đang tải…' : 'Xem thêm'}
          </button>
        </div>
      )}
      <p className={embedded ? styles.footerNav : undefined}><a className={embedded ? styles.textAction : undefined} href="/course/assigned">Về lớp học</a></p>
    </ShellTag>
  );
}
