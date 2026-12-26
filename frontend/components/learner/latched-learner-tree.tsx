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
//   That also clears refs inside the page. A page that opens a session id from
//   the URL and must know it belonged to the previous account keeps the last
//   account in a ref ABOVE this component, passed down by context (example:
//   grammar-checkup-switch.tsx). This applies to the old tree too.
// - A link to `?view=all` must be a plain <a>: a client navigation changes the
//   query string, which never swaps a latched tree.
// - A URL with `session_id`, `essay_id`, `assignment_id` or a classic `tab` opens
//   the old tree, because most v2 pages do not read them. A page whose v2 tree
//   opens that link itself says so, and only for the params it really reads:
//     <LatchedLearnerTree handles={['session_id']} … />
//   `?view=all` always opens the old tree.
// - No profile (error, empty answer, or LEARNER_TREE_WAIT_MS) → old tree.
// - 401/403 are asked once more with the current token (it may have just been
//   refreshed). Refused again: the loading state stays, and api.js redirects or
//   shows the session notice.
//
// `v2` should be a lazy component (`next/dynamic`, `ssr: false`); give that
// `dynamic()` a `loading` too, or the page is blank while its code loads.
import { Fragment, useEffect, useState, type ReactNode } from 'react';

import { useLearnerV2, useLocationSearch } from '@/components/learner/skill-hub/use-learner-v2';
import { sharedAuthMe } from '@/lib/auth/auth-me-single-flight.mjs';
import { getBrowserJson } from '@/lib/browser-api';
import { wantsClassicView } from '@/lib/skill-hub-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

export type LearnerTree = 'pending' | 'v2' | 'classic';

/** Longest wait for a signed-in learner's profile before the old tree is used. */
export const LEARNER_TREE_WAIT_MS = 8000;

/** URL params that open the old tree unless the page's v2 tree reads them itself. */
export type HandledParam = 'session_id' | 'essay_id' | 'assignment_id' | 'tab';

function wantsOldTree(search: string, handles: readonly HandledParam[]): boolean {
  const params = new URLSearchParams(search);
  handles.forEach((name) => params.delete(name));
  return wantsClassicView(params.toString());
}

type Turn = { owner: string | null; epoch: number; tree: 'v2' | 'classic' | null };

function rejectedStatus(value: unknown): boolean {
  const status = (value as { status?: unknown } | null)?.status;
  return status === 401 || status === 403;
}

type ProfileRecord = { status: number; ok: boolean; payload: any };

/** One `/auth/me` through the shared single flight, kept raw like the chrome's so any reader can reuse it. */
function readProfileWith(token: string, signal: AbortSignal, noRedirect: boolean): Promise<ProfileRecord> {
  return sharedAuthMe(
    token,
    async (flightSignal) => {
      try {
        const raw = await getBrowserJson('/auth/me', undefined, flightSignal, { noRedirect });
        // api.js resolves to null once it has handled a 401 itself.
        if (raw === null) return { ok: false, status: 401, text: async () => '' } as unknown as Response;
        const body = JSON.stringify(raw);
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
 * The profile of `accountId`. A 401 can answer a token that was refreshed while
 * the request was out, so the first refusal is silent: the session is read again
 * and `/auth/me` is asked once more, this time with api.js showing its session
 * notice (or the 403 one) if it is refused again.
 */
async function readProfile(accountId: string, signal: AbortSignal): Promise<ProfileRecord | null> {
  const ready = await whenGlobalReady(
    () => Boolean((window as { api?: { getWith?: unknown } }).api?.getWith && typeof window.getSupabase === 'function'),
    'learner tree /auth/me',
    { signal },
  );
  if (!ready || signal.aborted) return null;
  const readSession = async () => {
    const sb = window.getSupabase?.() as
      | { auth?: { getSession?: () => Promise<{ data?: { session?: { access_token?: string; user?: { id?: string } } } }> } }
      | undefined;
    return (await sb?.auth?.getSession?.())?.data?.session;
  };
  const token = (await readSession())?.access_token;
  if (!token || signal.aborted) return null;
  const first = await readProfileWith(token, signal, true);
  if (!rejectedStatus(first) || signal.aborted) return first;
  const session = await readSession();
  // Another account signed in meanwhile: this refusal is not about it. The auth
  // provider reports the new account and the page decides again.
  if (signal.aborted || (session?.user?.id && session.user.id !== accountId)) return first;
  return readProfileWith(session?.access_token ?? token, signal, false);
}

/**
 * The tree to draw, and `accountKey`: put it as `key` on what you draw so a
 * different account never inherits the previous one's state. Prefer
 * `LatchedLearnerTree`, which does both.
 */
export function useLatchedLearnerTree(handles: readonly HandledParam[] = []): { tree: LearnerTree; accountKey: number } {
  const { state, accountId } = useLearnerV2();
  const forceClassic = wantsOldTree(useLocationSearch(), handles);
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
    readProfile(waitingFor, abort.signal).then(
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

export function LatchedLearnerTree({ v2, classic, pending = <LearnerTreePending />, handles }: {
  v2: ReactNode;
  classic: ReactNode;
  pending?: ReactNode;
  /** URL params the v2 tree reads itself; see the note at the top. */
  handles?: readonly HandledParam[];
}) {
  const { tree, accountKey } = useLatchedLearnerTree(handles);
  if (tree === 'pending') return <>{pending}</>;
  return <Fragment key={`${tree}:${accountKey}`}>{tree === 'v2' ? v2 : classic}</Fragment>;
}
