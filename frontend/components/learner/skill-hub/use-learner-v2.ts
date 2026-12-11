'use client';

// learner_v2 for the signed-in account (LEARNERCORE-0063 FR-073), read from the
// shared `/auth/me` profile that `aver-chrome` loads. `pending` until that
// profile is known, so a caller can keep the old tree (or wait) instead of
// guessing. Mirrors `home-tree-switch.tsx` (T14).
import { useEffect, useSyncExternalStore } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { getAuthMeProfile, subscribeAuthMeProfile } from '@/lib/auth/auth-me-single-flight.mjs';
import { learnerV2Enabled } from '@/lib/auth-wire-model.mjs';

export type LearnerV2State = 'pending' | 'on' | 'off';
export type LearnerV2Hint = 'on' | 'off' | null;

export const LEARNER_V2_HINT_PREFIX = 'aver:learner_v2_hint:';
const hintListeners = new Set<() => void>();

function hintStorageKey(accountId: string): string {
  return `${LEARNER_V2_HINT_PREFIX}${accountId}`;
}

function notifyHintListeners(): void {
  hintListeners.forEach((listener) => listener());
}

export function readLearnerV2Hint(accountId: string | null): LearnerV2Hint {
  if (!accountId || typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(hintStorageKey(accountId));
    if (raw === '1') return 'on';
    if (raw === '0') return 'off';
    return null;
  } catch {
    return null;
  }
}

export function writeLearnerV2Hint(accountId: string | null, value: 'on' | 'off'): void {
  if (!accountId || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(hintStorageKey(accountId), value === 'on' ? '1' : '0');
    notifyHintListeners();
  } catch {
    // Storage unavailable: treat as no hint without breaking auth/hub boot.
  }
}

export function clearLearnerV2Hints(storage?: Storage | null): void {
  if (typeof window === 'undefined' && !storage) return;
  try {
    const store = storage ?? window.localStorage;
    const keys: string[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && key.startsWith(LEARNER_V2_HINT_PREFIX)) keys.push(key);
    }
    keys.forEach((key) => store.removeItem(key));
    notifyHintListeners();
  } catch {
    // Storage unavailable: sign-out must proceed.
  }
}

function subscribeLearnerV2Hint(listener: () => void): () => void {
  hintListeners.add(listener);
  if (typeof window === 'undefined') return () => { hintListeners.delete(listener); };
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key.startsWith(LEARNER_V2_HINT_PREFIX)) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    hintListeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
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
