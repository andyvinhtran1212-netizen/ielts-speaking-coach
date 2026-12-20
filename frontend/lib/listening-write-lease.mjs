// LISTENLEASE-0105 (client half, FR-004 to FR-006): pure helpers for the
// guarded Listening save. No DOM, no network; listening-test-session.tsx owns
// the effects. Server contract (backend/routers/listening/attempts.py):
//   POST  .../attempts/{id}/write-lease        -> { lease_token, expires_in_seconds } | 404 (legacy)
//   POST  .../attempts/{id}/write-lease/renew  { lease_token } -> { expires_in_seconds } | 409 lease_lost
//   PATCH .../attempts/{id}/answers            { q_num, user_answer, base_value, lease_token }
//   409 detail.reason: lease_required | lease_lost | lease_expired | answer_conflict (+ stored_value)

/** An unanswered question and an empty string are the same thing to the learner. */
export function blank(value) {
  return value === null || value === undefined || value === '';
}

export function sameValue(a, b) {
  return blank(a) ? blank(b) : a === b;
}

/**
 * How a failed guarded save or renew must be treated (FR-005).
 *  - `lost`      409 lease_lost / lease_required: another tab holds the lease; read-only.
 *  - `expired`   409 lease_expired: renew, then retry the same save with the same base.
 *  - `conflict`  409 answer_conflict: the stored value differs from `base_value`.
 *  - `transient` network error, timeout or 5xx: still the writer, retry with backoff.
 *  - `closed`    422 / 410 / abandoned: the attempt is over.
 *  - `other`     anything else (401 is handled by the room's sign-in dialog).
 * @returns {{ kind: 'lost' | 'expired' | 'conflict' | 'transient' | 'closed' | 'other', stored?: string | null }}
 */
export function classifyLeaseError(error) {
  const status = Number(error?.status);
  const reason = String(error?.detail?.reason || '');
  if (status === 409) {
    if (reason === 'lease_lost' || reason === 'lease_required') return { kind: 'lost' };
    if (reason === 'lease_expired') return { kind: 'expired' };
    if (reason === 'answer_conflict') {
      const stored = error?.detail?.stored_value;
      return { kind: 'conflict', stored: typeof stored === 'string' ? stored : null };
    }
    return { kind: 'other' };
  }
  if (status === 410 || status === 422) return { kind: 'closed' };
  if (status === 401 || status === 403 || status === 404) return { kind: 'other' };
  if (error?.status === undefined || error?.status === null || status === 408 || status === 425 || status === 429 || status >= 500) {
    return { kind: 'transient' };
  }
  return { kind: 'other' };
}

/** Backoff of the first lease request: 3 s, 6 s, 12 s, 24 s, 30 s, then it stops and offers "Retry". */
export const INITIAL_LEASE_RETRY_DELAYS_MS = [3000, 6000, 12000, 24000, 30000];

/**
 * What the room does after the FIRST lease request failed (`attempt` = failures so far, from 1).
 * Only a transient failure is worth another request, spaced out and capped; every other
 * answer is final and says why. Offline waits for the `online` event instead of counting.
 */
export function planInitialLeaseRetry(error, attempt, online = true) {
  const kind = classifyLeaseError(error).kind;
  if (kind !== 'transient') return { action: 'stop', kind: kind === 'closed' ? 'closed' : (Number(error?.status) === 409 ? 'tab' : 'other') };
  if (!online) return { action: 'wait-online' };
  if (attempt > INITIAL_LEASE_RETRY_DELAYS_MS.length) return { action: 'exhausted' };
  return { action: 'wait', delayMs: INITIAL_LEASE_RETRY_DELAYS_MS[attempt - 1] };
}

/**
 * The PATCH body of a guarded save: the token and the exact stored value this
 * save replaces (`null` when no answer row exists yet, `""` when a previously
 * saved answer was cleared in `fn_upsert_listening_answer_cas`, or the stored text).
 */
export function guardedSaveBody({ qNum, value, base, token }) {
  return {
    q_num: qNum,
    user_answer: value,
    base_value: typeof base === 'string' ? base : null,
    lease_token: token,
  };
}

/**
 * FR-004: compare each pending local answer with the canonical value read after
 * the lease was taken. Nothing is dropped silently.
 *  - already stored (equal): drop from the copy (acked earlier);
 *  - the copy's base still equals the stored value: send it, with the stored value as base;
 *  - the base differs, or is unknown: a divergence for the chooser (FR-005).
 * @param {Record<string, { value: string, baseValue?: string | null | undefined }>} pending
 * @param {Map<number, string>} canonical
 */
export function planLeaseReplay(pending, canonical) {
  const send = [];
  const diverged = [];
  const drop = [];
  for (const [key, entry] of Object.entries(pending || {})) {
    const q = Number(key);
    if (!Number.isInteger(q)) continue;
    const value = typeof entry?.value === 'string' ? entry.value : '';
    const stored = canonical.has(q) ? (canonical.get(q) ?? null) : null;
    if (sameValue(stored, value)) { drop.push({ q, value }); continue; }
    const known = entry && 'baseValue' in entry && entry.baseValue !== undefined;
    if (known && sameValue(entry.baseValue, stored)) { send.push({ q, value, base: stored }); continue; }
    diverged.push({ q, stored, pending: value });
  }
  const byQ = (a, b) => a.q - b.q;
  return { send: send.sort(byQ), diverged: diverged.sort(byQ), drop: drop.sort(byQ) };
}

/**
 * Merge a divergence into the open list: the same question keeps one entry whose
 * stored value is the newest one the server reported and whose pending text is
 * the learner's (never replaced by the stored value).
 */
export function addDivergence(list, entry) {
  const next = list.filter((item) => item.q !== entry.q);
  next.push({ q: entry.q, stored: entry.stored ?? null, pending: entry.pending });
  return next.sort((a, b) => a.q - b.q);
}

export function removeDivergence(list, q) {
  return list.filter((item) => item.q !== q);
}

/**
 * The learner's choice for one divergence (FR-005):
 *  - `mine`   save my text with the stored value as `base_value`;
 *  - `stored` explicitly discard my text and show the stored one.
 */
export function resolveDivergence(divergence, choice) {
  if (choice === 'mine') return { action: 'save', q: divergence.q, value: divergence.pending, base: divergence.stored };
  return { action: 'discard', q: divergence.q, value: divergence.stored ?? '' };
}

/**
 * A guarded save may only be retried automatically when the conflicting stored
 * value is blank: nothing of the learner or of another tab is overwritten.
 */
export function conflictIsHarmless(stored) {
  return blank(stored);
}

/** Renew a little before expiry: a third of the TTL, never less than 5 seconds. */
export function renewIntervalMs(ttlSeconds) {
  const ttl = Number(ttlSeconds);
  const seconds = Number.isFinite(ttl) && ttl > 0 ? ttl : 60;
  return Math.max(5, Math.floor(seconds / 3)) * 1000;
}

/** Submit and abandon of a guarded attempt carry the token in a JSON body (backend `{lease_token}`). */
export function leaseBody(token) {
  return token ? { lease_token: token } : {};
}
