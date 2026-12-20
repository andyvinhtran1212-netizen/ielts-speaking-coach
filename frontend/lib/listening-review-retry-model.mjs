// LIS-REVIEW-RETRY-FIRST-1 (D-178, backlog 140): "Thử lại câu sai trước".
// With the toggle on, a wrong or blank typed question hides its answer, its
// solution and every hint until the learner re-types it once after listening
// again. The server re-marks it (read-only); the persisted grade never changes.

import { listeningReviewAnswerState, listeningReviewIsChoiceShape } from './listening-review-model.mjs';

/** One wrong/blank, scored, typed question the learner may re-try. */
export function listeningRetryCandidate(item) {
  if (!item || item.self_check === true) return false;
  const state = listeningReviewAnswerState(item);
  if (state !== 'incorrect' && state !== 'unanswered') return false;
  return !listeningReviewIsChoiceShape(item);
}

/**
 * The toggle exists only on a learner's own scored review with something to
 * re-try. The recheck route is owner-only, so an admin opening a learner's
 * attempt from the class console (`from=admin`) gets no toggle.
 * @param {any} data
 * @param {{ adminView?: boolean }} [view]
 */
export function listeningRetryOffered(data, { adminView = false } = {}) {
  if (adminView) return false;
  if (!data || data.preview || !data.attemptId) return false;
  if (data.scoringPolicy === 'report_only') return false;
  return (data.review || []).some(listeningRetryCandidate);
}

/**
 * True while the item's answer, solution, near-miss hint, note and palette
 * colour stay hidden: toggle on, a candidate, and not yet re-tried.
 * @param {any} item
 * @param {{ on: boolean, results: Map<number, string> }} retry
 */
export function listeningRetryHides(item, retry) {
  return Boolean(retry?.on) && listeningRetryCandidate(item) && !retry.results.has(item.q_num);
}

/** "Nghe lại: X/Y" — X re-tried, Y offered; `correct` counts right re-tries. */
export function listeningRetryProgress(review, results) {
  const offered = (review || []).filter(listeningRetryCandidate);
  let done = 0;
  let correct = 0;
  for (const item of offered) {
    const result = results?.get(item.q_num);
    if (!result) continue;
    done += 1;
    if (result === 'correct') correct += 1;
  }
  return { done, correct, total: offered.length };
}

export function listeningRetryProgressLabel(progress) {
  const base = `Nghe lại: ${progress.done}/${progress.total}`;
  return progress.done ? `${base} · đúng ${progress.correct}` : base;
}

/** The transcript's "(Q12)" answer markers point at the answer; hide them while re-trying. */
export function listeningHideQuestionMarkers(value) {
  return String(value ?? '').replace(/\s*\(Q\d+\)/g, '');
}

export function listeningRecheckPath(attemptId, qNum) {
  return `/api/listening/tests/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(String(qNum))}/recheck`;
}

/**
 * Map one recheck outcome to the stored result. 422 means the server will not
 * re-mark this question (not a typed question after all): reveal it.
 * Any other failure leaves the question open so the learner can send again.
 * @returns {'correct' | 'incorrect' | 'unavailable' | null}
 */
export function listeningRetryResult(response, error) {
  if (error) return Number(error?.status || 0) === 422 ? 'unavailable' : null;
  if (response && typeof response.correct === 'boolean') return response.correct ? 'correct' : 'incorrect';
  return null;
}
