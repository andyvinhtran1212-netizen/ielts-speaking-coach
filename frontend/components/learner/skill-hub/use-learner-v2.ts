'use client';

// learner_v2 for the signed-in account (LEARNERCORE-0063 FR-073), read from the
// shared `/auth/me` profile that `aver-chrome` loads. `pending` until that
// profile is known, so a caller can keep the old tree (or wait) instead of
// guessing. Mirrors `home-tree-switch.tsx` (T14).
import { useEffect, useSyncExternalStore } from 'react';

import { useAuth, type AuthStatus } from '@/lib/auth/auth-provider';
import { getAuthMeProfile, subscribeAuthMeProfile } from '@/lib/auth/auth-me-single-flight.mjs';
import { learnerV2Enabled } from '@/lib/auth-wire-model.mjs';

export type LearnerV2State = 'pending' | 'on' | 'off';
export type LearnerV2Hint = 'on' | 'off' | null;

export const LEARNER_V2_HINT_PREFIX = 'aver:learner_v2_hint:';
const SUPABASE_AUTH_TOKEN_KEY = /^sb-.+-auth-token$/;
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

export function clearForeignLearnerV2Hints(keepAccountId: string, storage?: Storage | null): void {
  if (!keepAccountId || (typeof window === 'undefined' && !storage)) return;
  try {
    const store = storage ?? window.localStorage;
    const keepKey = hintStorageKey(keepAccountId);
    const foreignKeys: string[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && key.startsWith(LEARNER_V2_HINT_PREFIX) && key !== keepKey) foreignKeys.push(key);
    }
    if (!foreignKeys.length) return;
    foreignKeys.forEach((key) => store.removeItem(key));
    notifyHintListeners();
  } catch {
    // Storage unavailable: auth must proceed.
  }
}

function readPersistedSupabaseAccountId(store: Storage): { present: boolean; accountId: string | null } {
  const found = new Set<string>();
  let tokenKeyCount = 0;
  for (let i = 0; i < store.length; i += 1) {
    const key = store.key(i);
    if (!key || !SUPABASE_AUTH_TOKEN_KEY.test(key)) continue;
    tokenKeyCount += 1;
    const raw = store.getItem(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { user?: { id?: unknown }; currentSession?: { user?: { id?: unknown } } } | null;
      const id = parsed?.user?.id ?? parsed?.currentSession?.user?.id;
      if (typeof id === 'string' && id) found.add(id);
    } catch {
      // Ignore unreadable token payloads and fall through fail-closed below.
    }
  }
  if (found.size === 1) return { present: true, accountId: [...found][0] };
  return { present: tokenKeyCount > 0, accountId: null };
}

/**
 * Resolves a saved v2 hint before `AuthProvider` finishes `initial-loading`
 * without crossing accounts: uses the persisted Supabase session user ID when
 * present, or a sole remembered hint entry when no conflicting session exists.
 */
export function readEffectiveLearnerV2Hint(accountId: string | null, status: AuthStatus): LearnerV2Hint {
  if (accountId) return readLearnerV2Hint(accountId);
  if (status !== 'initial-loading' || typeof window === 'undefined') return null;
  try {
    const store = window.localStorage;
    const supa = readPersistedSupabaseAccountId(store);
    if (supa.accountId) return readLearnerV2Hint(supa.accountId);
    if (supa.present) return null;
    const hintKeys: string[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && key.startsWith(LEARNER_V2_HINT_PREFIX)) hintKeys.push(key);
    }
    if (hintKeys.length !== 1) return null;
    const ownerId = hintKeys[0].slice(LEARNER_V2_HINT_PREFIX.length);
    return ownerId ? readLearnerV2Hint(ownerId) : null;
  } catch {
    return null;
  }
}

export function useEffectiveLearnerV2Hint(accountId: string | null, status: AuthStatus): LearnerV2Hint {
  return useSyncExternalStore<LearnerV2Hint>(
    subscribeLearnerV2Hint,
    () => readEffectiveLearnerV2Hint(accountId, status),
    () => null,
  );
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
