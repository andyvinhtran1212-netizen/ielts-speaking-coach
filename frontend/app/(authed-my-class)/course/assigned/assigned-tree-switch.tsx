'use client';

// Chooses the /course/assigned tree (LEARNERCORE-0063 FR-095). Flag off, the
// default for everyone, renders the legacy tree passed in (`<aver-chrome>` and
// `MyClassWorkspace`), unchanged: same DOM, same CSS, same requests. Flag on
// (`learnerV2Enabled(me)`) swaps in the new page with the learner frame, loaded
// lazily so its CSS and its request never reach the old tree. Same rule as the
// /home switch (`home-tree-switch.tsx`).
//
// The flag comes from the shared `/auth/me` profile that `aver-chrome` loads;
// until it arrives the legacy tree shows, so a missing or slow profile never
// blanks the page. When this browser remembers learner_v2 as on, the v2 loading
// frame shows instead and `useLearnerV2HintWait` reads the profile itself,
// falling back to the legacy tree after 12 s without an account, or 4 s with
// an account but no profile.
import dynamic from 'next/dynamic';
import { useEffect, type ReactNode } from 'react';

import { useLearnerV2HintWait } from '@/components/learner/skill-hub/use-learner-v2';

const loadAssigned = () => import('./assigned-v2');
// Both steps keep one <main> on the page while their chunk is on its way.
const WaitingFrame = dynamic(() => import('@/components/learner/learner-v2-waiting-frame'), {
  ssr: false,
  loading: () => <main id="main-content" aria-busy="true" />,
});
const OPENING_TITLE = 'Đang mở Bài được giao';
const AssignedV2 = dynamic(loadAssigned, {
  ssr: false,
  loading: () => <WaitingFrame title={OPENING_TITLE} />,
});

export function AssignedTreeSwitch({ children }: { children: ReactNode }) {
  const { state, accountId, waiting } = useLearnerV2HintWait(false);
  useEffect(() => {
    if (waiting) void loadAssigned();
  }, [waiting]);
  // Keyed by account: a switch between two opted-in accounts mounts a fresh
  // tree, so nothing loaded for the previous account survives.
  if (state === 'on' && accountId) return <AssignedV2 key={accountId} accountId={accountId} />;
  if (waiting) return <WaitingFrame title={OPENING_TITLE} />;
  return <>{children}</>;
}
