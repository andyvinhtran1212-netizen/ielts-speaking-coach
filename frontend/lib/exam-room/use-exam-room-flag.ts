'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';

import { examRoomEnabled } from '@/lib/exam-room/flags.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

const configLoaded = () => Boolean((window as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__);
const noSubscription = () => () => {};

/**
 * Whether `surface` renders the exam room, or null while the runtime config is
 * still loading. A page mounts outside SupabaseRuntimeBoundary, so it can run
 * before /js/runtime-config.js; reading the flag then would pick the old room
 * for the whole page load. Show the loading state on null.
 *
 * Decided once per mount. A config that fails, or does not arrive in 10 s,
 * counts as the flag being off.
 */
export function useExamRoomFlag(surface: string): boolean | null {
  // false on the server and while hydrating, so both render the loading state.
  const loaded = useSyncExternalStore(noSubscription, configLoaded, () => false);
  const [flag, setFlag] = useState<boolean | null>(null);
  if (loaded && flag === null) setFlag(examRoomEnabled(surface));

  useEffect(() => {
    if (flag !== null) return undefined;
    const controller = new AbortController();
    const settle = () => setFlag((current) => current ?? examRoomEnabled(surface));
    window.addEventListener('aver:runtime-config-ready', settle);
    window.addEventListener('aver:runtime-config-failed', settle);
    void whenGlobalReady(configLoaded, 'runtime config (exam room)', { signal: controller.signal })
      .then(() => { if (!controller.signal.aborted) settle(); });
    return () => {
      controller.abort();
      window.removeEventListener('aver:runtime-config-ready', settle);
      window.removeEventListener('aver:runtime-config-failed', settle);
    };
  }, [flag, surface]);

  return flag;
}
