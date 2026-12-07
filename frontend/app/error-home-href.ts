'use client';

import { useEffect, useState } from 'react';

import { isSignedOutSession } from '@/lib/auth/sign-out-state.mjs';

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

function jwtExpired(accessToken: string, nowMs: number): boolean {
  try {
    const payload = accessToken.split('.')[1];
    if (!payload) return false;
    const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof claims.exp === 'number' && claims.exp > 0 && claims.exp * 1000 <= nowMs;
  } catch {
    return false;
  }
}

function isUsableSession(
  candidate: { access_token?: unknown; expires_at?: unknown; user?: unknown } | null | undefined,
  tabStore: Storage | null,
  nowMs = Date.now(),
): boolean {
  if (!candidate || typeof candidate !== 'object') return false;
  const token = typeof candidate.access_token === 'string' && candidate.access_token.trim()
    ? candidate.access_token.trim()
    : null;
  if (token) {
    if (isSignedOutSession(token, tabStore)) return false;
    if (typeof candidate.expires_at === 'number' && candidate.expires_at > 0 && candidate.expires_at * 1000 <= nowMs) {
      return false;
    }
    if (jwtExpired(token, nowMs)) return false;
    return true;
  }
  return Boolean(candidate.user);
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
        if (isUsableSession(parsed, tabStore) || isUsableSession(parsed?.currentSession, tabStore)) {
          return true;
        }
      } catch {
        // Ignore malformed storage entries.
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Resolves whether the current browser has an active learner session so error
 * and 404 screens route signed-in users back to `/home` instead of `/`.
 */
export async function detectSignedInSession(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const tabStore = safeSessionStorage();
  const getSb = (window as { getSupabase?: () => any }).getSupabase;
  const sb = typeof getSb === 'function' ? getSb() : null;
  if (sb?.auth?.getSession) {
    try {
      const result = await sb.auth.getSession();
      return isUsableSession(result?.data?.session ?? null, tabStore);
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
    const tabStore = safeSessionStorage();

    void detectSignedInSession().then((signedIn) => {
      if (!disposed && signedIn) setHomeHref('/home');
    });

    const onSignedOut = () => {
      if (!disposed) setHomeHref('/');
    };
    document.addEventListener('av-chrome-signed-out', onSignedOut);

    const getSb = (window as { getSupabase?: () => any }).getSupabase;
    const sb = typeof getSb === 'function' ? getSb() : null;
    const sub = sb?.auth?.onAuthStateChange?.((_event: string, session: any) => {
      if (!disposed) {
        setHomeHref(isUsableSession(session ?? null, tabStore) ? '/home' : '/');
      }
    });

    return () => {
      disposed = true;
      document.removeEventListener('av-chrome-signed-out', onSignedOut);
      sub?.data?.subscription?.unsubscribe?.();
    };
  }, []);

  return homeHref;
}
