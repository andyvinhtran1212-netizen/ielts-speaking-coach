'use client';

// The year in the footer. Prerendered pages may not read the clock on the
// server, so the HTML carries the year of the last edit here and the browser
// puts its own year in when it is later. Nothing to change on 1 January.
import { useSyncExternalStore } from 'react';

const WRITTEN = 2027;
const never = () => () => {};

export function CopyrightYear() {
  return useSyncExternalStore(never, () => Math.max(WRITTEN, new Date().getFullYear()), () => WRITTEN);
}
