'use client';

// EXAMROOM-0066 FR-017: while the one-tab guard is still deciding, this tab has not
// lost the write right to anyone. The room keeps the submit locked and says nothing;
// only a wait the learner can notice gets a line of its own.
import { useEffect, useState } from 'react';

import type { TabGuardState } from './other-tab-notice';

export const GUARD_WAIT_NOTICE_MS = 3000;

/** `none`: decided. `quiet`: still deciding. `long`: deciding for more than three seconds. */
export type GuardWait = 'none' | 'quiet' | 'long';

export function useGuardWait(state: TabGuardState): GuardWait {
  const waiting = state === 'pending' || state === 'acquiring' || state === 'releasing';
  const [long, setLong] = useState(false);
  useEffect(() => {
    if (!waiting) return undefined;
    const id = window.setTimeout(() => setLong(true), GUARD_WAIT_NOTICE_MS);
    return () => { window.clearTimeout(id); setLong(false); };
  }, [waiting]);
  return !waiting ? 'none' : long ? 'long' : 'quiet';
}
