'use client';

import { useEffect, useState } from 'react';

import { isSignedOutSession, SIGNED_OUT_SESSION_KEY } from '@/lib/auth/sign-out-state.mjs';

export type ErrorHomeHref = '/' | '/home';

const SUPABASE_AUTH_TOKEN_KEY = /^sb-.+-auth-token$/;

function safeSessionStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function safeLocalStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function parseJwtExpSeconds(accessToken: string): number | null {
  try {
    const payload = accessToken.split('.')[1];
    if (!payload) return null;
    const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof claims.exp === 'number' && Number.isFinite(claims.exp) && claims.exp > 0
      ? claims.exp
      : null;
  } catch {
    return null;
  }
}

function isUsableSession(
  candidate: { access_token?: unknown; expires_at?: unknown } | null | undefined,
  tabStore: Storage | null,
  { requireExplicitExpiry }: { requireExplicitExpiry: boolean },
  nowMs = Date.now(),
): boolean {
  if (!candidate || typeof candidate !== 'object') return false;
  const token = typeof candidate.access_token === 'string' && candidate.access_token.trim()
    ? candidate.access_token.trim()
    : null;
  if (!token || isSignedOutSession(token, tabStore)) return false;

  const expiresAt = typeof candidate.expires_at === 'number' && Number.isFinite(candidate.expires_at) && candidate.expires_at > 0
    ? candidate.expires_at
    : null;
  const jwtExp = parseJwtExpSeconds(token);

  if (expiresAt !== null && expiresAt * 1000 <= nowMs) return false;
  if (jwtExp !== null && jwtExp * 1000 <= nowMs) return false;
  if (requireExplicitExpiry && expiresAt === null && jwtExp === null) return false;

  return true;
}

function hasPersistedSupabaseSession(tabStore: Storage | null, store: Storage | null): boolean {
  if (!store) return false;
  try {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (!key || !SUPABASE_AUTH_TOKEN_KEY.test(key)) continue;
      const raw = store.getItem(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        if (
          isUsableSession(parsed, tabStore, { requireExplicitExpiry: true }) ||
          isUsableSession(parsed?.currentSession, tabStore, { requireExplicitExpiry: true })
        ) {
          return true;
        }
      } catch {
        // Ignore malformed storage entries and stay safe on '/'.
      }
    }
  } catch {
    return false;
  }
  return false;
}

function safeGetSupabase(): any {
  try {
    const getSb = (window as { getSupabase?: () => any }).getSupabase;
    return typeof getSb === 'function' ? getSb() : null;
  } catch {
    return null;
  }
}

/**
 * Resolves whether the current browser has an active learner session so error
 * and 404 screens route signed-in users back to `/home` instead of `/`.
 */
export async function detectSignedInSession(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const tabStore = safeSessionStorage();
  const sb = safeGetSupabase();
  if (sb?.auth?.getSession) {
    try {
      const result = await sb.auth.getSession();
      return isUsableSession(result?.data?.session ?? null, tabStore, { requireExplicitExpiry: false });
    } catch {
      return false;
    }
  }
  return hasPersistedSupabaseSession(tabStore, safeLocalStorage());
}

/** Returns `/home` once an active browser session is verified, otherwise `/`. */
export function useSessionHomeHref(): ErrorHomeHref {
  const [homeHref, setHomeHref] = useState<ErrorHomeHref>('/');

  useEffect(() => {
    let disposed = false;
    let checkSeq = 0;
    const tabStore = safeSessionStorage();

    const syncSession = () => {
      const seq = ++checkSeq;
      void detectSignedInSession().then((signedIn) => {
        if (!disposed && seq === checkSeq) setHomeHref(signedIn ? '/home' : '/');
      });
    };

    syncSession();

    const onSignedOut = () => {
      checkSeq += 1;
      if (!disposed) setHomeHref('/');
    };
    document.addEventListener('av-chrome-signed-out', onSignedOut);

    const onStorage = (event: StorageEvent) => {
      if (event.key === null || SUPABASE_AUTH_TOKEN_KEY.test(event.key) || event.key === SIGNED_OUT_SESSION_KEY) {
        syncSession();
      }
    };
    window.addEventListener('storage', onStorage);

    const sb = safeGetSupabase();
    let sub: { data?: { subscription?: { unsubscribe?: () => void } } } | undefined;
    try {
      sub = sb?.auth?.onAuthStateChange?.((_event: string, session: any) => {
        checkSeq += 1;
        if (!disposed) {
          setHomeHref(
            isUsableSession(session ?? null, tabStore, { requireExplicitExpiry: false }) ? '/home' : '/',
          );
        }
      });
    } catch {
      sub = undefined;
    }

    return () => {
      disposed = true;
      document.removeEventListener('av-chrome-signed-out', onSignedOut);
      window.removeEventListener('storage', onStorage);
      sub?.data?.subscription?.unsubscribe?.();
    };
  }, []);

  return homeHref;
}
