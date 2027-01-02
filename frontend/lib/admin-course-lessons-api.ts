// COURSELESSON-0064 FR-048 (mục 1449 · D-1934): admin course lessons, sell-check,
// bulk publish, and full draft preview APIs over `routers/admin_course_lessons.py`.
import type { components } from '@/types/api';

export type AdminLessonDetail = components['schemas']['AdminLessonDetailResponse'];
export type AdminLessonVideo = components['schemas']['AdminLessonVideo'];
export type AdminLessonPractice = components['schemas']['AdminLessonPractice'];
export type BulkPublishItem = components['schemas']['BulkPublishItem'];
export type BulkPublishRequest = components['schemas']['BulkPublishRequest'];
export type BulkPublishResponse = components['schemas']['BulkPublishResponse'];
export type SellCheckIssue = components['schemas']['SellCheckIssue'];
export type SellCheckResponse = components['schemas']['SellCheckResponse'];
export type CourseLessonImportResponse = components['schemas']['CourseLessonImportResponse'];
export type LessonImportProblem = components['schemas']['LessonImportProblem'];
export type PublishedLessonUpdate = components['schemas']['PublishedLessonUpdate'];

export type AdminCourseLesson = {
  id: string;
  course_id: string;
  stage_no: number;
  stage_title: string;
  lesson_no: number;
  lesson_code: string;
  title: string;
  summary: string | null;
  video_source: string | null;
  video_seconds: number | null;
  practice_bank_id: string | null;
  is_published: boolean;
  is_preview: boolean;
  updated_at: string | null;
};

export function listAdminCourseLessons(courseId: string) {
  return window.api.getWith<{ lessons: AdminCourseLesson[] }>(
    `/admin/courses/${encodeURIComponent(courseId)}/lessons`,
  );
}

export function getAdminCourseSellCheck(courseId: string) {
  return window.api.getWith<SellCheckResponse>(
    `/admin/courses/${encodeURIComponent(courseId)}/sell-check`,
  );
}

export function getAdminCourseLessonDetail(lessonId: string) {
  return window.api.getWith<AdminLessonDetail>(
    `/admin/course-lessons/${encodeURIComponent(lessonId)}`,
  );
}

export function patchAdminCourseLesson(
  lessonId: string,
  body: { is_published?: boolean; is_preview?: boolean },
) {
  return window.api.patch<AdminCourseLesson & { changed: boolean; audit_logged: boolean }>(
    `/admin/course-lessons/${encodeURIComponent(lessonId)}`,
    body,
  );
}

export function bulkPublishAdminCourseLessons(courseId: string, body: BulkPublishRequest) {
  return window.api.post<BulkPublishResponse>(
    `/admin/courses/${encodeURIComponent(courseId)}/lessons/publish`,
    body,
  );
}

export function importAdminCourseLessons(courseId: string, file: File, planHash?: string) {
  const form = new FormData();
  form.append('file', file);
  if (planHash) form.append('plan_hash', planHash);
  return window.api.upload<CourseLessonImportResponse>(
    `/admin/courses/${encodeURIComponent(courseId)}/lessons/import`,
    form,
  );
}
