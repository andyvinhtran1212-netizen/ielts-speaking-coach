'use client';

// Chooses between the legacy SachBaiTap tree (default, flag off, or `?view=all`)
// and the v2 LearnerFrame shell (`learner_v2` on, loaded lazily).
// `(authed-listening-player)` renders no `<aver-chrome>`, so on a direct open
// this switch seeds the single-flight `/auth/me` profile once.
import dynamic from 'next/dynamic';
import { useEffect, type ReactNode } from 'react';

import { useLearnerV2, useLocationSearch } from '@/components/learner/skill-hub/use-learner-v2';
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

export function ExerciseBookV2Switch({ children, ...rest }: ExerciseBookV2SwitchProps) {
  const { state, accountId } = useLearnerV2();
  const search = useLocationSearch();

  useEffect(() => {
    if (state !== 'pending' || !accountId) return undefined;
    const abort = new AbortController();
    void (async () => {
      const ready = await whenGlobalReady(
        () => Boolean((window as { api?: { base?: string } }).api?.base && typeof window.getSupabase === 'function'),
        'exercise book /auth/me',
      );
      if (!ready || abort.signal.aborted) return;
      const base = (window as { api?: { base?: string } }).api?.base;
      const sb = window.getSupabase?.() as
        | { auth?: { getSession?: () => Promise<{ data?: { session?: { access_token?: string } } }> } }
        | undefined;
      const token = (await sb?.auth?.getSession?.())?.data?.session?.access_token;
      if (!base || !token || abort.signal.aborted) return;
      await sharedAuthMe(
        token,
        (signal, requestId) =>
          fetch(`${base}/auth/me`, {
            headers: { Authorization: `Bearer ${token}`, 'X-Request-ID': requestId },
            signal,
          }),
        { signal: abort.signal },
      );
    })().catch(() => undefined);
    return () => abort.abort();
  }, [state, accountId]);

  if (state === 'on' && accountId && !wantsClassicView(search)) {
    return <ExerciseBookV2 {...rest} />;
  }
  return <>{children}</>;
}
