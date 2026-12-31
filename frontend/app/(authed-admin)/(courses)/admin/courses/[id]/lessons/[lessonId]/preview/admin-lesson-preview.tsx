'use client';

// Admin preview page /admin/courses/[id]/lessons/[lessonId]/preview
// (COURSELESSON-0064 FR-048 / mục 1449 · điểm 5 & 6 thư 1550).
// `[id]` is the PRODUCT id (`course_products.id`), so we always compare
// `lesson.course_id` against `product.course_id`. ZERO progress writes and
// ZERO quiz-attempt launches.
import { useCallback, useEffect, useRef, useState } from 'react';

import { AdminV2Header, AdminV2Page, Button, Notice, PageState } from '@/components/admin/v2';
import { VideoPlayer } from '@/components/ui/video-player';
import { getAdminCourseLessonDetail, type AdminLessonDetail } from '@/lib/admin-course-lessons-api';
import { fetchCourseProduct, type AdminCourseProduct } from '@/lib/admin-course-products-api';
import { stageHeading } from '@/lib/course-label.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';
import { renderLessonBody } from '@/lib/lesson-body';

import styles from './admin-lesson-preview.module.css';

function messageOf(caught: unknown, fallback: string) {
  return learnerErrorMessage(caught, fallback) ?? fallback;
}

export function AdminLessonPreview({
  productId,
  lessonId,
}: {
  productId: string;
  lessonId: string;
}) {
  const [product, setProduct] = useState<AdminCourseProduct | null>(null);
  const [lesson, setLesson] = useState<AdminLessonDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notInCourse, setNotInCourse] = useState(false);
  const [html, setHtml] = useState('');
  const loadSeqRef = useRef(0);

  const backHref = `/admin/courses/${encodeURIComponent(productId)}`;

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    setNotInCourse(false);
    setProduct(null);
    setLesson(null);
    try {
      const [prod, detail] = await Promise.all([
        fetchCourseProduct(productId),
        getAdminCourseLessonDetail(lessonId),
      ]);
      if (seq !== loadSeqRef.current) return;
      if (
        !prod
        || !prod.course_id
        || !detail.course_id
        || String(detail.course_id).toLowerCase() !== String(prod.course_id).toLowerCase()
      ) {
        setProduct(prod);
        setNotInCourse(true);
        return;
      }
      setProduct(prod);
      setLesson(detail);
    } catch (caught) {
      if (seq !== loadSeqRef.current) return;
      const status = (caught as { status?: unknown })?.status;
      if (status === 404) {
        setNotInCourse(true);
      } else {
        console.warn('[admin-lesson-preview] load failed', caught);
        setError(messageOf(caught, 'Chưa tải được bài học.'));
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [productId, lessonId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    setHtml(lesson?.body_md ? renderLessonBody(lesson.body_md) : '');
  }, [lesson?.body_md]);

  if (loading) {
    return (
      <AdminV2Page>
        <AdminV2Header title="Xem trước bài học" backHref={backHref} backLabel="← Về khoá học" />
        <PageState kind="loading" title="Đang tải bài học…" />
      </AdminV2Page>
    );
  }

  if (error) {
    return (
      <AdminV2Page>
        <AdminV2Header title="Xem trước bài học" backHref={backHref} backLabel="← Về khoá học" />
        <Notice kind="error" action={<Button variant="secondary" onClick={() => void load()}>Tải lại</Button>}>
          Chưa tải được bài học: {error}
        </Notice>
      </AdminV2Page>
    );
  }

  if (notInCourse || !lesson || !product) {
    return (
      <AdminV2Page>
        <AdminV2Header title="Xem trước bài học" backHref={backHref} backLabel="← Về khoá học" />
        <Notice kind="error" action={<Button variant="secondary" href={backHref}>Về khoá học</Button>}>
          Không tìm thấy bài học trong khoá này.
        </Notice>
      </AdminV2Page>
    );
  }

  const stage = lesson.stage_title?.trim() ? stageHeading(lesson.stage_no, lesson.stage_title) : null;
  const video = lesson.video;
  const practice = lesson.practice;
  const practiceLabel = practice ? (practice.title || practice.code || practice.bank_id) : null;

  return (
    <AdminV2Page>
      <AdminV2Header title="Xem trước bài học" backHref={backHref} backLabel={`← ${product.title}`} />
      <div className={styles.main}>
        {!lesson.is_published ? (
          <Notice kind="warning" live="none">Bản nháp, học viên chưa thấy</Notice>
        ) : null}

        <header className={styles.header}>
          {stage ? <p className={styles.stage}>{stage}</p> : null}
          <h2 className={styles.heading}>{lesson.title}</h2>
          <p className={styles.code}>Mã bài: {lesson.lesson_code}</p>
        </header>

        {video ? (
          <VideoPlayer
            title={lesson.title}
            source={video.source}
            videoRef={video.available ? (video.ref ?? null) : null}
            available={video.available}
            seconds={video.seconds ?? null}
          />
        ) : null}

        {html ? (
          <article className={styles.body} dangerouslySetInnerHTML={{ __html: html }} />
        ) : null}

        {practice ? (
          <aside className={styles.practiceCard} aria-label="Bộ câu luyện tập">
            <h2 className={styles.practiceTitle}>Bộ câu luyện tập: {practiceLabel}</h2>
            <p className={styles.practiceText}>
              {practice.openable
                ? 'Bộ câu đã sẵn sàng cho học viên luyện tập (xem trước không mở lượt luyện).'
                : 'Bộ câu này chưa mở được cho học viên tự học.'}
            </p>
          </aside>
        ) : null}
      </div>
    </AdminV2Page>
  );
}
