'use client';

// TOPBAR-CREDITS-1 (item 691): the AI grading credits shown on the learner bar,
// from `GET /api/me/credits/summary`. The shell calls no API (UIBASE-0056
// FR-016), so each frame that owns a profile reads the count here and passes it.
//
// Only `metered` gives a number, 0 included. Loading, a failed read and every
// other answer hide it: the bar never shows a made-up count. Read when a frame
// mounts, when the page path changes, and when the tab is shown again after a
// minute. A result graded without leaving the page does not refresh it yet.
import { useEffect, useSyncExternalStore } from 'react';
import { usePathname } from 'next/navigation';

import type { AiCredits } from '@/components/ui/shell/ai-credits';
import { getBrowserJson } from '@/lib/browser-api';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

const TAB_REFRESH_MIN_MS = 60_000;

// Outside the frames: moving between two of them neither blinks the number nor
// reads twice. Each entry names its account, so it is never shown to another.
let known: { accountId: string; credits: AiCredits | null } | null = null;
let flight: { accountId: string } | null = null;
let readAt = 0;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

async function fetchCredits(): Promise<AiCredits | null> {
  const ok = await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (credits)');
  if (!ok) return null;
  // A read that never answers must end, or no later read could start.
  const summary = await withDeadline(getBrowserJson('/api/me/credits/summary'));
  // "Sắp hết" needs a threshold that is not decided (D-337): never low.
  return summary?.status === 'metered' && Number.isInteger(summary.remaining)
    ? { remaining: summary.remaining as number, low: false }
    : null;
}

async function read(accountId: string): Promise<void> {
  if (flight?.accountId === accountId) return;
  const mine = { accountId };
  flight = mine;
  readAt = Date.now();
  const credits = await fetchCredits().catch(() => null);
  if (flight !== mine) return; // another account's read took over
  flight = null;
  known = { accountId, credits };
  listeners.forEach((listener) => listener());
}

export function useAiCredits(accountId: string | null): AiCredits | null {
  const path = usePathname();
  const entry = useSyncExternalStore(subscribe, () => known, () => null);

  useEffect(() => { if (accountId) void read(accountId); }, [accountId, path]);

  useEffect(() => {
    if (!accountId) return undefined;
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && Date.now() - readAt >= TAB_REFRESH_MIN_MS) void read(accountId);
    };
    // Back can bring the whole page out of the browser's cache, count included.
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) void read(accountId); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onShow);
    };
  }, [accountId]);

  return entry && entry.accountId === accountId ? entry.credits : null;
}
