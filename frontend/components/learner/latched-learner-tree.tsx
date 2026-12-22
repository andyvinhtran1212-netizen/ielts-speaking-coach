'use client';

// One choice between the old tree and the v2 tree, made BEFORE the learner can
// type, record or play anything, then kept until the page is left.
//
// `useLearnerV2()` starts as `pending`. A switch that draws the old tree while
// pending and swaps when `/auth/me` answers (SkillProgramSwitch, fine for a
// list) unmounts work in progress on a page with an exercise: typed text is
// lost, audio stops, a second attempt can start. Pages with an exercise use
// this file instead:
//
//   <LatchedLearnerTree v2={<MyPageV2 />} classic={children} />
//
// - Pending: neither tree is mounted, only `pending` is drawn.
// - Decided once per signed-in account. Later profile changes, a late answer, a
//   changed query string or a lost session never swap the tree. What a page
//   shows after sign-out stays the page's own job (`useAuth()`).
// - Another account signing in decides again and remounts, so nothing of the
//   previous account is carried over.
// - No profile (error, empty answer, or LEARNER_TREE_WAIT_MS) → old tree.
// - 401/403 keep the loading state: api.js already redirects or shows the
//   session notice.
//
// `v2` should be a lazy component (`next/dynamic`, `ssr: false`); give that
// `dynamic()` a `loading` too, or the page is blank while its code loads.
import { Fragment, useEffect, useState, type ReactNode } from 'react';

import { useLearnerV2, useLocationSearch } from '@/components/learner/skill-hub/use-learner-v2';
import { getCurrentUser } from '@/lib/auth-api';
import { sharedAuthMe } from '@/lib/auth/auth-me-single-flight.mjs';
import { wantsClassicView } from '@/lib/skill-hub-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

export type LearnerTree = 'pending' | 'v2' | 'classic';

/** Longest wait for a signed-in learner's profile before the old tree is used. */
export const LEARNER_TREE_WAIT_MS = 8000;

type Turn = { owner: string | null; epoch: number; tree: 'v2' | 'classic' | null };

function rejectedStatus(value: unknown): boolean {
  const status = (value as { status?: unknown } | null)?.status;
  return status === 401 || status === 403;
}

/** `/auth/me` through the shared single flight, sent by api.js so its 401/403 handling runs. */
async function readProfile(signal: AbortSignal): Promise<{ status: number; ok: boolean; payload: any } | null> {
  const ready = await whenGlobalReady(
    () => Boolean((window as { api?: { getWith?: unknown } }).api?.getWith && typeof window.getSupabase === 'function'),
    'learner tree /auth/me',
    { signal },
  );
  if (!ready || signal.aborted) return null;
  const sb = window.getSupabase?.() as
    | { auth?: { getSession?: () => Promise<{ data?: { session?: { access_token?: string } } }> } }
    | undefined;
  const token = (await sb?.auth?.getSession?.())?.data?.session?.access_token;
  if (!token || signal.aborted) return null;
  return sharedAuthMe(
    token,
    async (flightSignal) => {
      try {
        const body = JSON.stringify(await getCurrentUser(flightSignal));
        return { ok: true, status: 200, text: async () => body } as unknown as Response;
      } catch (error) {
        if (!rejectedStatus(error)) throw error;
        return { ok: false, status: (error as { status: number }).status, text: async () => '' } as unknown as Response;
      }
    },
    { signal },
  );
}

/**
 * The tree to draw, and `accountKey`: put it as `key` on what you draw so a
 * different account never inherits the previous one's state. Prefer
 * `LatchedLearnerTree`, which does both.
 */
export function useLatchedLearnerTree(): { tree: LearnerTree; accountKey: number } {
  const { state, accountId } = useLearnerV2();
  const forceClassic = wantsClassicView(useLocationSearch());
  const [stored, setStored] = useState<Turn>({ owner: null, epoch: 0, tree: null });

  // Decided while rendering, so no commit ever shows a tree that is not latched.
  let turn = stored;
  if (accountId && accountId !== turn.owner) {
    turn = { owner: accountId, epoch: turn.owner === null ? turn.epoch : turn.epoch + 1, tree: null };
  }
  if (accountId && !turn.tree && (forceClassic || state !== 'pending')) {
    turn = { ...turn, tree: !forceClassic && state === 'on' ? 'v2' : 'classic' };
  }
  if (turn !== stored) setStored(turn);

  const waitingFor = turn.tree ? null : accountId;
  useEffect(() => {
    if (!waitingFor) return undefined;
    const abort = new AbortController();
    const useClassic = () => {
      if (abort.signal.aborted) return;
      setStored((prev) => (prev.owner === waitingFor && !prev.tree ? { ...prev, tree: 'classic' } : prev));
    };
    const timer = window.setTimeout(useClassic, LEARNER_TREE_WAIT_MS);
    readProfile(abort.signal).then(
      (record) => {
        if (rejectedStatus(record)) window.clearTimeout(timer);
        // A good profile reaches `state` through the shared snapshot.
        else if (!record?.ok || record.payload?.id !== waitingFor) useClassic();
      },
      (error) => {
        if (rejectedStatus(error)) window.clearTimeout(timer);
        else useClassic();
      },
    );
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [waitingFor]);

  const undecided: LearnerTree = !forceClassic && state === 'pending' ? 'pending' : 'classic';
  return { tree: turn.tree ?? undecided, accountKey: turn.epoch };
}

/** Default loading state; also usable as the `loading` of the lazy v2 tree. */
export function LearnerTreePending({ testId = 'learner-tree-pending' }: { testId?: string }) {
  return (
    <main className="av2-root" aria-busy="true" data-testid={testId}>
      <p role="status" style={{ margin: 0, padding: 24 }}>Đang tải…</p>
    </main>
  );
}

export function LatchedLearnerTree({ v2, classic, pending = <LearnerTreePending /> }: {
  v2: ReactNode;
  classic: ReactNode;
  pending?: ReactNode;
}) {
  const { tree, accountKey } = useLatchedLearnerTree();
  if (tree === 'pending') return <>{pending}</>;
  return <Fragment key={`${tree}:${accountKey}`}>{tree === 'v2' ? v2 : classic}</Fragment>;
}
