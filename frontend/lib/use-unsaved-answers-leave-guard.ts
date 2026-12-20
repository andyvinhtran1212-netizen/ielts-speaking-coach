'use client';

import { useEffect } from 'react';

import { registerNavigationGuard } from '@/lib/navigation-guard';

/**
 * LISTENING-UNSAVED-LEAVE-GUARD-1 (D-330): while `active` is true, closing the
 * tab, reloading or following an App Router link asks the learner to confirm,
 * because some answers have not reached the server yet. The caller owns the
 * policy (normal surface only, attempt still in progress, unsaved answers
 * remain); this hook only keeps exactly one guard registered while it holds.
 */
export function useUnsavedAnswersLeaveGuard(active: boolean) {
  useEffect(() => {
    if (!active) return undefined;
    return registerNavigationGuard((event) => {
      event.preventDefault();
      // Chrome still needs a returnValue before it shows the native prompt.
      event.returnValue = '';
    });
  }, [active]);
}
