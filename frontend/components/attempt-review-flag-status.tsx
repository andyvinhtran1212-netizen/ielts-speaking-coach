'use client';

import { reviewFlagCopy } from '@/lib/review-flag-copy.mjs';

export function AttemptReviewFlagStatus({ ready, states, error, onRetry, lang = 'vi' }: {
  ready: boolean;
  states: Map<number, string>;
  error: string;
  onRetry(): void;
  lang?: 'vi' | 'en';
}) {
  const copy = reviewFlagCopy(lang);
  const failed = [...states.values()].filter((state) => state === 'failed').length;
  if (ready && !error && !states.size) return null;
  return <p role="status" className="exam-review-flag-status">
    {error || (!ready ? copy.loading : failed ? copy.failedCount(failed) : copy.saving)}
    {error || failed ? <button type="button" onClick={onRetry}>{copy.retry}</button> : null}
  </p>;
}
