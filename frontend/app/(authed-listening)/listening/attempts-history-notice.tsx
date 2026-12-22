/**
 * LIS-TESTS-ATTEMPTS-DEGRADED-1 (mục 441): GET /api/listening/tests sets `attempts_lookup_failed` when the learner's
 * attempt history could not be read. The lists then must not claim "Chưa làm" or show a score; they say so once.
 */
export const LISTENING_HISTORY_UNAVAILABLE_TEXT =
  'Chưa tải được lịch sử làm bài của bạn, điểm và dấu đã làm tạm ẩn. Tải lại trang để thử lại.';

/** Neutral entry label while the history is unknown: never "Bắt đầu lại", the runner checks for an open attempt itself. */
export const LISTENING_HISTORY_UNAVAILABLE_CTA = 'Vào bài';

export function attemptsLookupFailed(payload: unknown): boolean {
  return !!payload && typeof payload === 'object'
    && (payload as { attempts_lookup_failed?: unknown }).attempts_lookup_failed === true;
}

// Per request: the pager records each page under its own AbortSignal, so a later load never inherits an older answer.
const lookupFailedBySignal = new WeakMap<AbortSignal, true>();

/** Called by a list pager for every page it reads; one page without history marks the whole load. */
export function noteAttemptsLookup(signal: AbortSignal, payload: unknown): void {
  if (attemptsLookupFailed(payload)) lookupFailedBySignal.set(signal, true);
}

export function attemptsLookupFailedFor(signal: AbortSignal): boolean {
  return lookupFailedBySignal.get(signal) === true;
}

// Per-learner fields of GET /api/listening/tests (user_* plus the score fields the backend copies from an attempt).
const ATTEMPT_HISTORY_FIELDS = [
  'user_best_score', 'user_attempt_count', 'user_submitted_attempt_count', 'user_has_resumable_attempt',
  'user_latest_attempt_id', 'max_score', 'score_mode', 'self_check_count', 'self_check_only',
] as const;

/**
 * When any page of a load had no history, drop the history that other pages did return, so no card shows a
 * partial history (resume hint, attempt count, score, review link) under the "history hidden" notice.
 */
export function withoutAttemptHistory(items: unknown[], historyUnavailable: boolean): unknown[] {
  if (!historyUnavailable) return items;
  return items.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const copy: Record<string, unknown> = { ...(item as Record<string, unknown>) };
    ATTEMPT_HISTORY_FIELDS.forEach((field) => { delete copy[field]; });
    return copy;
  });
}

export function AttemptsHistoryNotice() {
  return (
    <p className="lt-history-notice" id="listening-history-unavailable" role="status">
      {LISTENING_HISTORY_UNAVAILABLE_TEXT}
    </p>
  );
}
