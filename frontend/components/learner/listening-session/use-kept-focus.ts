import { useEffect, useRef, type RefObject } from 'react';

/**
 * A button that sends something is disabled or replaced while the server
 * answers, and the keyboard focus is lost with it. When `outcome` changes and
 * nothing holds the focus any more, it goes to `target`: the message, or the
 * first button inside.
 */
export function useKeptFocus<T extends HTMLElement>(outcome: string, into: 'message' | 'button'): RefObject<T | null> {
  const target = useRef<T>(null);
  const seen = useRef(outcome);
  useEffect(() => {
    if (seen.current === outcome) return;
    seen.current = outcome;
    if (!outcome) return;
    const active = document.activeElement;
    if (active && active !== document.body && !active.matches(':disabled')) return;
    if (into === 'message') target.current?.focus();
    // The verdict above the button must stay in view.
    else target.current?.querySelector<HTMLElement>('button:not(:disabled), a[href]')?.focus({ preventScroll: true });
  }, [into, outcome]);
  return target;
}
