'use client';

import { useEffect, useSyncExternalStore } from 'react';

import { claimLearnerTabDrafts, learnerTabDraftsState, subscribeLearnerTabDrafts } from '@/lib/learner-tab-drafts.mjs';

const subscribe = (listener: () => void) => subscribeLearnerTabDrafts(listener);
const read = () => learnerTabDraftsState();
const readOnServer = () => 'waiting' as const;

/**
 * True once this tab's drafts may be read (or can never be kept). Every page of
 * the document shares one claim, so only the first page after a load waits.
 * `wanted`: an account is confirmed, so a draft can be read or written at all.
 */
export function useLearnerTabDraftsReady(wanted: boolean) {
  const state = useSyncExternalStore(subscribe, read, readOnServer);
  useEffect(() => {
    if (wanted && state === 'idle') void claimLearnerTabDrafts();
  }, [wanted, state]);
  return state === 'settled';
}
