// Pure view-model helpers for the admin "Chương trình" card (COURSELESSON-0064 FR-048 / mục 1449).
import type { AdminCourseLesson } from './admin-course-lessons-api';

export type LessonStageGroup = {
  stage_no: number;
  stage_title: string;
  lessons: AdminCourseLesson[];
};

export function lessonKindLabel(lesson: Pick<AdminCourseLesson, 'video_source' | 'practice_bank_id'>): 'Video' | 'Luyện tập' | 'Đọc' {
  if (lesson.video_source) return 'Video';
  if (lesson.practice_bank_id) return 'Luyện tập';
  return 'Đọc';
}

export function groupLessonsByStage(lessons: readonly AdminCourseLesson[]): LessonStageGroup[] {
  const ordered = [...lessons].sort((a, b) => a.stage_no - b.stage_no || a.lesson_no - b.lesson_no);
  const byStage = new Map<number, LessonStageGroup>();
  for (const lesson of ordered) {
    let group = byStage.get(lesson.stage_no);
    if (!group) {
      group = { stage_no: lesson.stage_no, stage_title: lesson.stage_title, lessons: [] };
      byStage.set(lesson.stage_no, group);
    }
    group.lessons.push(lesson);
  }
  return Array.from(byStage.values());
}

export function formatCurriculumSummary(lessons: readonly AdminCourseLesson[]): string {
  const stageCount = new Set(lessons.map((l) => l.stage_no)).size;
  const total = lessons.length;
  const published = lessons.filter((l) => l.is_published).length;
  const preview = lessons.filter((l) => l.is_preview).length;
  return `${stageCount} chương · ${total} bài · ${published} bài đã xuất bản · ${preview} bài học thử`;
}

export function apiErrorCodeOf(caught: unknown): string | null {
  if (!caught || typeof caught !== 'object') return null;
  const err = caught as { code?: unknown; detail?: unknown };
  if (err.detail && typeof err.detail === 'object') {
    const detail = err.detail as { code?: unknown; error_code?: unknown };
    if (typeof detail.code === 'string' && detail.code) return detail.code;
    if (typeof detail.error_code === 'string' && detail.error_code) return detail.error_code;
  }
  return typeof err.code === 'string' && err.code ? err.code : null;
}

export function isDefinitiveLessonWriteRefusal(caught: unknown): boolean {
  if (!caught || typeof caught !== 'object') return false;
  const status = (caught as { status?: unknown }).status;
  return typeof status === 'number' && status >= 400 && status < 500;
}

export function adminLessonPreviewHref(productId: string, lessonId: string): string {
  return `/admin/courses/${encodeURIComponent(productId)}/lessons/${encodeURIComponent(lessonId)}/preview`;
}
