'use client';

// V2-CLASS-WORK-TAB-REFRESH-1 (item 615): a learner page left open in a tab
// reads its data again when the tab is shown, at most once a minute. The
// caller's `refresh` runs quietly: what is on screen stays until an answer
// replaces it, and stays for good when the read fails.
import { useEffect } from 'react';

/** The /home class strip's rule (item 258): no second try within a minute of the last one. */
export const TAB_REFRESH_MIN_MS = 60_000;

// Per read and account. Kept outside the page, so a remount does not reset it.
const attempts = new Map<string, number>();

/** Every read counts, the first one of a page and "Thử lại" included. */
export function noteRead(key: string): void {
  attempts.set(key, Date.now());
}

export function useTabRefresh(key: string, refresh: () => void): void {
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - (attempts.get(key) ?? 0) >= TAB_REFRESH_MIN_MS) refresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [key, refresh]);
}
