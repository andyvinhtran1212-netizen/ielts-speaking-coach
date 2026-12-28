'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

export type ListLoad<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'error' };

/**
 * Reads one list. A new `requestKey` (other filter, other account) shows
 * loading in the same render, so old rows are never labelled with new filters;
 * the request it replaces is aborted. `null` waits without reading.
 */
export function useListLoad<T>(
  requestKey: string | null,
  read: (signal: AbortSignal) => Promise<T>,
): { state: ListLoad<T>; retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{ key: string; state: ListLoad<T> } | null>(null);
  const readRef = useRef(read);
  readRef.current = read;
  const key = requestKey === null ? null : `${attempt}:${requestKey}`;

  useEffect(() => {
    if (key === null) return undefined;
    const controller = new AbortController();
    void (async () => {
      const ready = await whenGlobalReady(() => Boolean(window.api?.getWith), 'window.api (practice list)');
      if (controller.signal.aborted) return;
      if (!ready) {
        setSettled({ key, state: { status: 'error' } });
        return;
      }
      try {
        const data = await withDeadline(readRef.current(controller.signal));
        if (!controller.signal.aborted) setSettled({ key, state: { status: 'ready', data } });
      } catch (caught) {
        if (controller.signal.aborted) return;
        // The learner sees one fixed sentence; technical detail stays in the console.
        console.warn('[practice list] load failed', caught);
        setSettled({ key, state: { status: 'error' } });
      }
    })();
    return () => controller.abort();
  }, [key]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { state: settled && settled.key === key ? settled.state : { status: 'loading' }, retry };
}
