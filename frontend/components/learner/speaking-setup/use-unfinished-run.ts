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

/** One page of the learner's unfinished sessions on this topic, latest first. */
function pagePath({ part, topic }: TopicChoice, page: number): string {
  // The server matches the topic anywhere in the text and takes 200 characters;
  // a backslash would escape the next one, "_" stands for any single one.
  const search = Array.from(topic.trim().replaceAll('\\', '_')).slice(0, 200).join('');
  return `/sessions?status=in_progress&part=${part}&search=${encodeURIComponent(search)}&page=${page}&page_size=100`;
}

async function look(choice: TopicChoice, abort: AbortController): Promise<UnfinishedRun[]> {
  if (!await speakingApiReady() || abort.signal.aborted) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const found: UnfinishedRun[] = [];
  const readAll = async () => {
    for (let page = 1, last = 1; page <= last && !abort.signal.aborted; page += 1) {
      const reply = await window.api.getWith<{ sessions?: unknown; total_pages?: number } | null>(
        pagePath(choice, page), undefined, { signal: abort.signal, noRedirect: true },
      );
      found.push(...unfinishedRuns(reply?.sessions, choice));
      last = Number(reply?.total_pages) || 0;
    }
  };
  try {
    await Promise.race([
      readAll(),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, LOOK_MS); }),
    ]);
  } catch {
    // What the earlier pages named still counts.
  } finally {
    clearTimeout(timer);
  }
  return [...found];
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
