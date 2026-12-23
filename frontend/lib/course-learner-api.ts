import 'client-only';

// COURSELESSON-0064 plan 5.2: the three learner routes of a course lesson, through
// the typed browser transport (`browser-api.ts`). The page draws only what
// `course-learner-model.mjs` returns after `normalizeLesson`.
import { getBrowserJsonAt, patchBrowserJsonAt } from '@/lib/browser-api';

export type ProgressSaved = {
  video_position_seconds: number;
  max_position_seconds: number;
  /** Page-session epoch the server issued for an `opened` write; position saves echo it. */
  epoch: number;
  completed: boolean;
  /** True when the position was ignored because its page session was never issued (a real page never sees this). */
  position_rejected?: boolean;
};

export function fetchLesson(courseCode: string, lessonCode: string, signal?: AbortSignal): Promise<unknown> {
  return getBrowserJsonAt(
    '/api/course/{course_code}/lessons/{lesson_code}',
    `/api/course/${encodeURIComponent(courseCode)}/lessons/${encodeURIComponent(lessonCode)}`,
    signal,
  );
}

/**
 * One save. Only the player's own report carries `video_position_seconds`; `opened`
 * (page drawn) and `completed` (the "Đánh dấu" buttons) are sent without one, so a
 * stale position can never overwrite where the learner is now. A position always
 * travels with `position_epoch` (issued by the server on `opened`) and `position_seq` (a
 * counter of this page session), which lets the server drop a late older write without
 * trusting any device clock.
 *
 * `assertSessionOwner` is run by the transport on the session it is about to send with; it
 * throws to stop a write that would go out for another account.
 */
export function saveProgress(
  lessonId: string,
  body: { video_position_seconds?: number; position_epoch?: number; position_seq?: number; completed?: boolean; opened?: boolean },
  options: {
    keepalive?: boolean;
    signal?: AbortSignal;
    noRedirect?: boolean;
    assertSessionOwner?: (owner: string | null) => void;
  } = {},
): Promise<ProgressSaved> {
  return patchBrowserJsonAt(
    '/api/course/lessons/{lesson_id}/progress',
    `/api/course/lessons/${encodeURIComponent(lessonId)}/progress`,
    body,
    // Options reach the transport only next to one that `patchBrowserJsonAt` looks for.
    options.assertSessionOwner ? { signal: new AbortController().signal, ...options } : options,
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
