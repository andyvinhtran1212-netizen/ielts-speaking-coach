'use client';

// LearnerShell with the signed-in learner's real data (LEARNERCORE-0063
// FR-090), for the v2 learner pages: /help, /account, /progress (G07-T17) and
// /course (G07-T15). The layout is `AuthedShell design="v2"`, so AuthProvider
// and the session gate are already there; this frame only reads `/auth/me` once
// and hands the profile to the page through `useLearnerMe()`.
//
// - Name, initials and the admin switch come from `/auth/me`, never inferred on
//   the client (UIBASE-0056 FR-003). Profile unreadable: the frame stays, with
//   the email and no admin switch (fail closed), and the failure is reported.
// - The nav section comes from the pathname through the route registry inside
//   LearnerShell (UIBASE-0056 FR-007); pages do not pass it.
// - A profile read for another account (switch in another tab) is never shown.
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

import { currentAccessToken, readSharedAuthMe } from '@/components/learner/read-shared-auth-me';
import { LearnerShell } from '@/components/ui/shell/learner-shell';
import type { LearnerUser } from '@/components/ui/shell/account-menu';
import { learnerInitials } from '@/app/(public-library)/library-frame';
import { getCurrentUser, type AuthMeWire } from '@/lib/auth-api';
import { getAuthMeProfile, subscribeAuthMeProfile } from '@/lib/auth/auth-me-single-flight.mjs';
import { useAuth } from '@/lib/auth/auth-provider';
import { normalizeAuthMe } from '@/lib/auth-wire-model.mjs';
import { useAiCredits } from '@/lib/use-ai-credits';

export type LearnerMe =
  | { status: 'loading'; me: null }
  | { status: 'ready'; me: AuthMeWire }
  | { status: 'error'; me: null };

const LearnerMeContext = createContext<LearnerMe>({ status: 'loading', me: null });

/** The `/auth/me` profile read by the frame, for the page inside it. */
export function useLearnerMe(): LearnerMe {
  return useContext(LearnerMeContext);
}

type Read = { accountId: string; result: LearnerMe };

/** Longest wait for a profile that neither answers nor fails; a late answer still replaces the error. */
export const PROFILE_WAIT_MS = 8_000;

export function LearnerFrame({ children }: { children: ReactNode }) {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  const [read, setRead] = useState<Read | null>(null);
  const credits = useAiCredits(accountId);

  useEffect(() => {
    if (!accountId) return undefined;
    // PC-J147: when a V2 switch or <aver-chrome> already resolved /auth/me for
    // this account, reuse it instead of sending a second /auth/me request.
    const sharedProfile = normalizeAuthMe(getAuthMeProfile(accountId)) as AuthMeWire | null;
    if (sharedProfile) {
      setRead({ accountId, result: { status: 'ready', me: sharedProfile } });
      return undefined;
    }
    const abort = new AbortController();
    const wait = window.setTimeout(() => setRead({ accountId, result: { status: 'error', me: null } }), PROFILE_WAIT_MS);
    let unsubscribe = () => {};
    const resolveUser = async (): Promise<AuthMeWire> => {
      const token = await currentAccessToken().catch(() => null);
      if (abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (token) {
        let sent = false;
        const record = await readSharedAuthMe(token, abort.signal, () => { sent = true; }).catch((error) => {
          // Another reader's failed request: this frame still gets its own try below.
          if (sent || abort.signal.aborted) throw error;
          return null;
        });
        const shared = record?.ok ? normalizeAuthMe(record.payload) as AuthMeWire | null : null;
        if (shared) return shared;
        if (sent) throw Object.assign(new Error('Không đọc được hồ sơ người học.'), { status: record?.status });
        return getCurrentUser(abort.signal);
      }
      const flight = (globalThis as { __averAuthMeSingleFlight?: { entry?: { promise?: Promise<unknown> } | null } })
        .__averAuthMeSingleFlight?.entry;
      if (flight?.promise) {
        await flight.promise.catch(() => null);
        if (abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const settled = normalizeAuthMe(getAuthMeProfile(accountId)) as AuthMeWire | null;
        if (settled) return settled;
      }
      return getCurrentUser(abort.signal);
    };
    resolveUser().finally(() => window.clearTimeout(wait)).then(
      (me) => {
        if (!abort.signal.aborted) setRead({ accountId, result: { status: 'ready', me } });
      },
      (error) => {
        if (abort.signal.aborted) return;
        (window as any).aver?.reportError?.('learner frame: /auth/me failed', {
          type: 'learner_frame_profile_failed',
          detail: error instanceof Error ? error.message : String(error ?? ''),
        });
        setRead({ accountId, result: { status: 'error', me: null } });
        // The switch above reads a failed profile again; use its answer when it comes.
        unsubscribe = subscribeAuthMeProfile(() => {
          const late = normalizeAuthMe(getAuthMeProfile(accountId)) as AuthMeWire | null;
          if (late) setRead({ accountId, result: { status: 'ready', me: late } });
        });
      },
    );
    return () => { window.clearTimeout(wait); unsubscribe(); abort.abort(); };
  }, [accountId]);

  const own: LearnerMe = accountId && read?.accountId === accountId ? read.result : { status: 'loading', me: null };
  const email = user?.email ?? '';
  const displayName = own.me?.display_name?.trim() || null;
  const learner: LearnerUser = {
    name: displayName || email,
    email,
    initials: learnerInitials(displayName, email),
  };
  return (
    <LearnerMeContext.Provider value={own}>
      <LearnerShell
        user={learner}
        canSwitchToAdmin={own.me?.role === 'admin'}
        canSwitchToInstructor={own.me?.role === 'instructor' || own.me?.role === 'admin'}
        credits={credits}
      >
        {children}
      </LearnerShell>
    </LearnerMeContext.Provider>
  );
}
