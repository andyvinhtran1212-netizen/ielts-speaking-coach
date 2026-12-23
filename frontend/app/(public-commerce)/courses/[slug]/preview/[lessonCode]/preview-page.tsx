'use client';

// COURSELESSON-0064 FR-049 (sheet BaiHocThu): the preview lesson for a guest. Video (YouTube, never
// auto-playing, nothing is saved), the reading text and one way on: the course page. The text comes
// through the same Markdown → sanitised HTML step as the lesson page. A signed-in learner who
// already has the course is sent to the lesson page itself (one browser read with the session; a
// failed read just keeps the preview).
import { useEffect, useState } from 'react';

import { Breadcrumb } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { VideoPlayer } from '@/components/ui/video-player';
import { useAuth } from '@/lib/auth/auth-provider';
import { fetchPreviewLearnerHref } from '@/lib/commerce-client';
import { courseRowLabel, enrollHref, formatVnd } from '@/lib/commerce-model.mjs';
import type { CourseDetail, PreviewLesson } from '@/lib/commerce-types';
import { COURSE_ACCESS_ACTIONS, accessActionLabel } from '@/lib/course-access-labels.mjs';
import { stageHeading } from '@/lib/course-label.mjs';
import { renderLessonBody } from '@/lib/lesson-body';
import { coursesHref } from '@/lib/public-commerce.mjs';

import styles from './preview-page.module.css';

export function PreviewPage({
  slug,
  lessonCode,
  lesson,
  course = null,
  ordersOpen = null,
}: {
  slug: string;
  lessonCode: string;
  lesson: PreviewLesson;
  course?: CourseDetail | null;
  /** `orders_open` of site-info. Only `false` hides the enroll button; `null` (not known) keeps it. */
  ordersOpen?: boolean | null;
}) {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  const courseHref = coursesHref(slug, { fallback: '/courses' }) ?? '/courses';
  // DOMPurify needs a DOM, so the text is made safe after hydration (like the lesson page), never while the
  // server renders the page.
  const [html, setHtml] = useState('');
  useEffect(() => { setHtml(lesson.body_md ? renderLessonBody(lesson.body_md) : ''); }, [lesson.body_md]);

  useEffect(() => {
    if (!accountId) return undefined;
    let current = true;
    fetchPreviewLearnerHref(slug, lessonCode).then(
      (href) => { if (current && href) window.location.replace(href); },
      () => undefined,
    );
    return () => { current = false; };
  }, [accountId, slug, lessonCode]);

  const { video } = lesson;
  // A stage without a title shows no stage line (unchanged).
  const stage = lesson.stage.title?.trim() ? stageHeading(lesson.stage.stage_no, lesson.stage.title) : null;
  const courseCrumbLabel = course?.title?.trim() ? course.title.trim() : 'Khoá học này';
  const isGuest = status === 'signed-out';
  const courseOpen = course?.status === 'open';
  const ordersPaused = courseOpen && ordersOpen === false;
  const guestCanEnroll = isGuest && courseOpen && !ordersPaused;
  const baseEnrollLabel = accessActionLabel('can_enroll') ?? COURSE_ACCESS_ACTIONS.enroll;
  const feeText = courseOpen ? formatVnd(course?.tuition_vnd) : null;
  const enrollLabel = feeText ? `${baseEnrollLabel} · ${feeText}` : baseEnrollLabel;
  const statusLabel = course && (!courseOpen || ordersPaused)
    ? courseRowLabel({ status: course.status, viewer: null }, { ordersOpen })
    : null;

  return (
    <div className={styles.main}>
      <Breadcrumb items={[{ label: 'Khoá học', href: '/courses' }, { label: courseCrumbLabel, href: courseHref }, { label: 'Học thử' }]} />
      <header className={styles.header}>
        <p className={styles.kicker}>Bài học thử</p>
        {stage ? <p className={styles.stage}>{stage}</p> : null}
        <h1 className={styles.heading}>{lesson.title}</h1>
      </header>

      {video ? (
        <VideoPlayer
          title={lesson.title}
          source={video.source}
          videoRef={video.ref}
          available={video.available}
          seconds={video.seconds}
        />
      ) : null}

      {html ? <article className={styles.body} dangerouslySetInnerHTML={{ __html: html }} /> : null}

      <aside className={styles.cta} aria-label="Học tiếp khoá này">
        {statusLabel ? <span className={styles.ctaStatus}>{statusLabel}</span> : null}
        <p className={styles.ctaText}>Đây là bài học thử. Xem chương trình và cách đăng ký ở trang khoá học.</p>
        <div className={styles.ctaLink}>
          {guestCanEnroll ? (
            <>
              <Button variant="primary" href={enrollHref(slug, false)}>{enrollLabel}</Button>
              <Button variant="secondary" href={courseHref}>Xem khoá học</Button>
            </>
          ) : (
            <Button variant="primary" href={courseHref}>Xem khoá học</Button>
          )}
        </div>
      </aside>
    </div>
  );
}
