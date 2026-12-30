'use client';

// The new Today page (LEARNERCORE-0063 T14), drawn at /home only when
// `learnerV2Enabled(me)` (FR-075; the switch is `home-tree-switch.tsx`, which
// loads this module lazily so the old tree gets no new CSS or request).
//
// - One `GET /api/student/today` on entry; the layout follows `state` and
//   `banner` as the server returns them, never re-derived here (FR-019).
// - Each block gets its own slice and its own `degraded` flag (FR-026): a broken
//   part fails only its block; a source that does not exist yet is simply empty
//   and its block is hidden. "Thử lại" in a failed block reads the page again
//   quietly (item 696).
// - Links go only to live routes (`liveHref`), so no block points at a 404.
// - The only write is `POST /api/student/today/seen`, once the learner has
//   scrolled to the last row of "Vừa có kết quả" (FR-078, Scenario 5); a failure
//   is logged and the same results come back next time.
// - Assigned rows open their exact item through `openClassAssignment`, the same
//   code `/my-class` uses (FR-022), so there is no second URL builder.
//
// `home.css` stays loaded under this tree (the layout is a server component and
// cannot read the flag): `LearnerFrame` owns the v2 shell and `av2-root av2-body`
// + `av2FontClass` scope every colour, margin and link rule against `home.css`.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

import { BlockError, BlockRetry } from '@/components/learner/block-retry';
import { LearnerFrame } from '@/components/learner/learner-frame';
import { resumeClassNote } from '@/components/learner/resume-class-due';
import { usePhone } from '@/components/learner/practice-list/use-phone';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { StatusBadge } from '@/components/ui/status-badge';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { openClassAssignment } from '@/lib/class-assignment-open';
import { COURSE_ACCESS_ACTIONS } from '@/lib/course-access-labels.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';
import { assignmentAction, normalizeClassAssignment } from '@/lib/my-class-model.mjs';
import {
  accessBannerView,
  assignedRows,
  creditRows,
  creditTotalLabel,
  creditsUpcomingCopy,
  emptyDay,
  emptyDayOnlineOnly,
  goalCopy,
  greetingCopy,
  hasAssignedWork,
  hasClassCredits,
  lessonActionCopy,
  mergeToday,
  minutesCopy,
  noCourseLead,
  normalizeToday,
  orderStatusCopy,
  resumeKindCopy,
  returningNextAction,
  todayHeading,
  vnDateCopy,
  stateUnread,
} from '@/lib/today-v2-model.mjs';
import { getBrowserJson, postBrowserJsonAt } from '@/lib/browser-api';
import { readSnapshot, saveSnapshot } from '@/lib/learner-snapshot';
import { noteRead, useTabRefresh } from '@/lib/use-tab-refresh';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { av2FontClass } from '@/styles/av2/fonts';

import styles from './today-v2.module.css';

type Today = NonNullable<ReturnType<typeof normalizeToday>>;
type ClassRow = NonNullable<ReturnType<typeof normalizeClassAssignment>>;
type Phase =
  | { kind: 'loading' }
  | { kind: 'error'; sessionNotCurrent: boolean }
  | { kind: 'ready'; today: Today; owner: string };

const LIBRARY = liveHref({ href: '/library', today: null });
const COURSES = liveHref({ href: '/courses', today: null });
const COURSE = liveHref({ href: '/course', today: null });
const TESTS = liveHref({ href: '/tests', today: null });
const ACTIVATE = liveHref({ href: '/activate', today: null });
const ACCOUNT = liveHref({ href: '/account', today: null });
const PRACTICE = liveHref({ href: '/practice', today: '/speaking' });
const PROGRESS = liveHref({ href: '/progress', today: null });
const GRAMMAR = liveHref({ href: '/grammar', today: null });
const GRAMMAR_ERRORS = GRAMMAR ? `${GRAMMAR}?mode=learning#diem-can-cung-co` : null;
const ASSIGNED = liveHref({ href: '/course/assigned', today: '/my-class' });

function enrollHref(code: string): string | null {
  return liveHref({ href: `/enroll/${encodeURIComponent(code)}`, today: null });
}

function Section({ title, children, label }: { title: string; children: React.ReactNode; label?: string }) {
  return (
    <section className={styles.block} aria-label={label ?? title}>
      <h2 className={styles.blockTitle}>{title}</h2>
      {children}
    </section>
  );
}

// ── blocks ────────────────────────────────────────────────────────────────────

function NextLesson({ lesson }: { lesson: NonNullable<Today['nextLesson']> }) {
  const parts = [
    lesson.courseName,
    lesson.stageNo ? `Chặng ${lesson.stageNo}` : null,
    lesson.lessonNo && lesson.lessonCount ? `Bài ${lesson.lessonNo} trên ${lesson.lessonCount}` : null,
  ].filter(Boolean);
  const facts = [
    minutesCopy(lesson.videoSeconds) ? `Video ${minutesCopy(lesson.videoSeconds)}` : null,
    lesson.practiceItems ? `${lesson.practiceItems} câu luyện` : null,
  ].filter(Boolean);
  return (
    <Section title="Bài tiếp theo trong lộ trình">
      {parts.length ? <p className={styles.meta}>{parts.join(' · ')}</p> : null}
      <p className={styles.itemTitle}>{lesson.title}</p>
      {facts.length ? <p className={styles.meta}>{facts.join(' · ')}</p> : null}
      <Button href={lesson.href} variant="primary">{lessonActionCopy(lesson)}</Button>
    </Section>
  );
}

function FirstDay({ lesson }: { lesson: NonNullable<Today['nextLesson']> }) {
  const parts = [
    lesson.stageNo ? `Chặng ${lesson.stageNo}` : null,
    lesson.lessonNo && lesson.lessonCount ? `Bài ${lesson.lessonNo} trên ${lesson.lessonCount}` : null,
  ].filter(Boolean);
  const facts = [
    minutesCopy(lesson.videoSeconds) ? `Video ${minutesCopy(lesson.videoSeconds)}` : null,
    lesson.practiceItems ? `${lesson.practiceItems} câu luyện` : null,
  ].filter(Boolean);
  const cta = lesson.lessonNo ? `Bắt đầu bài ${lesson.lessonNo}` : 'Bắt đầu bài';
  return (
    <Section title="Bài đầu tiên">
      {lesson.courseName ? <p className={styles.meta}>Khoá {lesson.courseName} đã mở.</p> : null}
      {parts.length ? <p className={styles.meta}>{parts.join(' · ')}</p> : null}
      <p className={styles.itemTitle}>{lesson.title}</p>
      {facts.length ? <p className={styles.meta}>{facts.join(' · ')}</p> : null}
      <div className={styles.actions}>
        <Button href={lesson.href} variant="primary">{cta}</Button>
      </div>
      <p className={styles.meta}>
        Thứ tự trong lộ trình là gợi ý; bạn mở được mọi bài của khoá.
        {COURSE ? <> <a className={styles.link} href={COURSE}>Xem cả lộ trình</a></> : null}
      </p>
    </Section>
  );
}

function Assigned({ today, opening, onOpen }: {
  today: Today; opening: string | null; onOpen: (row: ClassRow) => void;
}) {
  const titles = useId();
  const assignedDegraded = today.degraded.has('assigned');
  const mockExamsDegraded = today.degraded.has('mock_exams');
  if (!assignedDegraded && !hasAssignedWork(today)) return null;
  const rows = assignedDegraded ? [] : assignedRows(today.assigned.map(normalizeClassAssignment));
  return (
    <Section title="Bài được giao, hạn hôm nay và ngày mai">
      {assignedDegraded ? <BlockError title="Bài được giao" /> : null}
      {rows.length ? (
        <ul className={styles.list}>
          {rows.map(({ row, overdue }) => {
            const action = assignmentAction(row);
            const due = vnDateCopy(row.assignment.dueAt);
            return (
              <li key={row.itemId} className={styles.row}>
                <div className={styles.rowText}>
                  <span className={styles.itemTitle} id={`${titles}-${row.itemId}`}>{row.assignment.title}</span>
                  <span className={styles.meta}>
                    {overdue ? <StatusBadge set="work" value="overdue" /> : null}
                    {due ? <span>Hạn {due}</span> : null}
                    {/* The button opens the task itself, so this is the only way to the note (item 609). */}
                    {ASSIGNED && row.assignment.instructions?.trim() ? (
                      <a className={`${styles.link} ${styles.standalone}`} href={ASSIGNED}
                        aria-describedby={`${titles}-${row.itemId}`}>Có dặn dò của giáo viên</a>
                    ) : null}
                  </span>
                </div>
                {action && action.kind !== 'closed' ? (
                  <Button
                    variant="secondary"
                    loading={opening === row.itemId}
                    loadingLabel="Đang mở…"
                    onClick={() => onOpen(row as ClassRow)}
                  >
                    {action.label}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {mockExamsDegraded ? (
        <p className={styles.meta}>
          Chưa tải được kỳ thi đang mở.{' '}
          {TESTS ? <a className={styles.link} href={TESTS}>Bạn xem ở trang Thi thử.</a> : 'Bạn xem ở trang Thi thử.'}
        </p>
      ) : today.mockExams.length ? (
        <ul className={styles.list}>
          {today.mockExams.map((exam) => (
            <li key={exam.href} className={styles.row}>
              <div className={styles.rowText}>
                <span className={styles.itemTitle}>{exam.title}</span>
                {vnDateCopy(exam.closesAt) ? <span className={styles.meta}>Đóng {vnDateCopy(exam.closesAt)}</span> : null}
              </div>
              <Button href={exam.href} variant="secondary">
                {exam.hasSittingInProgress ? 'Thi tiếp' : 'Mở kỳ thi'}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {!assignedDegraded && today.dueLater > 0 ? (
        <p className={styles.meta}>
          Còn {today.dueLater} bài hạn sau ngày mai hoặc không có hạn, không tính vào việc hôm nay.
          {ASSIGNED ? <> <a className={styles.link} href={ASSIGNED}>Xem bài được giao</a></> : null}
        </p>
      ) : null}
      {!assignedDegraded && today.overdueOld > 0 ? (
        <p className={styles.meta}>
          {ASSIGNED
            ? <a className={`${styles.link} ${styles.standalone}`} href={ASSIGNED}>Bài quá hạn cũ: {today.overdueOld}</a>
            : `Bài quá hạn cũ: ${today.overdueOld}`}
        </p>
      ) : null}
    </Section>
  );
}

function Resume({ today }: { today: Today }) {
  if (today.degraded.has('resume')) {
    return <Section title="Làm tiếp khi rảnh"><BlockError title="Làm tiếp khi rảnh" /></Section>;
  }
  if (!today.resume.length) return null;
  return (
    <Section title="Làm tiếp khi rảnh">
      <ul className={styles.list}>
        {today.resume.map((item) => (
          <li key={item.href} className={styles.row}>
            <div className={styles.rowText}>
              <span className={styles.itemTitle}>{item.title}</span>
              <span className={styles.meta}>
                {resumeKindCopy(item.kind)}
                {item.progress ? ` · ${item.progress.done} trên ${item.progress.total} phần` : ''}
              </span>
              {resumeClassNote(item) ? <span className={styles.meta}>{resumeClassNote(item)}</span> : null}
            </div>
            <Button href={item.href} variant="secondary">Làm tiếp</Button>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function Credits({ today }: { today: Today }) {
  // Not there, failed, or a legacy class code with no credits: hidden, never 0 (FR-024).
  if (!today.credits || today.degraded.has('credits')) return null;
  const rows = creditRows(today.credits);
  const scopeLabel = creditTotalLabel(today.credits);
  return (
    <Section title="Lượt chấm AI">
      <ul className={styles.list}>
        {rows.map((row) => (
          <li key={row.kind} className={styles.creditRow}>
            <span className={styles.creditNumber}>{row.remaining}</span>
            <span className={styles.meta}>{row.label}</span>
          </li>
        ))}
      </ul>
      {scopeLabel ? <p className={styles.meta}>{scopeLabel}</p> : null}
      {hasClassCredits(today.credits) ? (
        <p className={styles.meta}>Hết lượt thì liên hệ giáo viên để được cấp thêm.</p>
      ) : null}
      <p className={styles.meta}>Luyện Listening, Reading, từ vựng và ngữ pháp không tính lượt.</p>
    </Section>
  );
}

/** Height of the sticky phone bar, which covers the end of the viewport. */
function bottomBarHeight(at: Element, phone: boolean): number {
  if (!phone) return 0;
  return Number.parseFloat(getComputedStyle(at).getPropertyValue('--av2-bottombar-h')) || 0;
}

function NewResults({ today, watch, onSeen }: { today: Today; watch: string | null; onSeen: () => void }) {
  const shown = !today.degraded.has('new_results') && today.newResults.length > 0;
  const watchedRow = useRef<HTMLLIElement>(null);
  const phone = usePhone();
  // Seen means the last row not seen yet was on screen: below the first screen,
  // results the learner never scrolled to must come back next time. Nothing is
  // seen in a hidden tab, so the watch starts again when the tab is shown.
  useEffect(() => {
    const row = watchedRow.current;
    if (!shown || !row) return undefined;
    let observer: IntersectionObserver | null = null;
    const stop = () => {
      observer?.disconnect();
      document.removeEventListener('visibilitychange', start);
    };
    const seen = () => { stop(); onSeen(); };
    function start() {
      observer?.disconnect();
      if (document.hidden) return;
      if (typeof IntersectionObserver !== 'function') { seen(); return; }
      observer = new IntersectionObserver((entries) => {
        if (!document.hidden && entries.some((entry) => entry.isIntersecting && entry.intersectionRatio >= 0.5)) seen();
      }, { threshold: 0.5, rootMargin: `0px 0px -${bottomBarHeight(row as Element, phone)}px 0px` });
      observer.observe(row as Element);
    }
    document.addEventListener('visibilitychange', start);
    start();
    return stop;
    // Turning the device can bring the bottom bar in: watch again with its height.
  }, [shown, watch, onSeen, phone]);
  if (today.degraded.has('new_results')) {
    return <Section title="Vừa có kết quả"><BlockError title="Vừa có kết quả" /></Section>;
  }
  if (!shown) return null;
  return (
    <Section title="Vừa có kết quả">
      <ul className={styles.list}>
        {today.newResults.map((result) => (
          <li key={result.key} ref={result.key === watch ? watchedRow : undefined} className={styles.row}>
            <div className={styles.rowText}>
              <span className={styles.itemTitle}>{result.title}</span>
              {vnDateCopy(result.returnedAt) ? <span className={styles.meta}>Trả {vnDateCopy(result.returnedAt)}</span> : null}
            </div>
            <Button href={result.href} variant="secondary">Mở phiếu</Button>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function RepeatError({ today }: { today: Today }) {
  const error = today.repeatError;
  if (!error) return null;
  return (
    <Section title="Lỗi đang lặp lại">
      <p className={styles.itemTitle}>{error.label}</p>
      <p className={styles.meta}>Gặp ở {error.count} trên {error.of} bài gần đây.</p>
      {error.practiceUnread ? <p className={styles.meta}>Chưa đọc được kết quả luyện tập gần đây, nên lỗi này có thể bạn đã sửa. Tải lại trang để thử lại.</p> : null}
      <div className={styles.actions}>
        {error.reviewHref ? <Button href={error.reviewHref} variant="secondary">Ôn 10 phút</Button> : null}
        {GRAMMAR_ERRORS ? <a className={`${styles.link} ${styles.standalone}`} href={GRAMMAR_ERRORS}>Xem cả {error.totalErrors} lỗi</a> : null}
      </div>
    </Section>
  );
}

function Returning({ today, opening, onOpen }: {
  today: Today; opening: string | null; onOpen: (row: ClassRow) => void;
}) {
  const returning = today.returning;
  if (!returning) return null;
  const action = returningNextAction(today);
  const assignedRow = action.kind === 'assigned' ? normalizeClassAssignment(action.item) : null;
  const href = action.kind === 'link' ? action.href : null;
  return (
    <Section title={`Chào bạn quay lại sau ${returning.daysAway} ngày`}>
      {returning.last ? (
        <p className={styles.meta}>
          Lần trước:{' '}
          {returning.last.reviewHref
            ? <a className={styles.link} href={returning.last.reviewHref}>{returning.last.title}</a>
            : returning.last.title}
        </p>
      ) : null}
      <div className={styles.actions}>
        {assignedRow ? (
          <Button
            variant="primary"
            loading={opening === assignedRow.itemId}
            loadingLabel="Đang mở…"
            onClick={() => onOpen(assignedRow as ClassRow)}
          >
            {action.label}
          </Button>
        ) : href ? (
          <Button href={href} variant="primary">{action.label}</Button>
        ) : null}
      </div>
    </Section>
  );
}

function Banner({ today }: { today: Today }) {
  if (today.degraded.has('access')) return null;
  if (today.banner === 'credits_upcoming') {
    return (
      <Notice
        kind="warning"
        title={creditsUpcomingCopy(today.credits)}
        live="none"
        action={ACCOUNT ? (
          <Button href={ACCOUNT} variant="secondary">
            Xem tài khoản
          </Button>
        ) : undefined}
      >
        Bài Writing và Speaking mới sẽ chấm được từ ngày bắt đầu kỳ mới.
        Luyện Listening, Reading, từ vựng và ngữ pháp vẫn không tính lượt.
      </Notice>
    );
  }
  if (today.banner === 'out_of_credits') {
    return (
      <Notice kind="warning" title="Bạn đã dùng hết lượt chấm AI." live="none">
        Bài Writing và Speaking mới chưa được chấm cho tới khi có thêm lượt.
        Luyện Listening, Reading, từ vựng và ngữ pháp vẫn không tính lượt.
        {ACCOUNT ? <> <a className={styles.link} href={ACCOUNT}>Xem khoá học và lượt AI</a>.</> : null}
      </Notice>
    );
  }
  const view = accessBannerView(today);
  if (!view) return null;
  return (
    <Notice
      kind="warning"
      title={view.headline}
      live="none"
      action={view.renewHref ? (
        <Button href={view.renewHref} variant="secondary">
          {COURSE_ACCESS_ACTIONS.renew}
        </Button>
      ) : undefined}
    >
      {view.body}
    </Notice>
  );
}

function EmptyDay({ today }: { today: Today }) {
  if (!emptyDay(today)) return null;
  // D-337: a buyer with only an online course sees course copy and no
  // "Bài được giao" button; class learners keep the class copy.
  const onlineOnly = emptyDayOnlineOnly(today);
  const assignedHref = onlineOnly ? null : ASSIGNED;
  if (!PRACTICE && !assignedHref && !LIBRARY) return null;
  return (
    <Section title={onlineOnly ? 'Khoá của bạn chưa có bài mới' : 'Chưa có bài nào được giao'}>
      <p className={styles.meta}>Trong lúc chờ, bạn vẫn luyện tập được.</p>
      <div className={styles.actions}>
        {PRACTICE ? (
          <Button href={PRACTICE} variant={today.resume.length ? 'secondary' : 'primary'}>Luyện tập</Button>
        ) : null}
        {assignedHref ? <Button href={assignedHref} variant="secondary">Bài được giao</Button> : null}
        {LIBRARY ? <a className={`${styles.link} ${styles.standalone}`} href={LIBRARY}>Đọc thư viện miễn phí</a> : null}
      </div>
    </Section>
  );
}

function NoCourse({ today }: { today: Today }) {
  if (stateUnread(today)) {
    // The state is worked out from these reads: a failed one is not proof that
    // a paying or class learner has no course (FR-026).
    return (
      <Section title="Khoá học của bạn">
        <BlockError title="Khoá học của bạn" />
        <div className={styles.actions}>
          {PRACTICE ? <Button href={PRACTICE} variant="secondary">Luyện tập</Button> : null}
          {LIBRARY ? <a className={`${styles.link} ${styles.standalone}`} href={LIBRARY}>Đọc thư viện miễn phí</a> : null}
        </div>
      </Section>
    );
  }
  const lead = noCourseLead({
    courses: Boolean(COURSES),
    activate: Boolean(ACTIVATE),
    practice: Boolean(PRACTICE),
    library: Boolean(LIBRARY),
  });
  return (
    <Section title="Bạn chưa có khoá học">
      {today.trialTodayLeft !== null ? (
        <p className={styles.meta}>Chấm thử hôm nay còn {today.trialTodayLeft} bài.</p>
      ) : null}
      {lead ? <p className={styles.meta}>{lead}</p> : null}
      <div className={styles.actions}>
        {COURSES ? <Button href={COURSES} variant="primary">Xem các khoá</Button> : null}
        {ACTIVATE ? <Button href={ACTIVATE} variant="secondary">Nhập mã kích hoạt của lớp</Button> : null}
        {PRACTICE ? <Button href={PRACTICE} variant={COURSES ? 'secondary' : 'primary'}>Luyện tập</Button> : null}
        {LIBRARY ? <a className={`${styles.link} ${styles.standalone}`} href={LIBRARY}>Đọc thư viện miễn phí</a> : null}
      </div>
    </Section>
  );
}

function OrderPending({ today }: { today: Today }) {
  if (today.degraded.has('orders_open')) {
    // The server says an order is pending; a failed order list is that
    // block's own error, never "no course" (FR-026).
    return <Section title="Đơn đăng ký của bạn"><BlockError title="Đơn đăng ký" /></Section>;
  }
  if (!today.orders.length) return <NoCourse today={today} />;
  return (
    <Section title="Đơn đăng ký của bạn">
      <ul className={styles.list}>
        {today.orders.map((order) => {
          const href = enrollHref(order.code);
          const supplement = vnDateCopy(order.supplementBy);
          return (
            <li key={order.code} className={styles.row}>
              <div className={styles.rowText}>
                <span className={styles.itemTitle}>{order.productTitle || 'Khoá học'}</span>
                <span className={styles.meta}>Mã đơn {order.code} · {orderStatusCopy(order.status)}</span>
                {order.status === 'needs_info' ? (
                  <Notice kind="warning" title="Đơn cần bổ sung" live="none">
                    {supplement ? `Bổ sung trước ${supplement} để đơn được xác nhận.` : 'Bổ sung thông tin để đơn được xác nhận.'}
                  </Notice>
                ) : null}
              </div>
              {href ? <Button href={href} variant="secondary">Mở trang đơn</Button> : null}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

// ── page ──────────────────────────────────────────────────────────────────────

function CompletedCourse({ course }: { course: NonNullable<Today['completedCourse']> }) {
  const courseHref = liveHref({ href: course.href, today: COURSE }) ?? COURSE;
  return (
    <section className={styles.block} aria-label="Hoàn thành khoá học">
      <p className={styles.completedLine}>
        Đã học xong <strong>{course.courseName}</strong>.
      </p>
      {(TESTS || courseHref) ? (
        <p className={styles.completedLinks}>
          {TESTS ? <a className={`${styles.link} ${styles.standalone}`} href={TESTS}>Thi thử</a> : null}
          {TESTS && courseHref ? <span aria-hidden="true"> · </span> : null}
          {courseHref ? <a className={`${styles.link} ${styles.standalone}`} href={courseHref}>Về Lộ trình</a> : null}
        </p>
      ) : null}
    </section>
  );
}

export function TodayV2({ accountId }: { accountId: string }) {
  const router = useRouter();
  // Coming back with the Back button (item 615 B) starts from what was shown.
  const [phase, setPhase] = useState<Phase>(() => readSnapshot<Phase>(accountId, 'today') ?? { kind: 'loading' });
  const [opening, setOpening] = useState<string | null>(null);
  const accountRef = useRef(accountId);
  accountRef.current = accountId;
  const openingRef = useRef<string | null>(null);
  const seenSent = useRef<string | null>(null);

  // Every async step is owned by the account and the load that started it
  // (HOLD 10:28Z): a later load, an account switch or an unmount aborts it, and
  // its result is dropped instead of drawn under another account.
  // `loadRef` holds the read under way, so there is never a second one.
  const loadRef = useRef<AbortController | null>(null);
  useEffect(() => {
    // The page and its state may be kept when a task opens from here (by Next
    // on client navigation, by the browser's bfcache on the others): that task
    // must not still be "opening" on the way back.
    const clearOpening = () => {
      openingRef.current = null;
      setOpening(null);
    };
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) clearOpening(); };
    window.addEventListener('pageshow', onShow);
    return () => {
      window.removeEventListener('pageshow', onShow);
      loadRef.current?.abort();
      loadRef.current = null;
      clearOpening();
    };
  }, []);
  const readKey = `today:${accountId}`;

  // `quiet` (item 615, the tab is shown again or the learner came back): what
  // is on screen stays until an answer replaces it, and stays when the read
  // fails. `entry`: the page was opened, not only its tab. Resolves to false
  // when this read never reached the screen.
  const load = useCallback(async (quiet = false, entry = !quiet): Promise<boolean> => {
    if (quiet && (loadRef.current || openingRef.current)) return false;
    noteRead(readKey);
    loadRef.current?.abort();
    const controller = new AbortController();
    loadRef.current = controller;
    const owner = accountId;
    const stale = () => controller.signal.aborted || accountRef.current !== owner;
    const fail = (sessionNotCurrent: boolean) => {
      if (!quiet || sessionNotCurrent) setPhase({ kind: 'error', sessionNotCurrent });
    };
    if (!quiet) setPhase({ kind: 'loading' });
    try {
      const ok = await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (today)');
      if (stale()) return false;
      if (!ok) { fail(false); return true; }
      const raw: unknown = await withDeadline(getBrowserJson('/api/student/today', undefined, controller.signal));
      if (stale()) return false;
      const today = normalizeToday(raw);
      if (!today) { fail(false); return true; }
      setPhase((was) => ({ kind: 'ready', owner,
        today: quiet && was.kind === 'ready' && was.owner === owner ? mergeToday(was.today, today) : today }));
      if (entry) {
        // The read proved the session is signed in: settle any owed mock-exam
        // Speaking report, as the legacy Home does (home-behavior loadHome).
        // Fire and forget; a stuck sitting must never slow the page.
        const debt = (window as unknown as { SpeakingDebt?: { retryAll?: () => unknown } }).SpeakingDebt;
        if (debt && typeof debt.retryAll === 'function') debt.retryAll();
      }
      return true;
    } catch (caught) {
      if (stale()) return false;
      const err = caught as { status?: number; code?: string | null };
      fail(err?.status === 409 && err?.code === 'session_not_current');
      return true;
    } finally {
      if (loadRef.current === controller) loadRef.current = null;
    }
  }, [accountId, readKey]);

  // Runs on every entry: also when Next shows the kept page again.
  useEffect(() => {
    const kept = readSnapshot<Phase>(accountId, 'today');
    if (kept) setPhase((was) => (was.kind === 'ready' ? was : kept));
    void load(kept !== null, true);
  }, [accountId, load]);
  useTabRefresh(readKey, useCallback(() => void load(true), [load]));
  // "Thử lại" in a failed block (item 696). It takes the place of a read under
  // way, and of what that one owed (`entry`), so there is still only one.
  const retryBlocks = useCallback(async () => {
    if (openingRef.current) return false;
    loadRef.current?.abort();
    loadRef.current = null;
    return load(true, true);
  }, [load]);

  // Data drawn and acted on only by the account that loaded it.
  const owned = phase.kind === 'ready' && phase.owner === accountId ? phase : null;
  const today = owned?.today ?? null;
  useEffect(() => { if (owned) saveSnapshot(accountId, 'today', owned); }, [accountId, owned]);
  // New results come in above the ones already seen, so the row to reach is the
  // last one not seen yet, not the last of the block.
  const watch = today?.newResults.filter(({ key }) => today.unseenKeys.includes(key)).at(-1)?.key ?? null;
  const markSeen = useCallback(() => {
    if (!owned) return;
    const cursor = owned.today.seenCursor;
    if (!cursor || accountRef.current !== owned.owner) return;
    const key = `${owned.owner}|${cursor.seen_until}|${cursor.seen_key}`;
    if (seenSent.current === key) return;
    seenSent.current = key;
    const reached = owned.today.unseenKeys;
    setPhase((was) => (was.kind === 'ready' && was.owner === owned.owner
      ? { ...was, today: { ...was.today, unseenKeys: was.today.unseenKeys.filter((id) => !reached.includes(id)) } } : was));
    postBrowserJsonAt('/api/student/today/seen', '/api/student/today/seen', cursor).catch((caught: unknown) => {
      // FR-078: never shown to the learner; the same results come back next time.
      console.warn('[today] seen cursor not saved', caught instanceof Error ? caught.message : caught);
    });
  }, [owned]);

  const open = useCallback(async (row: ClassRow) => {
    if (openingRef.current) return;
    const owner = accountId;
    openingRef.current = row.itemId;
    setOpening(row.itemId);
    try {
      await openClassAssignment(row, { router, isCurrent: () => accountRef.current === owner });
    } catch (caught) {
      if (accountRef.current !== owner) return;
      const message = learnerErrorMessage(caught);
      if (message) window.showToast?.(`Không mở được bài: ${message}`, 'error', { timeout: 6000 });
      openingRef.current = null;
      setOpening(null);
    }
  }, [accountId, router]);

  let body: React.ReactNode;
  if (phase.kind === 'loading' || (phase.kind === 'ready' && !owned)) {
    body = <PageState kind="loading" title="Đang tải việc hôm nay" />;
  } else if (phase.kind === 'error') {
    const notice = phase.sessionNotCurrent ? (
      <Notice kind="warning" title="Tài khoản đang mở ở một thiết bị khác." live="alert">
        Đăng nhập lại ở thiết bị này để tiếp tục.
      </Notice>
    ) : (
      <Notice
        kind="error"
        title="Chưa tải được việc hôm nay"
        live="alert"
        action={<Button variant="secondary" onClick={() => void load()}>Thử lại</Button>}
      />
    );
    // The page keeps its name when nothing loads: one h1, as on a normal day.
    body = (
      <>
        <header className={styles.header}><h1 className={styles.heading}>Hôm nay</h1></header>
        {notice}
      </>
    );
  } else {
    const t = today as Today;
    const firstDay = t.state === 'first_day';
    const inCourse = t.state === 'learning' || firstDay;
    const goal = goalCopy(t.goal);
    body = (
      <>
        <header className={styles.header}>
          <h1 className={styles.heading}>{inCourse ? todayHeading(t) : greetingCopy(t.name)}</h1>
          {goal ? (
            PROGRESS ? <a className={`${styles.link} ${styles.standalone}`} href={PROGRESS}>{goal}</a> : <p className={styles.meta}>{goal}</p>
          ) : null}
        </header>
        {inCourse ? (
          <>
            <Returning today={t} opening={opening} onOpen={(row) => void open(row)} />
            <Banner today={t} />
            {t.nextLesson ? (
              firstDay ? <FirstDay lesson={t.nextLesson} /> : <NextLesson lesson={t.nextLesson} />
            ) : null}
            {!t.nextLesson && t.degraded.has('course_state') ? (
              <Section title="Bài tiếp theo trong lộ trình"><BlockError title="Bài tiếp theo" /></Section>
            ) : null}
            {!t.nextLesson && !firstDay && t.completedCourse ? <CompletedCourse course={t.completedCourse} /> : null}
            <Assigned today={t} opening={opening} onOpen={(row) => void open(row)} />
            <EmptyDay today={t} />
            <NewResults today={t} watch={watch} onSeen={markSeen} />
            <RepeatError today={t} />
            <Resume today={t} />
            <Credits today={t} />
          </>
        ) : (
          <>
            <Returning today={t} opening={opening} onOpen={(row) => void open(row)} />
            <Banner today={t} />
            {/* Work a teacher gave this learner personally belongs to no class, so it
                shows here too. A failed class read falls back to an empty class on the
                server, so the state can read no_course for a class learner: the block's
                own warning shows first, never a bare "no course" (FR-026). */}
            <Assigned today={t} opening={opening} onOpen={(row) => void open(row)} />
            <NewResults today={t} watch={watch} onSeen={markSeen} />
            {t.state === 'order_pending' ? <OrderPending today={t} /> : <NoCourse today={t} />}
          </>
        )}
      </>
    );
  }

  return (
    <div className={`av2-root av2-body ${av2FontClass} ${styles.page}`}>
      <LearnerFrame>
        <div className={styles.main} aria-busy={!owned && phase.kind !== 'error' ? true : undefined}>
          <BlockRetry key={accountId} read={retryBlocks}>{body}</BlockRetry>
        </div>
      </LearnerFrame>
    </div>
  );
}

export default TodayV2;
