'use client';

// Chooses the /profile tree (LEARNERCORE-0063 FR-090), same pattern as the
// /home switch (G07-T14). Flag off — the default — renders the legacy tree
// passed in, unchanged: same DOM, same CSS, same requests. Flag on
// (`learnerV2Enabled(me)`) swaps in the new Hồ sơ, loaded lazily so its CSS and
// its requests never reach the old tree.
//
// The flag comes from the shared `/auth/me` profile. With no remembered hint
// (or a remembered 'off') the legacy tree shows until it arrives, so a missing
// or slow profile never blanks the page. When this browser remembers 'on' for
// the account, the v2 "Đang mở Hồ sơ" frame shows instead for at most 4 s
// (V2-LOAD-SETTLE-1). The new page is not mounted early like the read-only
// ones: it has a form, and a profile that says "off" would throw away the
// name being typed.
import { useEffect, type ReactNode } from 'react';

import { lazyPage } from '@/components/learner/lazy-page';
import { useLearnerV2HintWait } from '@/components/learner/skill-hub/use-learner-v2';

const loadProfile = () => import('./profile-v2').then((m) => m.default);
const ProfileV2 = lazyPage(loadProfile);
const WaitingFrame = lazyPage(() => import('@/components/learner/learner-v2-waiting-frame').then((m) => m.LearnerV2WaitingFrame));

export function ProfileTreeSwitch({ children }: { children: ReactNode }) {
  const { state, accountId, waiting } = useLearnerV2HintWait(false);

  // Fetch the page's code while the profile is still being read. A failure is
  // reported by the page itself when it mounts and tries again.
  useEffect(() => {
    if (waiting) loadProfile().catch(() => {});
  }, [waiting]);

  // Keyed by account: an account switch mounts a fresh tree.
  if (state === 'on' && accountId) return <ProfileV2 key={accountId} accountId={accountId} />;
  if (waiting) return <WaitingFrame title="Đang mở Hồ sơ" />;
  return <>{children}</>;
}
