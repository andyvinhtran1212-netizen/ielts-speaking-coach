'use client';

// Chooses the tree for /speaking, /writing/dashboard and /listening
// (LEARNERCORE-0063 FR-111). Flag off, still unknown without a remembered v2
// hint, or `?view=all`: the page as it is today, unchanged. When a signed-in
// learner has a local hint `'on'`, holds a v2 loading shell while `/auth/me`
// resolves through `sharedAuthMe` so the old page never flashes after hydrate.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import dynamic from 'next/dynamic';
import { useSyncExternalStore, type ReactNode } from 'react';

import { PageState } from '@/components/ui/page-state';
import { LearnerShell } from '@/components/ui/shell/learner-shell';
import { useAuth } from '@/lib/auth/auth-provider';
import { SKILL_LABELS, wantsClassicView, type Skill } from '@/lib/skill-hub-model.mjs';
import { useAiCredits } from '@/lib/use-ai-credits';
import { av2FontClass } from '@/styles/av2/fonts';

import { LEARNER_V2_HINT_WAIT_MS, useLearnerV2HintWait, useLocationSearch } from './use-learner-v2';

const SkillHub = dynamic(() => import('./skill-hub').then((m) => m.SkillHub), { ssr: false });

export const HUB_HINT_WAIT_MS = LEARNER_V2_HINT_WAIT_MS;

const emptySubscribe = () => () => {};

function useIsHydrated(): boolean {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
}

export function SkillHubSwitch({ skill, children }: { skill: Skill; children: ReactNode }) {
  const { status, user } = useAuth();
  const hydrated = useIsHydrated();
  const search = useLocationSearch();
  const forceClassic = wantsClassicView(search);
  const { state, accountId, waiting } = useLearnerV2HintWait(forceClassic);
  const credits = useAiCredits(waiting ? accountId : null);

  if (state === 'on' && accountId && !forceClassic) {
    return <SkillHub skill={skill} accountId={accountId} />;
  }
  // Withhold classic children during SSR and the initial hydration pass while auth is
  // `initial-loading`, so browser-only hint / `?view=all` checks never paint or mount classic first.
  if (!hydrated && status === 'initial-loading') {
    return (
      <div className={`av2-root ${av2FontClass}`}>
        <main id="main-content" tabIndex={-1} style={{ maxWidth: 960, margin: '0 auto', padding: '2rem 1.25rem' }}>
          <PageState kind="loading" title={`Đang mở ${SKILL_LABELS[skill]}`} />
        </main>
      </div>
    );
  }
  if (waiting) {
    const email = user?.email ?? '';
    return (
      <div className={`av2-root ${av2FontClass}`}>
        <LearnerShell
          user={{ name: email, email, initials: '' }}
          canSwitchToAdmin={false}
          credits={credits}
        >
          <PageState kind="loading" title={`Đang mở ${SKILL_LABELS[skill]}`} />
        </LearnerShell>
      </div>
    );
  }
  return <>{children}</>;
}
