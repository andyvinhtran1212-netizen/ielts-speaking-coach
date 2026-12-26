'use client';

// The lesson page (COURSELESSON-0064 FR-040…FR-046, sheet BaiGiang.dc.html): breadcrumb,
// "Trong bài này", video (YouTube, never auto-playing), the reading text and
// "Bài trước"/"Bài sau" as real links. The server decides access and whether the
// video plays; the page saves the position (every 15 s while playing, on pause and
// on leaving) and tells the server once that the lesson was drawn (`opened`).
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';

import { AccessDenied } from '@/components/ui/access-denied';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { isLiveRoute, liveHref } from '@/components/ui/shell/learner-sections';
import { VideoPlayer } from '@/components/ui/video-player';
import { fetchCourseTitle, fetchLesson, saveProgress } from '@/lib/course-learner-api';
import { LESSONS_HASH } from '@/lib/course-hub-model.mjs';
import { coursesHref } from '@/lib/public-commerce.mjs';
import {
  LESSON_TAB_TITLE,
  lessonFailure,
  lessonHref,
  normalizeLesson,
  resumePoint,
  tableOfContents,
  type Lesson,
  type LessonFailure,
} from '@/lib/course-learner-model.mjs';
import { renderLessonBody } from '@/lib/lesson-body';

import styles from './lesson-page.module.css';
import { MarkDone } from './mark-done';
import { useMarkDone } from './use-mark-done';

type Phase =
  | { kind: 'loading' }
  | { kind: 'ready'; lesson: Lesson }
  | { kind: 'failed'; failure: LessonFailure };

type OutlineLesson = { id: string; code: string; done: boolean; lessonNo: number | null };
const TESTS_HREF = liveHref({ href: '/tests', today: null });
const COURSE_HREF = liveHref({ href: '/course', today: null });

function parseOutlinePayload(raw: unknown): { title: string | null; lessons: OutlineLesson[] } {
  const data = raw as {
    course?: { title?: unknown };
    stages?: Array<{ lessons?: Array<{ lesson_id?: unknown; lesson_code?: unknown; lesson_no?: unknown; state?: unknown }> }>;
  } | null;
  const title = typeof data?.course?.title === 'string' && data.course.title ? data.course.title : null;
  const stages = Array.isArray(data?.stages) ? data.stages : [];
  const lessons = stages.flatMap((stage) => (
    Array.isArray(stage?.lessons)
      ? stage.lessons
        .filter((item) => typeof item?.lesson_code === 'string' && item.lesson_code)
        .map((item) => ({
          id: typeof item.lesson_id === 'string' ? item.lesson_id : '',
          code: String(item.lesson_code),
          done: item.state === 'done',
          lessonNo: typeof item.lesson_no === 'number' && Number.isFinite(item.lesson_no) ? item.lesson_no : null,
        }))
      : []
  ));
  return { title, lessons };
}

export default function LessonPage({ accountId, courseCode, lessonCode }: {
  /** Who this page was opened for; its progress is never written with another account's session. */
  accountId: string;
  courseCode: string;
  lessonCode: string;
}) {
  // Run by the transport on the owner of the token it is about to send, which another tab may have
  // changed before this page hears of it. The write fails, is kept, and goes out if this account is back.
  const assertSessionOwner = useCallback((owner: string | null) => {
    if (owner !== accountId) throw new Error('the session is not of the learner this lesson was opened for');
  }, [accountId]);
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [courseTitle, setCourseTitle] = useState<string | null>(null);
  const [outlineLessons, setOutlineLessons] = useState<OutlineLesson[] | null>(null);
  const [done, setDone] = useState(false);
  const doneRef = useRef(false);
  doneRef.current = done;
  const outlineSeqRef = useRef(0);
  const outlineAbortRef = useRef<AbortController | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [sessionOpen, setSessionOpen] = useState(false);
  // A save the server refuses for good (access expired, lesson gone): retrying cannot succeed, so say so.
  const [saveRefused, setSaveRefused] = useState<{ kind: 'expired' | 'required' | 'missing'; canRenew: boolean } | null>(null);
  const refusedRef = useRef(false);
  const [html, setHtml] = useState('');
  const [attempt, setAttempt] = useState(0);

  const loadOutline = useCallback((signal?: AbortSignal) => {
    const seq = ++outlineSeqRef.current;
    outlineAbortRef.current?.abort();
    const localController = signal ? null : new AbortController();
    outlineAbortRef.current = localController;
    const activeSignal = signal ?? localController!.signal;
    setOutlineLessons(null);
    return fetchCourseTitle(courseCode, activeSignal)
      .then((raw) => {
        if (activeSignal.aborted || seq !== outlineSeqRef.current) return;
        const parsed = parseOutlinePayload(raw);
        if (parsed.title) setCourseTitle(parsed.title);
        setOutlineLessons(parsed.lessons);
      })
      .catch(() => {
        if (!activeSignal.aborted && seq === outlineSeqRef.current) setOutlineLessons(null);
      });
  }, [courseCode]);

  useEffect(() => {
    const controller = new AbortController();
    setPhase({ kind: 'loading' });
    (async () => {
      try {
        const lesson = normalizeLesson(await fetchLesson(courseCode, lessonCode, controller.signal));
        if (controller.signal.aborted) return;
        if (!lesson) { setPhase({ kind: 'failed', failure: { kind: 'error', canRenew: false } }); return; }
        doneRef.current = lesson.completed;
        setDone(lesson.completed);
        setPhase({ kind: 'ready', lesson });
      } catch (caught) {
        if (controller.signal.aborted) return;
        setPhase({ kind: 'failed', failure: lessonFailure(caught) });
      }
    })();
    // The course name and outline are secondary: their failure never fails the lesson.
    void loadOutline(controller.signal);
    return () => {
      controller.abort();
      outlineAbortRef.current?.abort();
    };
  }, [courseCode, lessonCode, attempt, loadOutline]);

  const lesson = phase.kind === 'ready' ? phase.lesson : null;
  const lessonTitle = lesson?.title;
  useEffect(() => {
    if (!lessonTitle) return undefined;
    document.title = `${lessonTitle} — Aver Learning`;
    const mine = document.title; // as the browser stores it (spaces collapsed)
    return () => {
      // Leaving this lesson: the next one may be refused, so its tab must not keep this name.
      // A page that has already set its own title keeps it.
      if (document.title === mine) document.title = LESSON_TAB_TITLE;
    };
  }, [lessonTitle]);
  useEffect(() => { setHtml(lesson ? renderLessonBody(lesson.body) : ''); }, [lesson]);
  const toc = useMemo(() => (lesson ? tableOfContents(lesson.body) : []), [lesson]);
  const courseProgress = useMemo(() => {
    if (!lesson || lesson.next || !done || !outlineLessons || outlineLessons.length === 0) return null;
    let finalItem = outlineLessons[outlineLessons.length - 1];
    let maxLessonNo = Number.NEGATIVE_INFINITY;
    for (const item of outlineLessons) {
      if (item.lessonNo !== null && item.lessonNo >= maxLessonNo) {
        maxLessonNo = item.lessonNo;
        finalItem = item;
      }
    }
    const isFinalLesson = finalItem.code === lesson.code || (Boolean(finalItem.id) && finalItem.id === lesson.id);
    if (!isFinalLesson) return null;
    const allDone = outlineLessons.every((item) => item.done);
    return allDone ? { total: outlineLessons.length } : null;
  }, [lesson, done, outlineLessons]);

  // FR-045: "opened" is sent once the lesson page has drawn, never by a GET. The server answers
  // with this page session's epoch; every position save carries it, so the server can order
  // saves without a device clock. A failed write is retried with a growing pause and shown;
  // position saves wait for the epoch (the reporter keeps the position and sends it later).
  const epochRef = useRef<number | null>(null);
  const seqRef = useRef(0);
  useEffect(() => {
    if (!lesson) return undefined;
    let cancelled = false;
    epochRef.current = null;
    seqRef.current = 0;
    refusedRef.current = false;
    setSaveRefused(null);
    setSessionOpen(false);
    (async () => {
      let pause = 2000;
      while (!cancelled) {
        try {
          const saved = await saveProgress(lesson.id, { opened: true }, { assertSessionOwner });
          if (cancelled) return;
          if (!Number.isInteger(saved?.epoch)) throw new Error('no epoch');
          epochRef.current = saved.epoch;
          setSaveFailed(false);
          setSessionOpen(true); // the player sends any position that was waiting for the session
          return;
        } catch (caught) {
          if (cancelled) return;
          const failure = lessonFailure(caught);
          if (failure.kind === 'expired' || failure.kind === 'required' || failure.kind === 'missing') {
            // Retrying cannot succeed: say so (with the way on) and stop; the video keeps playing.
            refusedRef.current = true;
            setSaveRefused({ kind: failure.kind, canRenew: failure.canRenew });
            return;
          }
          setSaveFailed(true);
          await new Promise((resolve) => setTimeout(resolve, pause));
          pause = Math.min(pause * 2, 30000);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [lesson, assertSessionOwner]);

  const onSave = useCallback(async (position: number, options: { keepalive: boolean }) => {
    if (!lesson) return undefined;
    const epoch = epochRef.current;
    if (refusedRef.current) throw new Error('progress is refused for good');
    if (epoch === null) throw new Error('page session not opened yet');
    seqRef.current += 1;
    try {
      const saved = await saveProgress(
        lesson.id,
        { video_position_seconds: position, position_epoch: epoch, position_seq: seqRef.current },
        { keepalive: options.keepalive, assertSessionOwner },
      );
      setSaveFailed(false);
      if (saved.completed && !doneRef.current) {
        doneRef.current = true;
        setDone(true);
        void loadOutline();
      }
      return saved;
    } catch (caught) {
      const failure = lessonFailure(caught);
      if (failure.kind === 'expired' || failure.kind === 'required' || failure.kind === 'missing') {
        refusedRef.current = true;                 // playback goes on; saving stops until the page is reloaded
        setSaveRefused({ kind: failure.kind, canRenew: failure.canRenew });
      } else {
        setSaveFailed(true);
      }
      throw caught;
    }
  }, [lesson, loadOutline, assertSessionOwner]);

  // The "Đánh dấu…" buttons: their own state, so a position save of the video never speaks for them.
  const mark = useMarkDone({
    accountId,
    done,
    refused: saveRefused !== null,
    onSaved: () => {
      if (doneRef.current) return;
      doneRef.current = true;
      setDone(true);
      void loadOutline();
    },
    onRefused: (failure) => {
      if (failure.kind !== 'expired' && failure.kind !== 'required' && failure.kind !== 'missing') return;
      refusedRef.current = true;
      setSaveRefused({ kind: failure.kind, canRenew: failure.canRenew });
    },
  });

  if (phase.kind === 'loading') return <PageState kind="loading" title="Đang tải bài giảng" />;
  if (phase.kind === 'failed') {
    const { kind, canRenew } = phase.failure;
    if (kind === 'required') return <AccessDenied reason="no_entitlement" courseKind="online" activationHref={isLiveRoute('/activate') ? '/activate' : null} />;
    // Renewal is offered only when the server's verdict says it is possible (not for class access).
    if (kind === 'expired') return <AccessDenied reason="expired" courseKind={canRenew ? 'online' : 'class'} courseTitle={courseTitle} />;
    if (kind === 'missing') {
      return (
        <PageState
          kind="empty"
          title="Không tìm thấy bài học này"
          body="Bài học có thể chưa được mở hoặc đường dẫn không đúng."
          action={<Button href="/course" variant="primary">Về Lộ trình</Button>}
        />
      );
    }
    void canRenew;
    return (
      <PageState
        kind="error"
        title="Chưa mở được bài, thử lại"
        body="Hệ thống chưa tải được bài học này. Bạn thử lại sau ít phút nhé."
        action={<Button variant="primary" onClick={() => setAttempt((n) => n + 1)}>Thử lại</Button>}
      />
    );
  }

  const l = phase.lesson;
  const video = l.video;
  // Pressed on this visit: "Đã hoàn thành" stands where the button was, not at the top as well.
  const markedHere = done && mark.state === 'saved';
  const markDone = (props: Pick<ComponentProps<typeof MarkDone>, 'label' | 'variant' | 'size' | 'centered'>) => (
    saveRefused || (done && !markedHere)
      ? null
      : <MarkDone {...props} done={done} state={mark.state} onPress={() => mark.press(l.id)} />
  );
  const crumbs = [
    { label: 'Lộ trình', href: '/course' },
    { label: courseTitle ?? courseCode, href: `/course?course=${encodeURIComponent(courseCode)}${LESSONS_HASH}` },
    { label: l.stage.no ? `Chặng ${l.stage.no}` : 'Chặng' },
  ];
  const saveRefusedCoursesHref = saveRefused ? coursesHref() : null;
  const saveRefusedFallbackHref = saveRefused && !saveRefusedCoursesHref
    ? liveHref({ href: '/courses', today: '/account' })
    : null;
  return (
    <div className={styles.main}>
      <Breadcrumb items={crumbs} />
      <header className={styles.header}>
        <p className={styles.kicker}>{l.stage.title}</p>
        <h1 className={styles.heading}>{l.title}</h1>
        {done && !markedHere ? <p className={styles.done} role="status">Đã hoàn thành</p> : null}
      </header>

      {saveRefused ? (
        <Notice kind="warning" title={saveRefused.kind === 'missing' ? 'Bài học này không còn nữa.' : 'Tiến độ không được lưu nữa.'}>
          {saveRefused.kind === 'missing'
            ? 'Bài đã được gỡ nên tiến độ mới không được lưu. '
            : 'Quyền học của bạn đã hết hạn hoặc bị thu hồi nên tiến độ mới không được lưu. '}
          {saveRefusedCoursesHref
            ? <a href={saveRefusedCoursesHref}>{saveRefused.canRenew ? 'Gia hạn khoá học' : 'Xem các khoá học'}</a>
            : saveRefusedFallbackHref
              ? <a href={saveRefusedFallbackHref}>Khoá học và lượt AI</a>
              : null}
        </Notice>
      ) : null}

      {saveFailed && !saveRefused ? (
        <Notice kind="warning" title="Chưa lưu được tiến độ.">Bạn cứ học tiếp, hệ thống sẽ thử lưu lại.</Notice>
      ) : null}

      {video ? (
        <VideoPlayer
          title={l.title}
          source={video.source}
          videoRef={video.ref}
          available={video.available}
          seconds={video.seconds}
          startAt={resumePoint(l.position, video.seconds)}
          onSave={onSave}
          saveReady={sessionOpen}
          unavailableAction={markDone({ label: 'Đánh dấu đã đọc', variant: 'secondary', size: 'sm', centered: true })}
        />
      ) : null}

      <div className={`${styles.layout} ${toc.length > 0 ? styles.withToc : styles.withoutToc}`}>
        {toc.length > 0 ? (
          <nav className={styles.toc} aria-label="Trong bài này">
            <p className={styles.tocTitle}>Trong bài này</p>
            <ol className={styles.tocList}>
              {toc.map((h) => (
                <li key={h.id} className={h.level === 3 ? styles.tocSub : undefined}>
                  <a href={`#${h.id}`}>{h.text}</a>
                </li>
              ))}
            </ol>
          </nav>
        ) : null}
        <article className={styles.body} dangerouslySetInnerHTML={{ __html: html }} />
      </div>

      {video?.available && !video.seconds ? markDone({ label: 'Đánh dấu đã học xong', variant: 'primary' }) : null}
      {!video ? markDone({ label: 'Đánh dấu đã đọc', variant: 'primary' }) : null}

      {l.practice ? (
        <section className={styles.practice} aria-labelledby="lesson-practice-title">
          <h2 id="lesson-practice-title" className={styles.practiceTitle}>
            {`Luyện tập · ${l.practice.questionCount} câu`}
          </h2>
          <p className={styles.practiceMeta}>
            {l.practice.lastScore
              ? `Lần gần nhất: ${l.practice.lastScore.score}/${l.practice.lastScore.total}`
              : 'Làm một lượt luyện nhanh để củng cố kiến thức của bài này.'}
          </p>
          <div className={styles.practiceActions}>
            <Button
              href={`/quiz?bank=${encodeURIComponent(l.practice.bankId)}&course_lesson_id=${encodeURIComponent(l.id)}&return_to=${encodeURIComponent(lessonHref(courseCode, l.code))}`}
              variant="primary"
            >
              {l.practice.lastScore ? 'Luyện lại' : 'Bắt đầu luyện'}
            </Button>
          </div>
        </section>
      ) : null}

      {courseProgress ? (
        <section className={styles.completed} aria-labelledby="course-completed-title">
          <h2 id="course-completed-title" className={styles.completedTitle}>Bạn đã học xong khoá</h2>
          <p className={styles.completedSummary}>
            {`Đã học ${courseProgress.total} trên ${courseProgress.total} bài của ${courseTitle ?? courseCode}.`}
          </p>
          {(TESTS_HREF || COURSE_HREF) ? (
            <div className={styles.completedActions}>
              {TESTS_HREF ? <Button href={TESTS_HREF} variant="primary">Thi thử</Button> : null}
              {COURSE_HREF ? <Button href={COURSE_HREF} variant="secondary">Về Lộ trình</Button> : null}
            </div>
          ) : null}
        </section>
      ) : null}

      <nav className={styles.pager} aria-label="Bài trước và bài sau">
        {l.prev ? (
          <a className={styles.pagerLink} href={lessonHref(courseCode, l.prev.code)} rel="prev">
            <span className={styles.pagerLabel}>Bài trước</span>{l.prev.title}
          </a>
        ) : <span />}
        {l.next ? (
          <a className={`${styles.pagerLink} ${styles.pagerNext}`} href={lessonHref(courseCode, l.next.code)} rel="next">
            <span className={styles.pagerLabel}>Bài sau</span>{l.next.title}
          </a>
        ) : null}
      </nav>
    </div>
  );
}
