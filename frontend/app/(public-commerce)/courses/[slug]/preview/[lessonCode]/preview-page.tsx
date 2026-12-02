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
import type { PreviewLesson } from '@/lib/commerce-types';
import { coursesHref } from '@/lib/public-commerce.mjs';
import { renderLessonBody } from '@/app/(authed-v2-course)/course/learn/[courseCode]/[lessonCode]/lesson-page';

import styles from './preview-page.module.css';

export function PreviewPage({ slug, lessonCode, lesson }: { slug: string; lessonCode: string; lesson: PreviewLesson }) {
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
  const stage = lesson.stage.title
    ? `${lesson.stage.stage_no ? `Chặng ${lesson.stage.stage_no} · ` : ''}${lesson.stage.title}`
    : null;

  return (
    <main className={styles.main}>
      <Breadcrumb items={[{ label: 'Khoá học', href: '/courses' }, { label: 'Khoá học này', href: courseHref }, { label: 'Học thử' }]} />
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
        <p className={styles.ctaText}>Đây là bài học thử. Xem chương trình và cách đăng ký ở trang khoá học.</p>
        <div className={styles.ctaLink}>
          <Button variant="primary" href={courseHref}>Xem khoá học</Button>
        </div>
      </aside>
    </main>
  );
}
