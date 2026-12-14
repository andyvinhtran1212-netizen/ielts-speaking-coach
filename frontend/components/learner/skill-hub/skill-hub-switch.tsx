'use client';

// Chooses the tree for /speaking, /writing/dashboard and /listening
// (LEARNERCORE-0063 FR-111). Flag off, still unknown without a remembered v2
// hint, or `?view=all`: the page as it is today, unchanged. When a signed-in
// learner has a local hint `'on'`, holds a v2 loading shell while `/auth/me`
// resolves through `sharedAuthMe` so the old page never flashes after hydrate.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import dynamic from 'next/dynamic';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { PageState } from '@/components/ui/page-state';
import { LearnerShell } from '@/components/ui/shell/learner-shell';
import { getCurrentUser } from '@/lib/auth-api';
import { sharedAuthMe } from '@/lib/auth/auth-me-single-flight.mjs';
import { useAuth } from '@/lib/auth/auth-provider';
import { learnerV2Enabled } from '@/lib/auth-wire-model.mjs';
import { SKILL_LABELS, wantsClassicView, type Skill } from '@/lib/skill-hub-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { av2FontClass } from '@/styles/av2/fonts';

import { useEffectiveLearnerV2Hint, useLearnerV2, useLocationSearch, writeLearnerV2Hint } from './use-learner-v2';

const SkillHub = dynamic(() => import('./skill-hub').then((m) => m.SkillHub), { ssr: false });

export const HUB_HINT_WAIT_MS = 4000;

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
  const { state, accountId } = useLearnerV2();
  const hydrated = useIsHydrated();
  const hint = useEffectiveLearnerV2Hint(accountId, status);
  const search = useLocationSearch();
  const forceClassic = wantsClassicView(search);
  const [timedOut, setTimedOut] = useState(false);
  const [authBlocked, setAuthBlocked] = useState(false);
  const prevAccountIdRef = useRef<string | null>(null);

  const shouldWaitInV2 = state === 'pending' && hint === 'on' && !forceClassic && (Boolean(accountId) || status === 'initial-loading');

  useEffect(() => {
    const prev = prevAccountIdRef.current;
    prevAccountIdRef.current = accountId;
    if (prev && accountId !== prev) {
      setTimedOut(false);
      setAuthBlocked(false);
    }
  }, [accountId]);

  // Intentionally omits `accountId` so initial-loading and /auth/me share one bounded 4s ceiling.
  useEffect(() => {
    if (!shouldWaitInV2 || authBlocked) return undefined;
    const timer = window.setTimeout(() => setTimedOut(true), HUB_HINT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [shouldWaitInV2, authBlocked]);

  useEffect(() => {
    if (!shouldWaitInV2 || !accountId) return undefined;
    const abort = new AbortController();
    const fallBackClassic = () => {
      if (!abort.signal.aborted) setTimedOut(true);
    };
    void (async () => {
      const ready = await whenGlobalReady(
        () => Boolean((window as { api?: { getWith?: unknown } }).api?.getWith && typeof window.getSupabase === 'function'),
        'skill hub /auth/me',
      );
      if (abort.signal.aborted) return;
      if (!ready) {
        fallBackClassic();
        return;
      }
      const sb = window.getSupabase?.() as
        | { auth?: { getSession?: () => Promise<{ data?: { session?: { access_token?: string } } }> } }
        | undefined;
      const token = (await sb?.auth?.getSession?.())?.data?.session?.access_token;
      if (abort.signal.aborted) return;
      if (!token) {
        fallBackClassic();
        return;
      }
      const record = await sharedAuthMe(
        token,
        async (signal) => {
          try {
            const profile = await getCurrentUser(signal);
            const serialized = JSON.stringify(profile);
            return {
              ok: true,
              status: 200,
              text: async () => serialized,
            } as unknown as Response;
          } catch (err) {
            const status = (err as { status?: unknown } | null)?.status;
            if (status === 401 || status === 403) {
              return {
                ok: false,
                status,
                text: async () => '',
              } as unknown as Response;
            }
            throw err;
          }
        },
        { signal: abort.signal },
      );
      if (abort.signal.aborted) return;
      // 401/403 rejections already triggered api.js/AuthProvider redirect or displacement notice:
      // keep the loading screen instead of flashing the classic page.
      if (record?.status === 401 || record?.status === 403) {
        setAuthBlocked(true);
        return;
      }
      if (!record?.ok || !record.payload || typeof record.payload !== 'object') {
        fallBackClassic();
        return;
      }
      writeLearnerV2Hint(accountId, learnerV2Enabled(record.payload) ? 'on' : 'off');
    })().catch((err) => {
      const status = (err as { status?: unknown } | null)?.status;
      if (status === 401 || status === 403) {
        if (!abort.signal.aborted) setAuthBlocked(true);
        return;
      }
      fallBackClassic();
    });
    return () => abort.abort();
  }, [shouldWaitInV2, accountId]);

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
  if (shouldWaitInV2 && (!timedOut || authBlocked)) {
    const email = user?.email ?? '';
    return (
      <div className={`av2-root ${av2FontClass}`}>
        <LearnerShell
          user={{ name: email, email, initials: '' }}
          canSwitchToAdmin={false}
        >
          <PageState kind="loading" title={`Đang mở ${SKILL_LABELS[skill]}`} />
        </LearnerShell>
      </div>
    );
  }
  return <>{children}</>;
}
