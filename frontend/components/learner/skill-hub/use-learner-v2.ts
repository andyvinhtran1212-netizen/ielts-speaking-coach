'use client';

// learner_v2 for the signed-in account (LEARNERCORE-0063 FR-073), read from the
// shared `/auth/me` profile that `aver-chrome` loads. `pending` until that
// profile is known, so a caller can keep the old tree (or wait) instead of
// guessing. Mirrors `home-tree-switch.tsx` (T14).
import { useEffect, useState, useSyncExternalStore } from 'react';

import { currentAccessToken, readSharedAuthMe } from '@/components/learner/read-shared-auth-me';
import { useAuth, type AuthStatus } from '@/lib/auth/auth-provider';
import { getAuthMeProfile, subscribeAuthMeProfile } from '@/lib/auth/auth-me-single-flight.mjs';
import {
  clearForeignLearnerV2Hints,
  clearLearnerV2Hints,
  LEARNER_V2_HINT_PREFIX,
  readEffectiveLearnerV2Hint,
  readLearnerV2Hint,
  subscribeLearnerV2Hint,
  writeLearnerV2Hint,
  type LearnerV2Hint,
} from '@/lib/auth/learner-v2-hint.mjs';
import { learnerV2Enabled } from '@/lib/auth-wire-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

export type LearnerV2State = 'pending' | 'on' | 'off';
export type { LearnerV2Hint };
export {
  clearForeignLearnerV2Hints,
  clearLearnerV2Hints,
  LEARNER_V2_HINT_PREFIX,
  readEffectiveLearnerV2Hint,
  readLearnerV2Hint,
  writeLearnerV2Hint,
};

export function useEffectiveLearnerV2Hint(accountId: string | null, status: AuthStatus): LearnerV2Hint {
  return useSyncExternalStore<LearnerV2Hint>(
    subscribeLearnerV2Hint,
    () => readEffectiveLearnerV2Hint(accountId, status),
    () => null,
  );
}

export function useLearnerV2Hint(accountId: string | null): LearnerV2Hint {
  return useSyncExternalStore<LearnerV2Hint>(
    subscribeLearnerV2Hint,
    () => readLearnerV2Hint(accountId),
    () => null,
  );
}

export function useLearnerV2(): { state: LearnerV2State; accountId: string | null } {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id || null : null;
  const state = useSyncExternalStore<LearnerV2State>(
    subscribeAuthMeProfile,
    () => {
      if (!accountId) return status === 'initial-loading' ? 'pending' : 'off';
      const profile = getAuthMeProfile(accountId);
      if (!profile) return 'pending';
      return learnerV2Enabled(profile) ? 'on' : 'off';
    },
    () => 'pending',
  );
  useEffect(() => {
    if (!accountId || (state !== 'on' && state !== 'off')) return;
    writeLearnerV2Hint(accountId, state);
  }, [accountId, state]);
  return { state, accountId };
}

/** How long a remembered 'on' hint may hold the v2 loading frame once the account is known. */
export const LEARNER_V2_HINT_WAIT_MS = 4000;
/**
 * The same wait while the account is still unknown. Longer than the 8 s that
 * AuthProvider gives a hanging activation check (item 1208), plus the session
 * read before it; otherwise the old page shows for a few seconds in between.
 */
export const LEARNER_V2_ACCOUNT_WAIT_MS = 12_000;

/** First pause before a page that is already open reads a failed profile again; doubles up to a minute. */
export const PROFILE_RETRY_MS = 5000;
const PROFILE_RETRY_MAX_MS = 60_000;

/**
 * While a remembered `'on'` hint says this account uses v2 but `/auth/me` has
 * not answered yet, `waiting` is true so the caller shows a v2 loading frame
 * instead of painting the old tree first. The hook reads `/auth/me` itself
 * (through `sharedAuthMe`, so it joins any flight already running) because the
 * page's own `<aver-chrome>` lives inside the old tree that is not mounted
 * while waiting. After `LEARNER_V2_ACCOUNT_WAIT_MS` without an account, or
 * `LEARNER_V2_HINT_WAIT_MS` with an account but no profile, the caller falls
 * back to the old tree; a 401/403 keeps the frame (the session handler
 * redirects). Shared by the skill hubs (FR-111) and /home (HOME-V2-NO-FLASH-1).
 *
 * `mountEarly` is for pages that only read: `early` is then true while the hint
 * says v2 and the account is known, so the caller mounts the v2 page at once and
 * its requests do not queue behind `/auth/me`. Only a profile that says "off"
 * takes that page away; a failed or slow profile keeps it and is read again,
 * because after a rollback that answer is the way back to the classic page.
 */
export function useLearnerV2HintWait(forceClassic: boolean, { mountEarly = false }: { mountEarly?: boolean } = {}): {
  state: LearnerV2State;
  accountId: string | null;
  waiting: boolean;
  early: boolean;
} {
  const { status } = useAuth();
  const { state, accountId } = useLearnerV2();
  const hint = useEffectiveLearnerV2Hint(accountId, status);
  // One turn per account. `initial-loading` → first account keeps the same turn:
  // the timer starts again with the shorter wait, but a turn that already fell
  // back to the old tree does not return to the frame. Leaving a signed-in
  // account (A → B, A → signed-out/loading) starts a new turn synchronously,
  // so A's timer or A's 401 can never end B's wait.
  const [turn, setTurn] = useState<{ owner: string | null; epoch: number }>({ owner: accountId, epoch: 0 });
  if (accountId !== turn.owner) {
    setTurn({ owner: accountId, epoch: turn.owner !== null ? turn.epoch + 1 : turn.epoch });
  }
  const epoch = accountId !== turn.owner && turn.owner !== null ? turn.epoch + 1 : turn.epoch;
  const [timedOutTurn, setTimedOutTurn] = useState<number | null>(null);
  const [blockedTurn, setBlockedTurn] = useState<number | null>(null);
  const timedOut = timedOutTurn === epoch;
  const authBlocked = blockedTurn === epoch;
  const [retry, setRetry] = useState({ epoch: 0, count: 0 });
  const retries = retry.epoch === epoch ? retry.count : 0;

  const shouldWait = state === 'pending' && hint === 'on' && !forceClassic && (Boolean(accountId) || status === 'initial-loading');

  useEffect(() => {
    if (!shouldWait || authBlocked) return undefined;
    const timer = window.setTimeout(() => setTimedOutTurn(epoch), accountId ? LEARNER_V2_HINT_WAIT_MS : LEARNER_V2_ACCOUNT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [shouldWait, authBlocked, epoch, accountId]);

  useEffect(() => {
    if (!shouldWait || !accountId) return undefined;
    const abort = new AbortController();
    let retryTimer: number | undefined;
    const readAgain = () => setRetry({ epoch, count: retries + 1 });
    const stopRetry = () => {
      window.clearTimeout(retryTimer);
      window.removeEventListener('online', readAgain);
    };
    const profileFailed = () => {
      if (abort.signal.aborted) return;
      setTimedOutTurn(epoch);
      if (!mountEarly) return;
      retryTimer = window.setTimeout(readAgain, Math.min(PROFILE_RETRY_MS * 2 ** retries, PROFILE_RETRY_MAX_MS));
      window.addEventListener('online', readAgain);
    };
    void (async () => {
      const ready = await whenGlobalReady(
        () => Boolean((window as { api?: { getWith?: unknown } }).api?.getWith && typeof window.getSupabase === 'function'),
        'learner v2 /auth/me',
      );
      if (abort.signal.aborted) return;
      if (!ready) {
        profileFailed();
        return;
      }
      const token = await currentAccessToken();
      if (abort.signal.aborted) return;
      if (!token) {
        profileFailed();
        return;
      }
      const record = await readSharedAuthMe(token, abort.signal);
      if (abort.signal.aborted) return;
      // 401/403 rejections already triggered api.js/AuthProvider redirect or displacement notice:
      // keep the loading screen instead of flashing the classic page.
      if (record?.status === 401 || record?.status === 403) {
        setBlockedTurn(epoch);
        return;
      }
      if (!record?.ok || !record.payload || typeof record.payload !== 'object') {
        profileFailed();
        return;
      }
      writeLearnerV2Hint(accountId, learnerV2Enabled(record.payload) ? 'on' : 'off');
    })().catch((err) => {
      const status = (err as { status?: unknown } | null)?.status;
      if (status === 401 || status === 403) {
        if (!abort.signal.aborted) setBlockedTurn(epoch);
        return;
      }
      profileFailed();
    });
    return () => { stopRetry(); abort.abort(); };
  }, [shouldWait, accountId, epoch, mountEarly, retries]);

  return {
    state,
    accountId,
    waiting: shouldWait && (!timedOut || authBlocked),
    early: mountEarly && shouldWait && Boolean(accountId) && !authBlocked,
  };
}

/** `window.location.search` without useSearchParams (no Suspense boundary needed). */
export function useLocationSearch(): string {
  return useSyncExternalStore(
    (listener) => {
      window.addEventListener('popstate', listener);
      return () => window.removeEventListener('popstate', listener);
    },
    () => window.location.search,
    () => '',
  );
}
