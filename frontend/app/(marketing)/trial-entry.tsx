'use client';

// Free-trial entry of the public home page (PUBLICSITE-0059 FR-021, G05-T21).
// `useTrialEntry` reads the public config (and, for a signed-in visitor only,
// the trial status) after hydration; until then, and on any error, the view is
// 'paused' — the same HTML the server rendered. Nothing here builds /trial/*.
import { createContext, useContext, useEffect, useState } from 'react';

import {
  TRIAL_EXHAUSTED_LINE,
  trialDailyLimitText,
  loadTrialEntry,
  trialEntryShown,
  type TrialEntryView,
  whenApiReady,
} from '@/lib/trial-entry-model.mjs';

type TrialState = { view: TrialEntryView; config: unknown };

const TrialContext = createContext<TrialState>({ view: 'paused', config: null });

export const TrialEntryProvider = TrialContext.Provider;

/** Reads the config once; the status only when `signedIn`. Waits for the browser transport; any failure keeps 'paused'. */
export function useTrialEntry(signedIn: boolean): TrialState {
  const [state, setState] = useState<TrialState>({ view: 'paused', config: null });
  useEffect(() => {
    let live = true;
    const stop = whenApiReady(window as never, (api: { getWith: Function }) => {
      void loadTrialEntry(api, signedIn).then((next) => { if (live) setState(next); });
    });
    return () => { live = false; stop(); };
  }, [signedIn]);
  return state;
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
