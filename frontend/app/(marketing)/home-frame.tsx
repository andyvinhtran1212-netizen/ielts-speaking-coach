'use client';

// Page frame of the public home page (PUBLICSITE-0059 FR-004, TrangChuCongKhai
// màn 3). The server always renders the guest bar, so `/` stays a static page
// with no cookie read. After hydration AuthProvider reads the browser session;
// a signed-in visitor keeps the whole page and only the right of the top bar
// changes (account button + "Vào học"), and the two hero entries drop to
// secondary buttons: one primary button per screen. No redirect, no activation
// gate: a classmate without an online course also lands here.
import { createContext, useContext, type ReactNode } from 'react';

import { learnerInitials } from '@/app/(public-library)/library-frame';
import { AccountMenu, type LearnerUser } from '@/components/ui/shell/account-menu';
import { LearnerPanelProvider } from '@/components/ui/shell/learner-panel';
import { PublicShell } from '@/components/ui/shell/public-shell';
import { AuthProvider, useAuth } from '@/lib/auth/auth-provider';
import type { SiteOperator } from '@/lib/site-info-model.mjs';

const SignedInContext = createContext(false);

/** True once the browser session says a learner is signed in (never on the server). */
export function useHomeSignedIn(): boolean {
  return useContext(SignedInContext);
}

function Frame({
  operator,
  operatorSlot,
  children,
}: {
  operator?: SiteOperator | null;
  operatorSlot?: ReactNode;
  children: ReactNode;
}) {
  const { status, user } = useAuth();
  if (status !== 'signed-in' || !user) {
    return (
      <SignedInContext.Provider value={false}>
        <PublicShell operator={operator} operatorSlot={operatorSlot}>{children}</PublicShell>
      </SignedInContext.Provider>
    );
  }

  // No profile read here: the home page is where every sign-out lands, and a
  // stale persisted token must never reach the profile endpoint from it
  // (auth-sign-out-state.test.mjs). The account button therefore carries the
  // email, with no role switch; the switches are one click away in /home.
  const email = user.email ?? '';
  const learner: LearnerUser = { name: email, email, initials: learnerInitials(null, email) };
  return (
    <SignedInContext.Provider value>
      <PublicShell
        operator={operator}
        operatorSlot={operatorSlot}
        account={(
          <LearnerPanelProvider>
            <AccountMenu user={learner} canSwitchToAdmin={false} canSwitchToInstructor={false} />
          </LearnerPanelProvider>
        )}
      >
        {children}
      </PublicShell>
    </SignedInContext.Provider>
  );
}

export function HomeFrame({
  operator,
  operatorSlot,
  children,
}: {
  operator?: SiteOperator | null;
  operatorSlot?: ReactNode;
  children: ReactNode;
}) {
  return (
    <AuthProvider>
      <Frame operator={operator} operatorSlot={operatorSlot}>{children}</Frame>
    </AuthProvider>
  );
}
