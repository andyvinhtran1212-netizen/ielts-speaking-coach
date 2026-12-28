import { useSyncExternalStore } from 'react';

// Same edge as the `max-width: 767px` rules of these pages.
const PHONE = '(max-width: 767px)';

const media = () => (typeof window.matchMedia === 'function' ? window.matchMedia(PHONE) : null);

function subscribe(onChange: () => void) {
  const query = media();
  query?.addEventListener('change', onChange);
  return () => query?.removeEventListener('change', onChange);
}

/** For the places where a phone needs other markup, not only other styles. */
export function usePhone(): boolean {
  return useSyncExternalStore(subscribe, () => media()?.matches ?? false, () => false);
}
