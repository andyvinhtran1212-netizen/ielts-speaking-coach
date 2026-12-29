'use client';

import { reviewFlagCopy } from '@/lib/review-flag-copy.mjs';

/** A mark that could not be read or saved; anything else is still running and may stay out of sight. */
export const reviewFlagsFailed = ({ states, error }: { states: Map<number, string>; error: string }) => (
  Boolean(error) || [...states.values()].includes('failed')
);

/**
 * `slot` is for a place of fixed size that it shares with the messages about answers: what is still running is said to
 * screen readers only, so that it moves nothing. `'behind'` means that place is taken by answers that are not saved.
 */
export function AttemptReviewFlagStatus({ ready, states, error, onRetry, lang = 'vi', slot }: {
  ready: boolean;
  states: Map<number, string>;
  error: string;
  onRetry(): void;
  lang?: 'vi' | 'en';
  slot?: 'free' | 'behind';
}) {
  const copy = reviewFlagCopy(lang);
  const failed = [...states.values()].filter((state) => state === 'failed').length;
  if (ready && !error && !states.size) return null;
  const message = error || (!ready ? copy.loading : failed ? copy.failedCount(failed) : copy.saving);
  if (slot === 'behind' || (slot && !reviewFlagsFailed({ states, error }))) {
    return <p role="status" className="exam-review-flag-status is-unseen">{message}</p>;
  }
  return <p role="status" className="exam-review-flag-status">
    {slot ? <span className="exam-review-flag-status__text">{message.replace(/\. /g, '.\n').split('\n').map((sentence) => <span key={sentence}>{sentence} </span>)}</span> : message}
    {error || failed ? <button type="button" onClick={onRetry}>{copy.retry}</button> : null}
  </p>;
}
