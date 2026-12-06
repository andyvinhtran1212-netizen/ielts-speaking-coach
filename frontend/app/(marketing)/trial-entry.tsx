'use client';

// Free-trial entry of the public home page (PUBLICSITE-0059 FR-021, G05-T21).
// `useTrialEntry` reads the public config (and, for a signed-in visitor only,
// the trial status) after hydration; until then, and on any error, the view is
// 'paused' — the same HTML the server rendered. Nothing here builds /trial/*.
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { AuthStatus } from '@/lib/auth/auth-provider';
import {
  TRIAL_EXHAUSTED_LINE,
  trialDailyLimitText,
  loadTrialEntry,
  trialEntryShown,
  type TrialEntryView,
  whenApiReady,
} from '@/lib/trial-entry-model.mjs';

type TrialState = { view: TrialEntryView; config: unknown };

const PAUSED_TRIAL_STATE: TrialState = { view: 'paused', config: null };

const TrialContext = createContext<TrialState>(PAUSED_TRIAL_STATE);

export const TrialEntryProvider = TrialContext.Provider;

function viewerKeyFor(status: AuthStatus, userId: string | null, sessionGeneration = 0): string {
  if (status === 'initial-loading') return 'initial-loading';
  if (status === 'signed-in' && userId) return `signed-in:${userId}:${sessionGeneration}`;
  return `signed-out:${sessionGeneration}`;
}

/**
 * Reads the config once the browser session settles (`status !== 'initial-loading'`),
 * and the trial status only when `status === 'signed-in'` with a user id.
 * Resets synchronously to `'paused'` whenever `(status, userId, sessionGeneration)`
 * changes so stale guest, bfcache, or prior-account state never leaks across transitions.
 */
export function useTrialEntry(status: AuthStatus, userId: string | null = null, sessionGeneration = 0): TrialState {
  const viewerKey = viewerKeyFor(status, userId, sessionGeneration);
  const [snapshot, setSnapshot] = useState<{ key: string; state: TrialState } | null>(null);
  const activeControllerRef = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => {
    activeControllerRef.current?.abort();
    activeControllerRef.current = null;
  }, [status, userId, viewerKey]);
  useEffect(() => {
    if (status === 'initial-loading') {
      setSnapshot(null);
      return;
    }
    setSnapshot((prev) => (prev && prev.key === viewerKey ? prev : null));
    const controller = new AbortController();
    activeControllerRef.current = controller;
    let live = true;
    // Abort synchronously when AuthProvider receives a session switch, before React commits
    // useLayoutEffect cleanup, so an in-flight Account A request cannot emit session_displaced.
    const onSessionSwitch = () => {
      live = false;
      controller.abort();
      if (activeControllerRef.current === controller) activeControllerRef.current = null;
    };
    window.addEventListener('aver:auth-session-switch', onSessionSwitch);
    const signedIn = status === 'signed-in' && Boolean(userId);
    const runtimePending = () => status === 'signed-out'
      && Boolean((window as { __averAuthRuntimeRevalidating?: boolean }).__averAuthRuntimeRevalidating);
    if (runtimePending()) return () => {
      live = false;
      window.removeEventListener('aver:auth-session-switch', onSessionSwitch);
      controller.abort();
      if (activeControllerRef.current === controller) activeControllerRef.current = null;
    };
    const stop = whenApiReady(window as never, (api: { getWith: Function }) => {
      if (runtimePending() || controller.signal.aborted) return;
      // Microtask lets capture-phase AuthProvider recovery on aver:supabase-runtime-ready
      // mark runtimePending and transition status -> 'initial-loading' before dispatching guest fetch.
      queueMicrotask(() => {
        if (!live || controller.signal.aborted || runtimePending()) return;
        void loadTrialEntry(api, signedIn, { signal: controller.signal }).then((next) => {
          if (live && !controller.signal.aborted) setSnapshot({ key: viewerKey, state: next });
        });
      });
    });
    return () => {
      live = false;
      window.removeEventListener('aver:auth-session-switch', onSessionSwitch);
      controller.abort();
      if (activeControllerRef.current === controller) activeControllerRef.current = null;
      stop();
    };
  }, [status, userId, viewerKey]);
  if (status === 'initial-loading') return PAUSED_TRIAL_STATE;
  return snapshot && snapshot.key === viewerKey ? snapshot.state : PAUSED_TRIAL_STATE;
}

export function useTrialView(): TrialEntryView {
  return useContext(TrialContext).view;
}

/** The "số bài mỗi ngày" sentence; nothing while the entry is off or no number is readable. */
export function TrialLimitText({ className, lead }: { className?: string; lead?: string }) {
  const { view, config } = useContext(TrialContext);
  if (!trialEntryShown(view)) return null;
  const text = trialDailyLimitText(config);
  if (!text) return null;
  return <p className={className}>{lead ? `${lead} ` : ''}{text}</p>;
}

/** Site-wide budget spent today: the entry stays, this line says why it will not take a submission. */
export function TrialExhaustedLine({ className }: { className?: string }) {
  return useContext(TrialContext).view === 'site_exhausted' ? <p className={className} role="status">{TRIAL_EXHAUSTED_LINE}</p> : null;
}
