import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { classifyLeaseError } from '@/lib/listening-write-lease.mjs';

/** Each request of the "Start a new attempt" chain gives up after this long. */
export const NEW_ATTEMPT_TIMEOUT_MS = 20_000;

/** One request with a time limit; the request is also cancelled when the limit passes. */
export function boundedRequest<T>(send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  return withDeadline(send(controller.signal), {
    timeoutMs: NEW_ATTEMPT_TIMEOUT_MS, message: 'listening-request-timeout', onTimeout: () => controller.abort(),
  });
}

/**
 * How closing the learner's open attempt ended:
 * - `discarded`: the server closed it; `expired`: its resume window has passed. Both let a new one start.
 * - `submitted`: it was handed in elsewhere and has a result.
 * - `unchanged`: still open; `lost`: still open, and another tab took the right to write meanwhile.
 * - `not-own`: it belongs to an assignment or a sitting.
 * - `unknown`: the abandon request got no answer, so nobody can say whether it is still open.
 * - `stale`: the account or the page changed; the caller does nothing.
 */
export type DiscardOutcome = 'discarded' | 'expired' | 'submitted' | 'unchanged' | 'lost' | 'not-own' | 'unknown' | 'stale';

/**
 * Close a write-guarded attempt so that a new one can start: take the write lease, then abandon
 * with its token (LISTENLEASE-0105 FR-006). An abandon whose answer was lost is asked once more;
 * the server answers 200 again for an attempt it has already closed.
 */
export async function discardGuardedAttempt({ takeLease, abandon, stale }: {
  takeLease(signal: AbortSignal): Promise<any>;
  abandon(token: string | null, signal: AbortSignal): Promise<unknown>;
  stale(): boolean;
}): Promise<DiscardOutcome> {
  let token: string | null = null;
  try {
    const taken = await boundedRequest(takeLease);
    if (stale()) return 'stale';
    if (typeof taken?.lease_token !== 'string' || !taken.lease_token) return 'unchanged';
    token = taken.lease_token;
  } catch (caught: any) {
    if (stale()) return 'stale';
    if (Number(caught?.status) === 410) return 'expired';
    // 422: already submitted or already closed. Abandon without a token says which, and never
    // closes an open guarded attempt.
    if (Number(caught?.status) !== 422) return 'unchanged';
  }
  let unanswered = false;
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      await boundedRequest((signal) => abandon(token, signal));
      return stale() ? 'stale' : 'discarded';
    } catch (caught: any) {
      if (stale()) return 'stale';
      if (Number(caught?.status) === 409) {
        const reason = String(caught?.detail?.reason || '');
        if (reason === 'already_submitted') return 'submitted';
        if (reason === 'resume_expired') return 'expired';
        if (reason === 'not_self_selected') return 'not-own';
        return classifyLeaseError(caught).kind === 'lost' ? 'lost' : 'unchanged';
      }
      if (classifyLeaseError(caught).kind !== 'transient') return unanswered ? 'unknown' : 'unchanged';
      unanswered = true;
    }
  }
  return 'unknown';
}
