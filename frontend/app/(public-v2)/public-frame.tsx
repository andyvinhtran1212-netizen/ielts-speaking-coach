'use client';

// Page frame of `(public-v2)` public legal/about/contact pages (`K-D52-S063` / `D-052`):
// PublicShell for guests, LearnerShell for a signed-in learner.
//
// Follows `app/(public-library)/library-frame.tsx`: the server renders PublicShell
// with no cookie read so these public routes stay static; after hydration AuthProvider
// reads the browser session (no activation gate) and swaps to LearnerShell with name
// and role switches confirmed by `/auth/me` (`noRedirect: true`).
import { useEffect, useState, type ReactNode } from 'react';

import { learnerInitials } from '@/app/(public-library)/library-frame';
import { ContactDraftProvider } from '@/components/contact/contact-form';
import type { LearnerUser } from '@/components/ui/shell/account-menu';
import { LearnerShell } from '@/components/ui/shell/learner-shell';
import { PublicShell } from '@/components/ui/shell/public-shell';
import { getCurrentUser } from '@/lib/auth-api';
import { AuthProvider, useAuth } from '@/lib/auth/auth-provider';

type Profile = { accountId: string; displayName: string | null; isAdmin: boolean; isInstructor: boolean; expired?: boolean };

function Frame({ children }: { children: ReactNode }) {
  const { status, user } = useAuth();
  const [profile, setProfile] = useState<Profile | null>(null);
  const accountId = status === 'signed-in' ? user?.id ?? null : null;

  useEffect(() => {
    if (!accountId) return undefined;
    const abort = new AbortController();
    // noRedirect: an expired session (401) must leave a visitor reading public
    // legal/about/contact pages in the guest shell rather than bouncing to /login.
    getCurrentUser(abort.signal, { noRedirect: true }).then(
      (me) => {
        if (abort.signal.aborted || me.id !== accountId) return;
        setProfile({
          accountId,
          displayName: me.display_name,
          isAdmin: me.role === 'admin',
          isInstructor: me.role === 'instructor' || me.role === 'admin',
        });
      },
      (error) => {
        if (abort.signal.aborted) return;
        if ((error as { status?: number } | null)?.status === 401) {
          setProfile({ accountId, displayName: null, isAdmin: false, isInstructor: false, expired: true });
          return;
        }
        (window as any).aver?.reportError?.('public-v2 frame: /auth/me failed', {
          type: 'public_v2_frame_profile_failed',
          detail: error instanceof Error ? error.message : String(error ?? ''),
        });
        setProfile({ accountId, displayName: null, isAdmin: false, isInstructor: false });
      },
    );
    return () => abort.abort();
  }, [accountId]);

  const own = accountId && profile?.accountId === accountId ? profile : null;
  if (!accountId || !user || own?.expired) return <PublicShell>{children}</PublicShell>;

  const email = user.email ?? '';
  const name = own?.displayName?.trim() || email;
  const learner: LearnerUser = { name, email, initials: learnerInitials(own?.displayName ?? null, email) };
  return (
    <LearnerShell user={learner} canSwitchToAdmin={own?.isAdmin ?? false} canSwitchToInstructor={own?.isInstructor ?? false}>
      {children}
    </LearnerShell>
  );
}

export function PublicV2Frame({ children }: { children: ReactNode }) {
  return (
    <ContactDraftProvider>
      <AuthProvider>
        <Frame>{children}</Frame>
      </AuthProvider>
    </ContactDraftProvider>
  );
}
