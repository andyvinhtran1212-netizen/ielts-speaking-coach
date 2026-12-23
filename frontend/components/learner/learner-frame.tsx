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

import { LearnerShell } from '@/components/ui/shell/learner-shell';
import type { LearnerUser } from '@/components/ui/shell/account-menu';
import { NotificationBell } from '@/components/notifications/notification-bell';
import { OverdueBadge } from '@/components/notifications/overdue-badge';
import { learnerInitials } from '@/app/(public-library)/library-frame';
import { getCurrentUser, type AuthMeWire } from '@/lib/auth-api';
import { getAuthMeProfile } from '@/lib/auth/auth-me-single-flight.mjs';
import { useAuth } from '@/lib/auth/auth-provider';
import { normalizeAuthMe } from '@/lib/auth-wire-model.mjs';
import { useNotificationsSummary } from '@/lib/notifications-client';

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

export function LearnerFrame({ children }: { children: ReactNode }) {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  const [read, setRead] = useState<Read | null>(null);
  const { state: notifState, refresh: refreshNotifications } = useNotificationsSummary(accountId);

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
    const resolveUser = async (): Promise<AuthMeWire> => {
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
    resolveUser().then(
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
      },
    );
    return () => abort.abort();
  }, [accountId]);

  const own: LearnerMe = accountId && read?.accountId === accountId ? read.result : { status: 'loading', me: null };
  const email = user?.email ?? '';
  const displayName = own.me?.display_name?.trim() || null;
  const learner: LearnerUser = {
    name: displayName || email,
    email,
    initials: learnerInitials(displayName, email),
  };
  const overdueCount = notifState.status === 'ready' && !notifState.error ? notifState.summary.overdue : null;
  const overdueSlot = typeof overdueCount === 'number' && overdueCount > 0
    ? <OverdueBadge count={overdueCount} />
    : undefined;
  const notificationsSlot = notifState.status === 'ready' && notifState.summary.enabled
    ? (
        <NotificationBell
          summary={notifState.summary}
          hasError={notifState.error}
          onRefresh={refreshNotifications}
        />
      )
    : undefined;
  return (
    <LearnerMeContext.Provider value={own}>
      <LearnerShell
        user={learner}
        canSwitchToAdmin={own.me?.role === 'admin'}
        canSwitchToInstructor={own.me?.role === 'instructor' || own.me?.role === 'admin'}
        overdueSlot={overdueSlot}
        notificationsSlot={notificationsSlot}
      >
        {children}
      </LearnerShell>
    </LearnerMeContext.Provider>
  );
}
