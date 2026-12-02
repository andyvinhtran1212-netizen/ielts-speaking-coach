'use client';

// PUBLICSITE-0059 FR-018 (G05-T15): claims the transport's `aver:session-expired`
// announcement, runs the drafts pages registered, then opens the dialog. Not
// mounted → the transport falls back to its plain redirect to /login.
import { useEffect, useState } from 'react';

import { SessionExpiredDialog } from '@/components/ui/session-expired-dialog';
import { isEnglishExamPath, loginUrlFor, runDraftSavers, SESSION_EXPIRED_EVENT } from '@/lib/session-expired-model.mjs';

export function SessionExpiredGate() {
  const [target, setTarget] = useState<{ href: string; english: boolean; saved: boolean } | null>(null);
  useEffect(() => {
    const onExpired = (event: Event) => {
      // iOS Safari 15.0-15.3 has no native <dialog>.showModal(): do not claim, so the
      // transport keeps its working redirect to /login.
      if (typeof HTMLDialogElement === 'undefined' || typeof HTMLDialogElement.prototype.showModal !== 'function') return;
      event.preventDefault(); // claimed: the transport must not redirect
      const { pathname, search } = window.location;
      (window as unknown as Record<string, boolean>).__averSessionExpiredOpen = true; // the transport re-announces if this gate goes away
      void runDraftSavers().then((saved) => {
        setTarget({ href: loginUrlFor(pathname, search), english: isEnglishExamPath(pathname), saved: saved > 0 });
      });
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => {
      window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
      delete (window as unknown as Record<string, boolean>).__averSessionExpiredOpen;
    };
  }, []);
  return target ? <SessionExpiredDialog english={target.english} loginHref={target.href} saved={target.saved} /> : null;
}
