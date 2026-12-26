'use client';

// V2-CLASS-WORK-TAB-REFRESH-1 (item 615): a learner page left open in a tab
// reads its data again when the tab is shown, at most once a minute. The
// caller's `refresh` runs quietly: what is on screen stays until an answer
// replaces it, and stays for good when the read fails.
import { useEffect } from 'react';

import { reapplyThemeChoice } from '@/components/ui/use-theme-choice';
import { keepForBack } from '@/lib/back-cache-channel';

/** The /home class strip's rule (item 258): no second try within a minute of the last one. */
export const TAB_REFRESH_MIN_MS = 60_000;

// Per read and account. Kept outside the page, so a remount does not reset it.
const attempts = new Map<string, number>();

/** Every read counts, the first one of a page and "Thử lại" included. */
export function noteRead(key: string): void {
  attempts.set(key, Date.now());
}

// Back can bring the whole page out of the browser's cache (bfcache), and
// AuthProvider then checks the session again. A slow check takes the page down
// and mounts it again, which reads by itself; a quick one leaves it standing,
// with old data. This long after the return, a page still here reads (615 B).
const RESTORED_MS = 100;

export function useTabRefresh(key: string, refresh: () => void): void {
  useEffect(() => {
    // It reads after Back, so the browser may keep it (item 1152).
    const release = keepForBack();
    let stored = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onVisibility = () => {
      // Out of the cache the tab is "shown" too: that return is one read, below.
      if (stored || document.visibilityState !== 'visible') return;
      if (Date.now() - (attempts.get(key) ?? 0) >= TAB_REFRESH_MIN_MS) refresh();
    };
    const onHide = (event: PageTransitionEvent) => { stored = event.persisted; };
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      reapplyThemeChoice();
      stored = true;
      clearTimeout(timer);
      timer = setTimeout(() => { stored = false; refresh(); }, RESTORED_MS);
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('pageshow', onShow);
    return () => {
      release();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('pageshow', onShow);
    };
  }, [key, refresh]);
}
