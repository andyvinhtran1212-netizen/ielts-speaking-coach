'use client';

// Before a topic starts again: is there an unfinished run of it? (item 1318)
// The look is an extra: anything but a clear answer means "start as before".
import { useCallback, useEffect, useRef, useState } from 'react';

import { unfinishedRuns } from '@/lib/speaking-unfinished.mjs';

import type { PracticeMode } from './practice-choices';
import { speakingApiReady } from './use-speaking-start';

export type TopicChoice = { mode: PracticeMode; part: number; topic: string };
export type UnfinishedRun = { id: string; started_at?: string };

const LOOK_MS = 2000;

async function look(choice: TopicChoice, abort: AbortController): Promise<UnfinishedRun[]> {
  if (!await speakingApiReady() || abort.signal.aborted) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return unfinishedRuns(await Promise.race([
      window.api.getWith<unknown>(
        `/sessions?status=in_progress&part=${choice.part}&limit=50`,
        undefined,
        { signal: abort.signal, noRedirect: true },
      ),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), LOOK_MS); }),
    ]), choice);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** `scope`: what the answer belongs to; when it changes, a look still running is dropped. */
export function useUnfinishedRun(scope: string) {
  const current = useRef<AbortController | null>(null);
  const [looking, setLooking] = useState(false);

  useEffect(() => () => {
    current.current?.abort();
    current.current = null;
    setLooking(false);
  }, [scope]);

  /** The unfinished runs, or null when the learner has moved on or a look is already running. */
  const find = useCallback(async (choice: TopicChoice): Promise<UnfinishedRun[] | null> => {
    if (current.current) return null;
    const mine = new AbortController();
    current.current = mine;
    setLooking(true);
    const runs = await look(choice, mine);
    if (current.current !== mine) return null;
    current.current = null;
    mine.abort(); // A reply later than the limit is of no use.
    setLooking(false);
    return runs;
  }, []);

  return { looking, find };
}
