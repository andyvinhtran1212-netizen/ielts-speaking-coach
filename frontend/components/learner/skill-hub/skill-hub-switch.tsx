'use client';

// Chooses the tree for /speaking, /writing/dashboard and /listening
// (LEARNERCORE-0063 FR-111). Flag off, still unknown without a remembered v2
// hint, or an address no v2 screen serves yet: the page as it is today,
// unchanged. `skillScreen` reads the address. When a signed-in
// learner has a local hint `'on'`, the v2 screen opens while `/auth/me` is still
// being read; before the account is known a v2 loading shell is held, so the old
// page never flashes after hydrate.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import dynamic from 'next/dynamic';
import { useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';

import { EarlyTreeBoundary } from '@/components/learner/early-tree-boundary';
import { PageState } from '@/components/ui/page-state';
import { LearnerShell } from '@/components/ui/shell/learner-shell';
import { useAuth } from '@/lib/auth/auth-provider';
import { SKILL_LABELS, skillScreen, type Skill, type SkillSubScreen } from '@/lib/skill-hub-model.mjs';
import { useAiCredits } from '@/lib/use-ai-credits';
import { av2FontClass } from '@/styles/av2/fonts';

import { LEARNER_V2_HINT_WAIT_MS, useLearnerV2HintWait } from './use-learner-v2';

const SkillHub = dynamic(() => import('./skill-hub').then((m) => m.SkillHub), { ssr: false });

type ScreenProps = { accountId: string };

/** The v2 screens that exist besides the hub. Adding one here is what turns it on. */
const SUB_SCREENS: Partial<Record<SkillSubScreen, ComponentType<ScreenProps>>> = {
  'writing-bank': dynamic(() => import('@/components/learner/practice-list/writing-bank-v2').then((m) => m.WritingBankV2), { ssr: false }),
  'speaking-full-test': dynamic<ScreenProps>(
    () => import('../speaking-setup/speaking-full-test').then((m) => m.SpeakingFullTest), { ssr: false },
  ),
  'speaking-topics': dynamic<ScreenProps>(
    () => import('../speaking-setup/speaking-topics').then((m) => m.SpeakingTopics), { ssr: false },
  ),
  'speaking-history': dynamic<ScreenProps>(
    () => import('../speaking-setup/speaking-history').then((m) => m.SpeakingHistory), { ssr: false },
  ),
  'writing-essays': dynamic(() => import('@/components/learner/writing-essays/writing-essays').then((m) => m.WritingEssays), { ssr: false }),
};
const BUILT = Object.keys(SUB_SCREENS) as SkillSubScreen[];

export const HUB_HINT_WAIT_MS = LEARNER_V2_HINT_WAIT_MS;

const emptySubscribe = () => () => {};

function useIsHydrated(): boolean {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
}

/**
 * The query the page was opened with, read again only on Back/Forward or for
 * another account. The existing page rewrites its own address (closing the
 * editor drops `compose`, opening one adds `assignment_id`); that must not swap
 * the tree under the learner. Links between screens are plain <a>.
 */
function useOpenedSearch(owner: string | null): string {
  const store = useMemo(() => {
    let opened: string | null = null;
    return {
      subscribe(listener: () => void) {
        const onPop = () => {
          opened = window.location.search;
          listener();
        };
        window.addEventListener('popstate', onPop);
        return () => window.removeEventListener('popstate', onPop);
      },
      read: () => (opened ??= window.location.search),
    };
  }, [owner]);
  return useSyncExternalStore(store.subscribe, store.read, () => '');
}

export function SkillHubSwitch({ skill, children }: { skill: Skill; children: ReactNode }) {
  const { status, user } = useAuth();
  const hydrated = useIsHydrated();
  const owner = status === 'signed-in' ? user?.id || null : null;
  const search = useOpenedSearch(owner);
  const screen = skillScreen(skill, search, BUILT);
  const forceClassic = screen === 'classic';
  const { state, accountId, waiting, early } = useLearnerV2HintWait(forceClassic, { mountEarly: true });
  const credits = useAiCredits(waiting ? accountId : null);
  const email = user?.email ?? '';
  const waitingFrame = (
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

  if ((state === 'on' || early) && accountId && !forceClassic) {
    const SubScreen = screen === 'hub' ? null : SUB_SCREENS[screen];
    if (screen === 'hub' || SubScreen) {
      return (
        <EarlyTreeBoundary key={accountId} settled={state === 'on'} fallback={waiting ? waitingFrame : children}>
          {SubScreen ? <SubScreen key={screen} accountId={accountId} /> : <SkillHub skill={skill} accountId={accountId} />}
        </EarlyTreeBoundary>
      );
    }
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
  if (waiting) return waitingFrame;
  return <>{children}</>;
}
