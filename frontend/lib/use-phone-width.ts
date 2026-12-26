'use client';

import { useSyncExternalStore } from 'react';

/** Same breakpoint as the room's bar (FocusShell): under 768px it has room for a short title only. */
const PHONE_MAX = 768;

function subscribe(onChange: () => void) {
  window.addEventListener('resize', onChange);
  return () => window.removeEventListener('resize', onChange);
}

export function useIsPhoneWidth(): boolean {
  return useSyncExternalStore(subscribe, () => window.innerWidth < PHONE_MAX, () => false);
}
