// READING-REVIEW-RETRY-FIRST-1 (D-751): "Thử lại câu sai trước" on the Reading
// review, after the Listening pattern (listening-review-retry-model.mjs).
// With the toggle on, a wrong or blank question hides its answer, solution and
// note until the learner answers it once more after re-reading. The server
// re-marks it (read-only); the persisted grade never changes.

import { readingReviewAnswerStatus } from './reading-review-model.mjs';

const TYPED = new Set([
  'sentence_completion', 'summary_completion', 'notes_completion', 'table_completion',
  'form_completion', 'flow_chart_completion', 'diagram_label_completion', 'short_answer',
]);
const FIXED_CHOICES = {
  true_false_not_given: ['TRUE', 'FALSE', 'NOT GIVEN'],
  yes_no_not_given: ['YES', 'NO', 'NOT GIVEN'],
};

/** The value the exam room submits for an option: its label, else its text. */
function optionChoice(option) {
  if (typeof option === 'string') return { value: option, label: '', text: option };
  const label = String(option?.label ?? '');
  return { value: String(option?.label ?? option?.text ?? ''), label, text: String(option?.text ?? label) };
}

/**
 * How this question is answered again: `{ kind: 'text' }`, `{ kind: 'choice', choices }`,
 * or null when it cannot be (matching, several answers, a "choose TWO" set, or a
 * choice question whose options are missing). Mirrors reading-exam-session.tsx.
 * @returns {{ kind: 'text' } | { kind: 'choice', choices: { value: string, label: string, text: string }[] } | null}
 */
export function readingRetryControl(item) {
  if (!item || item.group) return null;
  const type = String(item.question_type || '');
  if (Object.hasOwn(FIXED_CHOICES, type)) {
    return { kind: 'choice', choices: FIXED_CHOICES[type].map(optionChoice) };
  }
  const bank = item.question_context?.options;
  const options = Array.isArray(bank) ? bank : [];
  // A summary with a word bank is a pick from that bank, as in the exam room.
  if (type === 'mcq_single' || (type === 'summary_completion' && options.length)) {
    const choices = options.map(optionChoice).filter((choice) => choice.value.trim());
    return new Set(choices.map((choice) => choice.value)).size >= 2 ? { kind: 'choice', choices } : null;
  }
  return TYPED.has(type) ? { kind: 'text' } : null;
}

/** One wrong or blank question the learner may try again; a guided web explanation keeps its own flow. */
export function readingRetryCandidate(item) {
  if (!item || item.web_explanation_object || readingReviewAnswerStatus(item) === 'correct') return false;
  return readingRetryControl(item) !== null;
}

/**
 * The toggle exists only where the server says its owner-only recheck route
 * would answer (`retry_allowed`), and there is something to try again.
 */
export function readingRetryOffered(data) {
  if (!data || data.retryAllowed !== true || data.preview || !data.attemptId) return false;
  return (data.review || []).some(readingRetryCandidate);
}

/**
 * True while the item's answer, solution, note and palette colour stay hidden.
 * @param {any} item
 * @param {{ on: boolean, results: Map<number, string> }} retry
 */
export function readingRetryHides(item, retry) {
  return Boolean(retry?.on) && readingRetryCandidate(item) && !retry.results.has(item.q_num);
}

/** "Đọc lại: X/Y": X tried again, Y offered; Z is a plain count of right re-tries. */
export function readingRetryProgressLabel(review, results) {
  const offered = (review || []).filter(readingRetryCandidate);
  const outcomes = offered.map((item) => results?.get(item.q_num)).filter(Boolean);
  const base = `Đọc lại: ${outcomes.length}/${offered.length}`;
  return outcomes.length ? `${base} · đúng ${outcomes.filter((outcome) => outcome === 'correct').length}` : base;
}

export function readingRecheckPath(attemptId, qNum) {
  return `/api/reading/test/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(String(qNum))}/recheck`;
}

/**
 * Map one recheck outcome to the stored result. 422 (kind not re-triable, or its
 * key changed since the submit) and 404 (question gone) can never succeed, so the
 * answer opens. Any other failure keeps the question open for another send.
 * @returns {'correct' | 'incorrect' | 'unavailable' | null}
 */
export function readingRetryResult(response, error) {
  if (error) return [404, 422].includes(Number(error?.status || 0)) ? 'unavailable' : null;
  if (response && typeof response.correct === 'boolean') return response.correct ? 'correct' : 'incorrect';
  return null;
}
