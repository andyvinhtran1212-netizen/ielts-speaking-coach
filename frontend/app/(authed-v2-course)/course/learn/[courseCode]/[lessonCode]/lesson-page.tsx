'use client';

// The lesson page (COURSELESSON-0064 FR-040…FR-046, sheet BaiGiang.dc.html): breadcrumb,
// "Trong bài này", video (YouTube, never auto-playing), the reading text and
// "Bài trước"/"Bài sau" as real links. The server decides access and whether the
// video plays; the page saves the position (every 15 s while playing, on pause and
// on leaving) and tells the server once that the lesson was drawn (`opened`).
import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { AccessDenied } from '@/components/ui/access-denied';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { VideoPlayer } from '@/components/ui/video-player';
import { fetchCourseTitle, fetchLesson, saveProgress } from '@/lib/course-learner-api';
import {
  headingIds,
  lessonFailure,
  lessonHref,
  normalizeLesson,
  tableOfContents,
  type Lesson,
  type LessonFailure,
} from '@/lib/course-learner-model.mjs';

import styles from './lesson-page.module.css';

type Phase =
  | { kind: 'loading' }
  | { kind: 'ready'; lesson: Lesson }
  | { kind: 'failed'; failure: LessonFailure };

/** Markdown → safe HTML. Raw HTML in the text is dropped; headings get the anchors of `tableOfContents`. */
export function renderLessonBody(markdown: string): string {
  const ids = headingIds(markdown);
  let next = 0;
  const marked = new Marked({ gfm: true, breaks: false });
  marked.use({
    renderer: {
      html: () => '',
      heading(text: string, level: number) {
        if (level === 2 || level === 3) {
          const id = ids[next++];
          return `<h${level}${id ? ` id="${id}"` : ''}>${text}</h${level}>\n`;
        }
        return `<h${level}>${text}</h${level}>\n`;
      },
    },
  });
  const html = marked.parse(markdown, { async: false }) as string;
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'form', 'input'] });
}

export default function LessonPage({ courseCode, lessonCode }: { courseCode: string; lessonCode: string }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [courseTitle, setCourseTitle] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [sessionOpen, setSessionOpen] = useState(false);
  // A save the server refuses for good (access expired, lesson gone): retrying cannot succeed, so say so.
  const [saveRefused, setSaveRefused] = useState<{ kind: 'expired' | 'required' | 'missing'; canRenew: boolean } | null>(null);
  const refusedRef = useRef(false);
  const [html, setHtml] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setPhase({ kind: 'loading' });
    (async () => {
      try {
        const lesson = normalizeLesson(await fetchLesson(courseCode, lessonCode, controller.signal));
        if (controller.signal.aborted) return;
        if (!lesson) { setPhase({ kind: 'failed', failure: { kind: 'error', canRenew: false } }); return; }
        setDone(lesson.completed);
        setPhase({ kind: 'ready', lesson });
      } catch (caught) {
        if (controller.signal.aborted) return;
        setPhase({ kind: 'failed', failure: lessonFailure(caught) });
      }
    })();
    // The course name is decoration: its failure never fails the lesson.
    fetchCourseTitle(courseCode, controller.signal)
      .then((raw) => {
        const title = (raw as { course?: { title?: unknown } } | null)?.course?.title;
        if (!controller.signal.aborted && typeof title === 'string' && title) setCourseTitle(title);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [courseCode, lessonCode, attempt]);

  const lesson = phase.kind === 'ready' ? phase.lesson : null;
  useEffect(() => { setHtml(lesson ? renderLessonBody(lesson.body) : ''); }, [lesson]);
  const toc = useMemo(() => (lesson ? tableOfContents(lesson.body) : []), [lesson]);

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
          const saved = await saveProgress(lesson.id, { opened: true });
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
  }, [lesson]);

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
        { keepalive: options.keepalive },
      );
      setSaveFailed(false);
      if (saved.completed) setDone(true);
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
  }, [lesson]);

  const markRead = useCallback(async () => {
    if (!lesson || refusedRef.current) return;
    try {
      const saved = await saveProgress(lesson.id, { completed: true });
      setSaveFailed(false);
      if (saved.completed) setDone(true);
    } catch (caught) {
      const failure = lessonFailure(caught);
      if (failure.kind === 'expired' || failure.kind === 'required' || failure.kind === 'missing') {
        refusedRef.current = true;
        setSaveRefused({ kind: failure.kind, canRenew: failure.canRenew });
      } else {
        setSaveFailed(true);
      }
    }
  }, [lesson]);

  if (phase.kind === 'loading') return <PageState kind="loading" title="Đang tải bài giảng" />;
  if (phase.kind === 'failed') {
    const { kind, canRenew } = phase.failure;
    if (kind === 'required') return <AccessDenied reason="no_entitlement" courseKind="online" />;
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
  const crumbs = [
    { label: 'Lộ trình', href: '/course' },
    { label: courseTitle ?? courseCode, href: `/course?course=${encodeURIComponent(courseCode)}` },
    { label: l.stage.no ? `Chặng ${l.stage.no}` : 'Chặng' },
  ];
  return (
    <main className={styles.main}>
      <Breadcrumb items={crumbs} />
      <header className={styles.header}>
        <p className={styles.kicker}>{l.stage.title}</p>
        <h1 className={styles.heading}>{l.title}</h1>
        {done ? <p className={styles.done} role="status">Đã hoàn thành</p> : null}
      </header>

      {saveRefused ? (
        <Notice kind="warning" title={saveRefused.kind === 'missing' ? 'Bài học này không còn nữa.' : 'Tiến độ không được lưu nữa.'}>
          {saveRefused.kind === 'missing'
            ? 'Bài đã được gỡ nên tiến độ mới không được lưu. '
            : 'Quyền học của bạn đã hết hạn hoặc bị thu hồi nên tiến độ mới không được lưu. '}
          <a href="/courses">{saveRefused.canRenew ? 'Gia hạn khoá học' : 'Xem các khoá học'}</a>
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
          startAt={l.position}
          onSave={onSave}
          saveReady={sessionOpen}
          unavailableAction={
            done || saveRefused ? null : <Button variant="secondary" size="sm" onClick={() => void markRead()}>Đánh dấu đã đọc</Button>
          }
        />
      ) : null}

      <div className={styles.layout}>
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

      {video?.available && !video.seconds && !done && !saveRefused ? (
        <div className={styles.markRead}>
          <Button variant="primary" onClick={() => void markRead()}>Đánh dấu đã học xong</Button>
        </div>
      ) : null}

      {!video && !done && !saveRefused ? (
        <div className={styles.markRead}>
          <Button variant="primary" onClick={() => void markRead()}>Đánh dấu đã đọc</Button>
        </div>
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
    </main>
  );
}
