'use client';

// The new Writing page (779): tells the learner about essays this tab handed in
// without getting an answer, as the old page does. Mounted once per account,
// so leaving or switching account ends the check with nothing said.
import { useEffect, useRef, useState } from 'react';

import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import { receiptStore, reconcileSubmissions, type Reconciled } from './reconcile-submissions';
import { ReconciledNotice } from './reconciled-notice';

/** `onSettled`: the server has an essay the page may have been read without. */
export function PendingSubmissions({ accountId, onSettled }: { accountId: string; onSettled: () => void }) {
  const [reconciled, setReconciled] = useState<Reconciled | null>(null);
  const settled = useRef(onSettled);
  useEffect(() => { settled.current = onSettled; }, [onSettled]);

  useEffect(() => {
    let latest = 0;
    const check = async () => {
      const run = ++latest;
      const alive = () => run === latest;
      await whenGlobalReady(
        () => receiptStore() !== null && typeof window.api?.get === 'function',
        'WritingSubmitReceipt (trang Writing)',
      );
      const store = receiptStore();
      if (!alive() || !store || typeof window.api?.get !== 'function') return;
      const result = await reconcileSubmissions(accountId, store, alive);
      if (!alive()) return;
      setReconciled(result);
      if (result.outcome) settled.current();
    };
    void check();
    // Back from the editor can bring this page out of memory as it was before the hand-in.
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) void check(); };
    window.addEventListener('pageshow', onShow);
    return () => {
      latest += 1;
      window.removeEventListener('pageshow', onShow);
    };
  }, [accountId]);

  return reconciled ? <ReconciledNotice reconciled={reconciled} draftsHref="/writing/dashboard?tab=essays" /> : null;
}
