'use client';

// Chooses between the legacy SachBaiTap tree (default, flag off, or `?view=all`)
// and the v2 LearnerFrame shell (`learner_v2` on, loaded lazily).
// `(authed-listening-player)` renders no `<aver-chrome>`, so on a direct open
// this switch seeds `/auth/me` via the shared `api.js` single-flight transport
// while gating UI before mounting a runner so slow profiles never unmount an
// active attempt or audio playback mid-flight.
import dynamic from 'next/dynamic';
import { useEffect, useState, type ReactNode } from 'react';

import { useLearnerV2, useLocationSearch } from '@/components/learner/skill-hub/use-learner-v2';
import { getCurrentUser } from '@/lib/auth-api';
import { sharedAuthMe } from '@/lib/auth/auth-me-single-flight.mjs';
import { wantsClassicView } from '@/lib/skill-hub-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import type { ExerciseBookV2Props } from './exercise-book-v2';

const ExerciseBookV2 = dynamic(
  () => import('./exercise-book-v2').then((m) => m.ExerciseBookV2),
  { ssr: false },
);

export type ExerciseBookV2SwitchProps = ExerciseBookV2Props & {
  children: ReactNode;
};

type LatchedTree = { accountId: string; tree: 'v2' | 'classic' };

export function ExerciseBookV2Switch({ children, ...rest }: ExerciseBookV2SwitchProps) {
  const { state, accountId } = useLearnerV2();
  const search = useLocationSearch();
  const forceClassic = wantsClassicView(search);
  const [latched, setLatched] = useState<LatchedTree | null>(null);

  const activeLatch = !forceClassic && accountId && latched?.accountId === accountId
    ? latched.tree
    : null;
  const resolvedTree: 'v2' | 'classic' | 'pending' = forceClassic
    ? 'classic'
    : activeLatch
      ?? (state === 'pending' ? 'pending' : state === 'on' && accountId ? 'v2' : 'classic');

  useEffect(() => {
    if (forceClassic || !accountId || activeLatch) return;
    if (state === 'on' || state === 'off') {
      setLatched({ accountId, tree: state === 'on' ? 'v2' : 'classic' });
    }
  }, [forceClassic, accountId, activeLatch, state]);

  useEffect(() => {
    if (forceClassic || state !== 'pending' || !accountId || activeLatch) return undefined;
    const abort = new AbortController();
    const fallBackClassic = () => {
      if (!abort.signal.aborted) setLatched({ accountId, tree: 'classic' });
    };
    void (async () => {
      const ready = await whenGlobalReady(
        () => Boolean((window as { api?: { getWith?: unknown } }).api?.getWith && typeof window.getSupabase === 'function'),
        'exercise book /auth/me',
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
      // 401/403 rejections already triggered api.js/AuthProvider redirect or displacement notice:
      // keep the runner gated instead of falling back to classic.
      if (record?.status === 401 || record?.status === 403) return;
      if (!record?.ok) fallBackClassic();
    })().catch((err) => {
      const status = (err as { status?: unknown } | null)?.status;
      if (status === 401 || status === 403) return;
      fallBackClassic();
    });
    return () => abort.abort();
  }, [forceClassic, state, accountId, activeLatch]);

  if (resolvedTree === 'pending') {
    return (
      <main className="av2-root" role="status" aria-busy="true" data-testid="exercise-book-switch-loading">
        Đang tải…
      </main>
    );
  }
  if (resolvedTree === 'v2') {
    return <ExerciseBookV2 {...rest} />;
  }
  return <>{children}</>;
}
