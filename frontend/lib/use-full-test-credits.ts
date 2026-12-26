'use client';

import { useEffect, useState } from 'react';

import { getBrowserJson } from '@/lib/browser-api';
import {
  FULL_TEST_CREDITS_REFRESH_EVENT,
  parseFullTestCredits,
  type FullTestCreditsState,
} from '@/lib/full-test-credits';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

/**
 * What a Speaking full test costs and what the learner has left, both from the server and
 * read again on coming back to the tab. `null` (not known) blocks nothing: the
 * server still checks credits when the test starts.
 */
export function useFullTestCredits(): FullTestCreditsState | null {
  const [state, setState] = useState<FullTestCreditsState | null>(null);
  useEffect(() => {
    let latest = 0;
    const load = async () => {
      const run = ++latest;
      let next: FullTestCreditsState | null = null;
      try {
        const ready = await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (full test credits)');
        if (ready) next = parseFullTestCredits(await getBrowserJson('/sessions/full-test-credits'));
      } catch { /* not known */ }
      if (run === latest) setState(next);
    };
    const refresh = () => { void load(); };
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    refresh();
    window.addEventListener(FULL_TEST_CREDITS_REFRESH_EVENT, refresh);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      latest += 1;
      window.removeEventListener(FULL_TEST_CREDITS_REFRESH_EVENT, refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);
  return state;
}
