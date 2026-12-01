'use client';

// Free-trial entry of the public home page (PUBLICSITE-0059 FR-021, G05-T21).
// `useTrialEntry` reads the public config (and, for a signed-in visitor only,
// the trial status) after hydration; until then, and on any error, the view is
// 'paused' — the same HTML the server rendered. Nothing here builds /trial/*.
import { createContext, useContext, useEffect, useState } from 'react';

import {
  TRIAL_EXHAUSTED_LINE,
  trialDailyLimitText,
  trialEntryShown,
  trialEntryView,
  type TrialEntryView,
} from '@/lib/trial-entry-model.mjs';

type TrialState = { view: TrialEntryView; config: unknown };
type ViewerStatus = { status: number; code?: string } | null;

const TrialContext = createContext<TrialState>({ view: 'paused', config: null });

export const TrialEntryProvider = TrialContext.Provider;

type Api = { getWith: <T>(path: string, hdrs?: Record<string, string>, opts?: unknown) => Promise<T> };

function browserApi(): Api | null {
  const api = (typeof window !== 'undefined' ? (window as unknown as { api?: Api }).api : undefined);
  return api && typeof api.getWith === 'function' ? api : null;
}

/** Reads the config once; the status only when `signedIn`. Any failure keeps 'paused'. */
export function useTrialEntry(signedIn: boolean): TrialState {
  const [state, setState] = useState<TrialState>({ view: 'paused', config: null });
  useEffect(() => {
    const api = browserApi();
    if (!api) return;
    let live = true;
    const opts = { noRedirect: true };
    (async () => {
      let config: unknown = null;
      try {
        config = await api.getWith('/api/trial/public-config', undefined, opts);
      } catch {
        config = null;
      }
      let viewer: ViewerStatus = null;
      if (signedIn) {
        try {
          await api.getWith('/api/trial/status', undefined, opts);
          viewer = { status: 200 };
        } catch (error) {
          const e = error as { status?: number; code?: string; detail?: { code?: string } };
          viewer = { status: e?.status ?? 0, code: e?.code ?? e?.detail?.code };
        }
      }
      if (live) setState({ view: trialEntryView(config, viewer), config });
    })();
    return () => { live = false; };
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
