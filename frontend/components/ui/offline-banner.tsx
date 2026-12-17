'use client';

// PUBLICSITE-0059 FR-017 (G05-T15; TrangLoi màn 7): the strip under the top
// bar that says the network is gone. It follows the browser's `offline` and
// `online` events, and `reportFailure()` from `useConnection` lets a save that
// failed because of the network turn it on before the event fires. While
// offline it stays; it never covers the answer box (it sits in the flow) and
// wraps on a phone. When the network is back a green strip shows for 5 seconds.
import { useCallback, useEffect, useRef, useState } from 'react';

import { offlineMessage, reconnectedMessage, RECONNECT_VISIBLE_MS, type OfflineMode } from '@/lib/offline-banner-model.mjs';

import styles from './offline-banner.module.css';

export type ConnectionState = 'online' | 'offline' | 'reconnected';

/** Browser connectivity as a state; `reportFailure` is for a save that failed on the network. */
export function useConnection(): { state: ConnectionState; reportFailure: () => void } {
  const [state, setState] = useState<ConnectionState>('online');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  const goOffline = useCallback(() => {
    clear();
    setState('offline');
  }, []);

  useEffect(() => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) setState('offline');
    const onOnline = () => {
      clear();
      setState('reconnected');
      timer.current = setTimeout(() => setState('online'), RECONNECT_VISIBLE_MS);
    };
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', onOnline);
      clear();
    };
  }, [goOffline]);

  return { state, reportFailure: goOffline };
}

export type OfflineBannerProps = {
  state: ConnectionState;
  mode?: OfflineMode;
  /** Last successful save while answering (`work` and `exam` modes). */
  savedAt?: Date | number | string | null;
};

export function OfflineBanner({ state, mode = 'page', savedAt = null }: OfflineBannerProps) {
  if (state === 'online') return null;
  const view = state === 'offline' ? offlineMessage({ mode, savedAt }) : reconnectedMessage(mode);
  return (
    <div
      role="status"
      lang={view.lang}
      className={state === 'offline' ? styles.offline : styles.reconnected}
      data-connection={state}
    >
      {view.message}
    </div>
  );
}
