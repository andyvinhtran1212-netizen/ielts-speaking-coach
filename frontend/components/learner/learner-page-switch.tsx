'use client';

// Picks the tree of a learner page that has an old and a v2 version on the
// same URL (UIBASE-0056 flip). The old tree is the default: flag off, profile
// not known yet, or `?view=all` render `children` untouched. Flag on renders
// `renderV2`, keyed by account so nothing loaded for one account survives a
// switch to another. A browser that remembers the flag as on mounts `renderV2`
// while the profile is still being read, so only pages that just read may use it.
//
// Callers pass v2 pages loaded with `next/dynamic`, so av2 CSS and v2 requests
// never reach the old tree. Only `view=all` forces the old tree: unlike the
// skill hubs, these pages have deep links (`session_id`, `sitting`, `tab`) that
// belong to the page itself.
import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { EarlyTreeBoundary } from '@/components/learner/early-tree-boundary';
import { useLearnerV2HintWait, useLocationSearch } from '@/components/learner/skill-hub/use-learner-v2';

const WaitingFrame = dynamic(
  () => import('@/components/learner/learner-v2-waiting-frame').then((m) => m.LearnerV2WaitingFrame),
  { ssr: false },
);

export function LearnerPageSwitch({ waitingTitle, renderV2, children }: {
  /** Read by screen readers while a remembered v2 account waits for its profile. */
  waitingTitle: string;
  renderV2: (accountId: string) => ReactNode;
  children: ReactNode;
}) {
  const classic = new URLSearchParams(useLocationSearch()).get('view') === 'all';
  const { state, accountId, waiting, early } = useLearnerV2HintWait(classic, { mountEarly: true });

  if ((state === 'on' || early) && accountId && !classic) {
    return (
      <EarlyTreeBoundary
        key={accountId}
        settled={state === 'on'}
        fallback={waiting ? <WaitingFrame title={waitingTitle} /> : children}
      >
        {renderV2(accountId)}
      </EarlyTreeBoundary>
    );
  }
  if (waiting) return <WaitingFrame title={waitingTitle} />;
  return <>{children}</>;
}
