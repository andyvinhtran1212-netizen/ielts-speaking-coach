'use client';

import { useSyncExternalStore } from 'react';

const FINE_POINTER = '(any-pointer: fine)';
const read = () => window.matchMedia?.(FINE_POINTER)?.matches === true;
function subscribe(changed: () => void) {
  const query = window.matchMedia?.(FINE_POINTER);
  query?.addEventListener?.('change', changed);
  return () => query?.removeEventListener?.('change', changed);
}

/** A mouse or trackpad is attached, so a narrow page may be browser zoom rather than a phone (PHONEGATE-0081). */
export function useFinePointer(): boolean {
  return useSyncExternalStore(subscribe, read, () => false);
}

/** Shown with the full-test screen rule when `useFinePointer()` is true. */
export const DESKTOP_ZOOM_NOTE_VI = 'Nếu bạn đang dùng máy tính, hãy đặt thu phóng của trình duyệt về 100% hoặc mở rộng cửa sổ.';
