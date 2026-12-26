// SPEAKING-RESULT-EVENTS-1 (D-358): Speaking result page events through the
// existing POST /api/analytics/events, following components/exam-room/track.ts.
// Best effort: never throws, never sends what the learner said, and never sends
// the page to /login on a 401. `session_id` is the top-level field.
export type SpeakingResultEventName =
  | 'speaking_result_open'
  | 'speaking_result_question_expand'
  | 'speaking_weak_word_play'
  | 'speaking_result_next_click';

export type SpeakingResultEventData = {
  question_count?: number;
  is_revisit?: boolean | null;
  question_index?: number;
};

/** A result opened more than this long after the session finished counts as a revisit. */
export const SPEAKING_RESULT_REVISIT_MS = 30 * 60 * 1000;

/** `true` when `now - completed_at` is over 30 minutes, `null` when `completed_at` is missing or unreadable. */
export function speakingResultIsRevisit(completedAt: unknown, now: number = Date.now()): boolean | null {
  if (typeof completedAt !== 'string' || !completedAt) return null;
  const finished = Date.parse(completedAt);
  if (!Number.isFinite(finished)) return null;
  return now - finished > SPEAKING_RESULT_REVISIT_MS;
}

export function trackSpeakingResultEvent(
  name: SpeakingResultEventName,
  sessionId: string,
  data: SpeakingResultEventData = {},
): void {
  try {
    const api = typeof window === 'undefined' ? undefined : window.api;
    if (!api?.postWith) return;
    const eventData: SpeakingResultEventData = {};
    if (typeof data.question_count === 'number') eventData.question_count = data.question_count;
    if (data.is_revisit !== undefined) eventData.is_revisit = data.is_revisit;
    if (typeof data.question_index === 'number') eventData.question_index = data.question_index;
    void api.postWith(
      '/api/analytics/events',
      { event_name: name, event_data: eventData, session_id: sessionId || null },
      undefined,
      { noRedirect: true },
    ).catch(() => undefined);
  } catch {
    // Telemetry must never affect the result page.
  }
}
