import 'client-only';

// COURSELESSON-0064 plan 5.2: the three learner routes of a course lesson, through
// the typed browser transport (`browser-api.ts`). The page draws only what
// `course-learner-model.mjs` returns after `normalizeLesson`.
import { getBrowserJsonAt, patchBrowserJsonAt } from '@/lib/browser-api';

export type ProgressSaved = {
  video_position_seconds: number;
  max_position_seconds: number;
  completed: boolean;
};

export function fetchLesson(courseCode: string, lessonCode: string, signal?: AbortSignal): Promise<unknown> {
  return getBrowserJsonAt(
    '/api/course/{course_code}/lessons/{lesson_code}',
    `/api/course/${encodeURIComponent(courseCode)}/lessons/${encodeURIComponent(lessonCode)}`,
    signal,
  );
}

/** One save: the position, plus `opened` when the page has drawn and `completed` for the "Đánh dấu đã đọc" button. */
export function saveProgress(
  lessonId: string,
  body: { video_position_seconds: number; completed?: boolean; opened?: boolean },
  options: { keepalive?: boolean; signal?: AbortSignal } = {},
): Promise<ProgressSaved> {
  return patchBrowserJsonAt(
    '/api/course/lessons/{lesson_id}/progress',
    `/api/course/lessons/${encodeURIComponent(lessonId)}/progress`,
    body,
    options,
  ) as Promise<ProgressSaved>;
}

/** The course outline: only its title is drawn on the lesson page (breadcrumb); a failure is not an error there. */
export function fetchCourseTitle(courseCode: string, signal?: AbortSignal): Promise<unknown> {
  return getBrowserJsonAt(
    '/api/course/{course_code}/lessons',
    `/api/course/${encodeURIComponent(courseCode)}/lessons`,
    signal,
  );
}
