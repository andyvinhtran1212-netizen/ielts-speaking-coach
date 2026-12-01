'use client';

// PUBLICSITE-0059 FR-018 (G05-T15): claims the transport's `aver:session-expired`
// announcement, runs the drafts pages registered, then opens the dialog. Not
// mounted → the transport falls back to its plain redirect to /login.
import { useEffect, useState } from 'react';

import { SessionExpiredDialog } from '@/components/ui/session-expired-dialog';
import { isEnglishExamPath, loginUrlFor, runDraftSavers, SESSION_EXPIRED_EVENT } from '@/lib/session-expired-model.mjs';

export function SessionExpiredGate() {
  const [target, setTarget] = useState<{ href: string; english: boolean } | null>(null);
  useEffect(() => {
    const onExpired = (event: Event) => {
      event.preventDefault(); // claimed: the transport must not redirect
      const { pathname, search } = window.location;
      void runDraftSavers().then(() => {
        setTarget({ href: loginUrlFor(pathname, search), english: isEnglishExamPath(pathname) });
      });
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);
  return target ? <SessionExpiredDialog english={target.english} loginHref={target.href} /> : null;
}
