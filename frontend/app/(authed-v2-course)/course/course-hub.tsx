'use client';

// Lộ trình `/course` (LEARNERCORE-0063 amendment 1, FR-030…FR-037), sheet
// thiet-ke/LoTrinh.dc.html. One read of `GET /api/student/course`, then the
// lessons of the selected course from COURSELESSON-0064. Writes nothing; every
// link goes through `liveHref`, so a target that is not live yet is not a link.
//
// Data is owned by the account that loaded it (same rule as Today, HOLD
// 10:28Z on #2543): a load is aborted by the next load, an account change or
// unmount, and a stale answer is never drawn.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { BlockError, BlockRetry } from '@/components/learner/block-retry';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { getBrowserJson } from '@/lib/browser-api';
import { COURSE_ACCESS_ACTIONS } from '@/lib/course-access-labels.mjs';
import { stageHeading } from '@/lib/course-label.mjs';
import { COURSE_RENEW_COPY, courseRenewAction } from '@/lib/online-skill-course.mjs';
import { courseEnrollHref, coursesHref } from '@/lib/public-commerce.mjs';
import { replaceAcrossTrees } from '@/lib/tree-replace';
import {
  assignedCardLabel,
  classMeta,
  isFutureOnlineRow,
  lessonsFailure,
  mergeCourse,
  normalizeCourse,
  normalizeLessons,
  onlineMeta,
  onlineNextTermLine,
  selectedCourse,
  COURSES_TAB_HREF,
  shouldRedirectToAssigned,
  type CourseHub as Course,
  type CourseLessons,
  LESSONS_HASH,
} from '@/lib/course-hub-model.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './course-hub.module.css';

/** FR-030: "Bài được giao" is /course/assigned once Đợt 8 runs, /my-class before. */
export const ASSIGNED_HREF = liveHref({ href: '/course/assigned', today: '/my-class' }) ?? '/my-class';
const CLASS_HREF = liveHref({ href: '/course/class', today: null });
const ACTIVATE_HREF = liveHref({ href: '/activate', today: null });
const ACCOUNT_HREF = liveHref({ href: '/account', today: null });
const LIBRARY_HREF = liveHref({ href: '/library', today: null });
const HELP_HREF = liveHref({ href: '/help', today: null });
const GRAMMAR_HREF = liveHref({ href: '/grammar', today: null });
const VOCABULARY_HREF = liveHref({ href: '/vocabulary', today: null });
const MY_VOCABULARY_HREF = liveHref({ href: '/vocabulary/hub', today: null });
const PRACTICE_HREF = liveHref({ href: '/practice', today: '/speaking' });
const PROGRESS_HREF = liveHref({ href: '/progress', today: null });

const RESOURCE_SHORTCUTS: ReadonlyArray<{ id: string; title: string; href: string; lead: string }> = [
  GRAMMAR_HREF
    ? { id: 'grammar', title: 'Grammar Wiki', href: GRAMMAR_HREF, lead: 'Tra cứu ngữ pháp và lỗi hay gặp theo từng chủ điểm.' }
    : null,
  VOCABULARY_HREF
    ? { id: 'vocabulary', title: 'Từ vựng', href: VOCABULARY_HREF, lead: 'Tra cứu từ vựng IELTS theo chủ đề và ví dụ mẫu.' }
    : null,
  MY_VOCABULARY_HREF
    ? { id: 'my-vocabulary', title: 'Từ vựng của bạn', href: MY_VOCABULARY_HREF, lead: 'Ôn từ đã lưu và luyện từ theo chủ đề.' }
    : null,
  PRACTICE_HREF
    ? { id: 'practice', title: 'Luyện tập', href: PRACTICE_HREF, lead: 'Luyện 4 kỹ năng Speaking, Writing, Listening, Reading.' }
    : null,
  PROGRESS_HREF
    ? { id: 'progress', title: 'Tiến độ', href: PROGRESS_HREF, lead: 'Theo dõi điểm số, bài đã làm và phần cần cải thiện.' }
    : null,
].filter((item): item is { id: string; title: string; href: string; lead: string } => item !== null);

const ONLINE_NOTE = 'AI chấm và trả nhận xét ngay';
const CLASS_NOTE = 'Speaking: AI chấm và trả ngay. Writing: AI chấm, giáo viên duyệt rồi mới trả';

type Phase =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; course: Course; owner: string };

type LessonsPhase =
  | { kind: 'idle' }
  | { kind: 'loading'; code: string }
  | { kind: 'ready'; code: string; lessons: CourseLessons }
  | { kind: 'soon'; code: string }
  | { kind: 'expired'; code: string }
  | { kind: 'error'; code: string };

function courseHref(code: string): string {
  return `/course?course=${encodeURIComponent(code)}`;
}

/** Focus the lesson block's title; scroll only when the lessons under it are out of sight. */
function showLessons(title: HTMLElement) {
  title.focus({ preventScroll: true });
  const { top } = title.getBoundingClientRect();
  const underBar = top < (parseFloat(getComputedStyle(title).scrollMarginTop) || 0);
  if (underBar || top > window.innerHeight / 2) title.scrollIntoView?.({ block: 'start', behavior: 'instant' });
}

function Group({ title, note, collapsed, onToggle, children }: {
  title: string; note: string; collapsed: boolean | null; onToggle: () => void; children: React.ReactNode;
}) {
  // collapsed === null: the group is always open (the learner has this kind).
  const bodyId = `group-${title.replace(/\s+/g, '-')}`;
  return (
    <section className={styles.group} aria-label={title}>
      {collapsed === null ? (
        <h2 className={styles.groupTitle}>{title}</h2>
      ) : (
        <h2 className={styles.groupTitle}>
          <button type="button" className={styles.toggle} aria-expanded={!collapsed}
            aria-controls={bodyId} onClick={onToggle}>
            {title}
          </button>
        </h2>
      )}
      {collapsed ? null : <div id={bodyId} className={styles.groupBody}>{children}</div>}
      <p className={styles.note}>{note}</p>
    </section>
  );
}

function OnlineGroup({ course, current, collapsed, onToggle, onSelect }: {
  course: Course; current: string | null; collapsed: boolean | null;
  onToggle: () => void; onSelect: (code: string) => void;
}) {
  const catalogHref = coursesHref();
  const catalog = catalogHref ? liveHref({ href: catalogHref, today: null }) : null;
  let body: React.ReactNode;
  if (course.degraded.has('online')) {
    body = <BlockError title="Khoá online của bạn" />;
  } else if (!course.online.length) {
    body = (
      <div className={styles.emptyCard}>
        <p className={styles.emptyTitle}>Bạn chưa đăng ký khoá online nào</p>
        <p className={styles.empty}>
          {ACTIVATE_HREF
            ? 'Sáu khoá kỹ năng: Grammar, Listening, Reading, Writing, Speaking, Vocabulary Skills + Ideas. Nếu đã có mã, nhập mã để mở khoá.'
            : 'Sáu khoá kỹ năng: Grammar, Listening, Reading, Writing, Speaking, Vocabulary Skills + Ideas. Bạn có thể đọc tài liệu miễn phí ở Thư viện hoặc xem gói học trong Tài khoản.'}
        </p>
        <div className={styles.actions}>
          {ACTIVATE_HREF ? <Button href={ACTIVATE_HREF} variant="primary">Nhập mã kích hoạt</Button> : null}
          {LIBRARY_HREF ? <Button href={LIBRARY_HREF} variant={ACTIVATE_HREF ? 'secondary' : 'primary'}>Đọc thư viện miễn phí</Button> : null}
          {catalog ? <Button href={catalog} variant="secondary">Xem các khoá</Button> : null}
          {ACCOUNT_HREF ? <Button href={ACCOUNT_HREF} variant="secondary">Khoá học và lượt AI</Button> : null}
        </div>
      </div>
    );
  } else {
    body = (
      <ul className={styles.list}>
        {course.online.map((row) => {
          const isFuture = isFutureOnlineRow(row);
          const nextTerm = onlineNextTermLine(row);
          const renew = isFuture ? null : courseRenewAction(row, (href) => liveHref({ href, today: null }), () => {
            if (!catalog) return null;
            const enrollTarget = row.slug ? courseEnrollHref(row.slug) : null;
            return (enrollTarget ? liveHref({ href: enrollTarget, today: null }) : null) ?? catalog;
          });
          // COURSE-RENEW-PENDING-ORDER-1: an open order is said first, active
          // or expired; a renew button only for an expired course without one.
          let note: string | null = null;
          if (row.renewOrderCode && !isFuture) note = COURSE_RENEW_COPY.orderNote;
          else if (row.expired) note = row.canRenew ? 'Đăng ký lại để học tiếp từ bài đang dở.' : COURSE_RENEW_COPY.closedNote;
          return (
          <li key={row.code} className={styles.row} aria-current={!isFuture && row.code === current ? 'true' : undefined}>
            <div className={styles.rowText}>
              <span className={styles.itemTitle}>{row.title}</span>
              <span className={styles.meta}>{onlineMeta(row)}</span>
              {nextTerm ? <span className={styles.meta}>{nextTerm}</span> : null}
              {note ? <span className={styles.meta}>{note}</span> : null}
              {!row.renewOrderCode && row.expired && !row.canRenew && HELP_HREF ? (
                <a className={styles.meta} href={HELP_HREF}>Trợ giúp</a>
              ) : null}
            </div>
            {renew?.kind === 'order' ? (
              <Button href={renew.href} variant="secondary">{COURSE_RENEW_COPY.orderAction}</Button>
            ) : null}
            {renew?.kind === 'renew' && row.expired ? (
              <Button href={renew.href} variant="secondary">
                {COURSE_ACCESS_ACTIONS.renew}
              </Button>
            ) : null}
            {!row.expired && !isFuture && (row.code === current ? (
              <span className={styles.meta}>Đang xem</span>
            ) : (
              <Button variant="secondary" aria-label={`Xem bài học: ${row.title}`}
                onClick={() => onSelect(row.code)}>Xem bài học</Button>
            ))}
          </li>
          );
        })}
      </ul>
    );
  }
  const others = course.degraded.has('other_products') ? null : course.others
    .map((item) => {
      const target = coursesHref(item.slug);
      return { ...item, href: target ? liveHref({ href: target, today: null }) : null };
    })
    .filter((item) => item.href);
  return (
    <Group title="Khoá online của bạn" note={ONLINE_NOTE} collapsed={collapsed} onToggle={onToggle}>
      {body}
      {others && others.length ? (
        <div className={styles.others}>
          <h3 className={styles.subTitle}>Khoá online khác</h3>
          <ul className={styles.list}>
            {others.map((item) => (
              <li key={item.slug} className={styles.row}>
                <span className={styles.itemTitle}>{item.title}</span>
                <Button href={item.href as string} variant="secondary">Xem khoá</Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Group>
  );
}

function ClassGroup({ course, current, collapsed, onToggle, onSelect }: {
  course: Course; current: string | null; collapsed: boolean | null;
  onToggle: () => void; onSelect: (code: string) => void;
}) {
  // Granted courses come with the learner's own grants (the `online` part), not
  // with the class: they are listed, or said to have failed, in every branch.
  const failed = course.degraded.has('online');
  const granted = failed ? (
    <p className={styles.empty}>Chưa tải được danh sách khoá.</p>
  ) : course.granted.length ? (
    <ul className={styles.list}>
      {course.granted.map((row) => (
        <li key={row.code} className={styles.row} aria-current={row.code === current ? 'true' : undefined}>
          <span className={styles.itemTitle}>{row.title}</span>
          {row.code === current ? <span className={styles.meta}>Đang xem</span> : (
            <Button variant="secondary" aria-label={`Xem bài học: ${row.title}`}
              onClick={() => onSelect(row.code)}>Xem bài học</Button>
          )}
        </li>
      ))}
    </ul>
  ) : null;
  let body: React.ReactNode;
  if (course.degraded.has('class')) {
    body = <><BlockError title="Khoá của lớp" />{granted}</>;
  } else if (!course.klass && granted) {
    body = (
      <>
        <p className={styles.empty}>
          {failed ? 'Bạn chưa vào lớp nào.' : 'Bạn chưa vào lớp nào. Đây là các khoá bạn được cấp quyền học.'}
        </p>
        {granted}
      </>
    );
  } else if (!course.klass) {
    const classActions = ACTIVATE_HREF
      ? [{ href: ACTIVATE_HREF, label: 'Nhập mã kích hoạt' }]
      : [
          ACCOUNT_HREF ? { href: ACCOUNT_HREF, label: 'Khoá học và lượt AI' } : null,
          LIBRARY_HREF ? { href: LIBRARY_HREF, label: 'Đọc thư viện miễn phí' } : null,
          HELP_HREF ? { href: HELP_HREF, label: 'Xem trợ giúp' } : null,
        ].filter((item): item is { href: string; label: string } => item !== null);
    body = (
      <>
        <p className={styles.empty}>
          {ACTIVATE_HREF
            ? 'Bạn chưa vào lớp nào. Học viên lớp offline nhập mã giáo viên hoặc admin cấp để vào khoá của lớp.'
            : 'Bạn chưa vào lớp nào. Khi giáo viên hoặc quản trị viên thêm tài khoản của bạn vào lớp, khoá học của lớp sẽ hiện tại đây. Trong lúc chờ, bạn có thể kiểm tra tài khoản, đọc thư viện miễn phí hoặc xem trợ giúp.'}
        </p>
        {classActions.length ? (
          <div className={styles.actions}>
            {classActions.map((action) => (
              <Button key={action.href} href={action.href} variant="secondary">
                {action.label}
              </Button>
            ))}
          </div>
        ) : null}
      </>
    );
  } else {
    const meta = classMeta(course.klass);
    body = (
      <>
        {meta ? <p className={styles.itemTitle}>{meta}</p> : null}
        {granted ?? (
          <p className={styles.empty}>
            Lớp của bạn chưa có khoá nào để xem ở đây. Bài giáo viên giao nằm ở thẻ Bài được giao.
          </p>
        )}
      </>
    );
  }
  return (
    <Group title="Khoá của lớp" note={CLASS_NOTE} collapsed={collapsed} onToggle={onToggle}>{body}</Group>
  );
}

function Lessons({ phase, title, titleRef, onRetry }: {
  phase: LessonsPhase; title: string | null; titleRef: React.Ref<HTMLHeadingElement>; onRetry: () => void;
}) {
  if (phase.kind === 'idle') return null;
  let body: React.ReactNode;
  if (phase.kind === 'loading') {
    body = <PageState kind="loading" title="Đang tải bài học" />;
  } else if (phase.kind === 'soon') {
    body = <p className={styles.empty}>Bài học của khoá sẽ mở dần.</p>;
  } else if (phase.kind === 'expired') {
    body = <p className={styles.empty}>Khoá đã hết hạn.</p>;
  } else if (phase.kind === 'error') {
    body = (
      <Notice kind="error" title="Chưa tải được bài học" live="status"
        action={<Button variant="secondary" onClick={onRetry}>Thử lại</Button>} />
    );
  } else if (phase.lessons.comingSoon) {
    body = <p className={styles.empty}>Bài học của khoá sẽ mở dần.</p>;
  } else {
    body = (
      <>
        {phase.lessons.stages.map((stage, index) => (
          <div key={stage.no ?? index} className={styles.stage}>
            <h3 className={styles.subTitle}>
              {stageHeading(stage.no, stage.title) || 'Bài học'}
            </h3>
            <ul className={styles.list}>
              {stage.lessons.map((lesson) => {
                const href = liveHref({
                  href: `/course/learn/${encodeURIComponent(phase.code)}/${encodeURIComponent(lesson.code)}`,
                  today: null,
                });
                const label = [lesson.no ? `Bài ${lesson.no}` : null, lesson.title].filter(Boolean).join('. ');
                return (
                  <li key={lesson.code} className={styles.row}>
                    <div className={styles.rowText}>
                      {href ? <a className={styles.link} href={href}>{label}</a> : <span className={styles.itemTitle}>{label}</span>}
                      {lesson.gate ? <span className={styles.meta}>{lesson.gate}</span> : null}
                    </div>
                    <span className={styles.state}>{lesson.state}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
        <p className={styles.note}>Thứ tự và nhãn Tiếp theo chỉ là gợi ý; bài nào cũng mở được.</p>
      </>
    );
  }
  return (
    <section className={styles.lessons} aria-label="Bài học của khoá">
      <h2 ref={titleRef} tabIndex={-1} className={`${styles.groupTitle} ${styles.lessonsTitle}`}>
        {title ?? 'Bài học của khoá'}
      </h2>
      {body}
    </section>
  );
}

export function CourseHubPage({ accountId }: { accountId: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const requested = params?.get('course') ?? null;
  const requestedProduct = params?.get('product') ?? null;
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [lessons, setLessons] = useState<LessonsPhase>({ kind: 'idle' });
  const [openOnline, setOpenOnline] = useState(false);
  const [openClass, setOpenClass] = useState(false);
  // Read when an answer arrives, never a dependency of `load`: picking another
  // course on the page must not load the page again.
  const requestedRef = useRef(requested);
  requestedRef.current = requested;
  const viewRef = useRef<string | null>(null);
  viewRef.current = params?.get('view') ?? null;
  const accountRef = useRef(accountId);
  accountRef.current = accountId;
  const loadRef = useRef<AbortController | null>(null);
  const lessonsRef = useRef<AbortController | null>(null);
  useEffect(() => () => { loadRef.current?.abort(); lessonsRef.current?.abort(); }, []);

  // What is on screen, for the merge below.
  const shownRef = useRef<Course | null>(null);

  // `quiet` ("Thử lại" in a failed block, item 696): the page stays as it is
  // until an answer comes, and stays when the read fails. Resolves to false
  // when this read never reached the screen.
  const load = useCallback(async (quiet = false): Promise<boolean> => {
    loadRef.current?.abort();
    const controller = new AbortController();
    loadRef.current = controller;
    const owner = accountId;
    const stale = () => controller.signal.aborted || accountRef.current !== owner;
    const fail = () => { if (!quiet) setPhase({ kind: 'error' }); return true; };
    if (!quiet) setPhase({ kind: 'loading' });
    const ok = await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (course)');
    if (stale()) return false;
    if (!ok) return fail();
    try {
      const raw: unknown = await withDeadline(getBrowserJson('/api/student/course', undefined, controller.signal));
      if (stale()) return false;
      const fresh = normalizeCourse(raw);
      if (!fresh) return fail();
      const course = quiet && shownRef.current ? mergeCourse(shownRef.current, fresh) : fresh;
      if (shouldRedirectToAssigned(course, requestedRef.current, viewRef.current)) {
        // FR-035: replace, before any group is drawn. `/course/assigned` is in the
        // legacy tree (v1), so this is a full document replacement (FR-015).
        replaceAcrossTrees(router, ASSIGNED_HREF);
        return false;
      }
      setPhase({ kind: 'ready', course, owner });
      return true;
    } catch {
      if (stale()) return false;
      return fail();
    }
  }, [accountId, router]);

  useEffect(() => { void load(); }, [load]);
  const retryBlocks = useCallback(() => load(true), [load]);

  const owned = phase.kind === 'ready' && phase.owner === accountId ? phase.course : null;
  shownRef.current = owned;
  const current = owned ? selectedCourse(owned, requested, requestedProduct) : null;

  const loadLessons = useCallback(async (code: string) => {
    lessonsRef.current?.abort();
    const controller = new AbortController();
    lessonsRef.current = controller;
    const owner = accountId;
    const stale = () => controller.signal.aborted || accountRef.current !== owner;
    setLessons({ kind: 'loading', code });
    try {
      // COURSELESSON-0064 owns this route; it enters the generated contract
      // when 0064 merges, so the call stays on the shared transport until then.
      const raw: unknown = await withDeadline(window.api.getWith<unknown>(
        `/api/course/${encodeURIComponent(code)}/lessons`, undefined, { signal: controller.signal }));
      if (stale()) return;
      const parsed = normalizeLessons(raw);
      setLessons(parsed ? { kind: 'ready', code, lessons: parsed } : { kind: 'error', code });
    } catch (caught) {
      if (stale()) return;
      setLessons({ kind: lessonsFailure(caught), code });
    }
  }, [accountId]);

  const selectedOnline = owned?.online.find((row) => row.code === current) ?? null;
  // An expired or not yet started online grant does not close a course that is also granted another way.
  const grantedAnotherWay = owned?.granted.some((row) => row.code === current) ?? false;
  const expiredSelected = (selectedOnline?.expired ?? false) && !grantedAnotherWay;
  const futureSelected = selectedOnline ? isFutureOnlineRow(selectedOnline) && !grantedAnotherWay : false;
  useEffect(() => {
    // A new selection drops any lessons request of the previous one, so a late
    // answer cannot overwrite the empty, expired, or unopened state (FR-037).
    lessonsRef.current?.abort();
    if (!current) { setLessons({ kind: 'idle' }); return; }
    // FR-037: the lesson list of an expired course is not shown.
    if (expiredSelected) { setLessons({ kind: 'expired', code: current }); return; }
    // A future-only term is not open yet; skip fetching lessons to avoid a 403 error state.
    if (futureSelected) { setLessons({ kind: 'idle' }); return; }
    void loadLessons(current);
  }, [current, expiredSelected, futureSelected, loadLessons]);

  const titleRef = useRef<HTMLHeadingElement | null>(null);
  // The course the learner just pressed. A course that changes for any other reason never takes focus.
  const pickedRef = useRef<string | null>(null);
  const select = useCallback((code: string) => {
    pickedRef.current = code;
    router.replace(courseHref(code), { scroll: false });
  }, [router]);
  useEffect(() => {
    if (!current || pickedRef.current !== current || !titleRef.current) return;
    pickedRef.current = null;
    showLessons(titleRef.current);
  }, [current]);

  // A link that ends in #bai-hoc asks for the lessons themselves, once: the hash is dropped so a reload stays put.
  const loaded = owned !== null;
  const lessonsSettled = !current || futureSelected || (lessons.kind !== 'idle' && lessons.kind !== 'loading' && lessons.code === current);
  useEffect(() => {
    if (!loaded || !lessonsSettled || window.location.hash !== LESSONS_HASH) return;
    // `null`, not history.state: with Next's own state its router ignores the change and later brings the hash back.
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    // An unknown course in the address shows another one: do not jump to lessons nobody asked for.
    if (current && current === requested && titleRef.current) showLessons(titleRef.current);
  }, [loaded, lessonsSettled, current, requested]);

  let body: React.ReactNode;
  if (phase.kind === 'error') {
    body = (
      <Notice kind="error" title="Chưa tải được Lộ trình" live="alert"
        action={<Button variant="secondary" onClick={() => void load()}>Thử lại</Button>} />
    );
  } else if (!owned) {
    body = <PageState kind="loading" title="Đang tải Lộ trình" />;
  } else {
    const hasOnline = owned.online.length > 0 || owned.degraded.has('online');
    // Granted courses (or a failed read of them) keep the class group open (D-681).
    const hasClass = owned.hasClass || owned.degraded.has('class')
      || owned.granted.length > 0 || owned.degraded.has('online');
    // FR-033: with only one kind, the other group folds to one line.
    const onlineCollapsed = !hasOnline && hasClass ? !openOnline : null;
    const classCollapsed = hasOnline && !hasClass ? !openClass : null;
    const title = owned.online.find((row) => row.code === current)?.title
      ?? owned.granted.find((row) => row.code === current)?.title ?? null;
    body = (
      <>
        <nav className={styles.cards} aria-label="Lộ trình">
          <a className={styles.card} href={COURSES_TAB_HREF} aria-current="page">Các khoá và bài học</a>
          <a className={styles.card} href={ASSIGNED_HREF}>
            {owned.degraded.has('assigned_open') ? 'Bài được giao' : assignedCardLabel(owned.assignedOpen)}
          </a>
          {owned.hasClass && CLASS_HREF ? <a className={styles.card} href={CLASS_HREF}>Buổi học và tài liệu lớp</a> : null}
        </nav>
        <div className={styles.columns}>
          <div className={styles.groups}>
            <OnlineGroup course={owned} current={current} collapsed={onlineCollapsed}
              onToggle={() => setOpenOnline((open) => !open)} onSelect={select} />
            <ClassGroup course={owned} current={current} collapsed={classCollapsed}
              onToggle={() => setOpenClass((open) => !open)} onSelect={select} />
          </div>
          <Lessons phase={lessons} title={title} titleRef={titleRef}
            onRetry={() => current && void loadLessons(current)} />
        </div>
        {RESOURCE_SHORTCUTS.length ? (
          <section className={styles.group} aria-label="Tài nguyên và luyện tập bổ trợ">
            <h2 className={styles.groupTitle}>Tài nguyên và luyện tập bổ trợ</h2>
            <p className={styles.note}>
              Mở nhanh tài liệu ngữ pháp, từ vựng, khu luyện tập và trang theo dõi điểm yếu cùng tiến độ học.
            </p>
            <ul className={styles.resourceGrid}>
              {RESOURCE_SHORTCUTS.map((item) => (
                <li key={item.id}>
                  <a className={styles.resourceCard} href={item.href}>
                    <span className={styles.resourceTitle}>{item.title}</span>
                    <span className={styles.meta}>{item.lead}</span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </>
    );
  }

  return (
    <div className={styles.main} aria-busy={!owned && phase.kind !== 'error' ? true : undefined}>
      <header className={styles.header}>
        <h1 className={styles.heading}>Lộ trình</h1>
        <p className={styles.lead}>
          {ACTIVATE_HREF
            ? 'Khoá online bạn đã đăng ký và khoá của lớp do giáo viên cấp mã, xếp thành hai nhóm. Bài giáo viên giao cho lớp nằm ở thẻ bên cạnh.'
            : 'Khoá online bạn đã đăng ký và khoá của lớp do giáo viên hoặc quản trị viên mở cho bạn, xếp thành hai nhóm. Bài giáo viên giao cho lớp nằm ở thẻ bên cạnh.'}
        </p>
      </header>
      <BlockRetry key={accountId} read={retryBlocks}>{body}</BlockRetry>
    </div>
  );
}
