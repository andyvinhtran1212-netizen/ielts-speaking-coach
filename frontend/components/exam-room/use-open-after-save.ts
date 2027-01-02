'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/** A box that opens much later than the press is no longer the answer to it. */
export const OPEN_AFTER_SAVE_MS = 5000;

/**
 * Remembers a press on Submit made while the last answer is being saved, and
 * opens the confirm box once that save is done. It never submits.
 *
 * The press is forgotten as soon as the learner does anything else (a key, a
 * press or focus elsewhere, another question, another tab), when the save fails
 * or something else locks the button, and after five seconds.
 */
export function useOpenAfterSave({ waiting, blocked, open, cancelKey }: {
  /** The save on its way is the reason the button is locked. */
  waiting: boolean;
  /** Anything at all keeps the box closed. */
  blocked: boolean;
  open: () => void;
  /** A change (attempt, question) forgets the press. */
  cancelKey: string;
}): () => void {
  // The key at the time of the press, or null when nothing is remembered.
  const [pressedAt, setPressedAt] = useState<string | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    if (pressedAt === null) return;
    if (waiting && pressedAt === cancelKey) return;
    setPressedAt(null);
    if (!blocked && pressedAt === cancelKey) openRef.current();
  }, [pressedAt, waiting, blocked, cancelKey]);

  const remembered = pressedAt !== null;
  useEffect(() => {
    if (!remembered) return undefined;
    const forget = () => setPressedAt(null);
    const onVisibility = () => { if (document.visibilityState === 'hidden') forget(); };
    // Pressing the button again is a new click, which is remembered again.
    document.addEventListener('keydown', forget, true);
    document.addEventListener('pointerdown', forget, true);
    document.addEventListener('focusin', forget, true);
    document.addEventListener('visibilitychange', onVisibility);
    const timer = window.setTimeout(forget, OPEN_AFTER_SAVE_MS);
    return () => {
      document.removeEventListener('keydown', forget, true);
      document.removeEventListener('pointerdown', forget, true);
      document.removeEventListener('focusin', forget, true);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearTimeout(timer);
    };
  }, [remembered]);

  return useCallback(() => setPressedAt(cancelKey), [cancelKey]);
}
