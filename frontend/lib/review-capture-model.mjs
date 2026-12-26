// REVIEW-CAPTURE-RESUME-1 (D-757): a submitted attempt whose confidence step is
// still owed answers the review with 409 `capture_required` and the question
// list, so the page shows that step instead of "chưa nộp".

/** True for that 409 only; "not submitted" is a 409 with a plain text detail. */
export function isReviewCaptureRequired(error) {
  return Number(error?.status || 0) === 409 && error?.detail?.code === 'capture_required';
}

/**
 * The form's envelope, or null when it cannot be completed: another attempt, or
 * no usable question list (an empty form could never be saved).
 * @returns {{ attempt_id: string, post_test_capture_required: true, question_states: { question_number: number, blank: boolean }[] } | null}
 */
export function reviewCaptureEnvelope(error, attemptId) {
  if (!isReviewCaptureRequired(error)) return null;
  const { attempt_id: owner, question_states: rows } = error.detail;
  if (!attemptId || owner !== attemptId || !Array.isArray(rows) || !rows.length) return null;
  const states = rows.map((row) => ({ question_number: Number(row?.question_number), blank: row?.blank === true }));
  const numbers = new Set(states.map((state) => state.question_number));
  if (numbers.size !== states.length || [...numbers].some((n) => !Number.isInteger(n) || n < 1)) return null;
  return { attempt_id: owner, post_test_capture_required: true, question_states: states };
}
