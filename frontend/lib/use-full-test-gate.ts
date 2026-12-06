'use client';

import { useEffect, useState } from 'react';

import {
  DEFAULT_FULL_TEST_MIN_VIEWPORT_PX,
  fullTestEntryDecision,
  fullTestMinViewportPx,
  measureViewportWidth,
} from './full-test-device-gate.mjs';

export type FullTestGateDecision = 'measuring' | 'allowed' | 'blocked';

export interface FullTestGateState {
  decision: FullTestGateDecision;
  minViewportPx: number;
  width: number | null;
  narrowDuringAttempt: boolean;
}

/**
 * PHONEGATE-0081: measures viewport width strictly on the client so SSR never
 * guesses a screen size and callers wait for `'allowed'` before creating attempts.
 * Once `attemptActive` is true, shrinking below threshold keeps the test open and
 * sets `narrowDuringAttempt` for the non-blocking FR-052 notice.
 */
export function useFullTestGate(options?: { attemptActive?: boolean }): FullTestGateState {
  const attemptActive = options?.attemptActive === true;
  const [state, setState] = useState<FullTestGateState>(() => ({
    decision: 'measuring',
    minViewportPx: DEFAULT_FULL_TEST_MIN_VIEWPORT_PX,
    width: null,
    narrowDuringAttempt: false,
  }));

  useEffect(() => {
    const evaluate = () => {
      const minViewportPx = fullTestMinViewportPx();
      const width = measureViewportWidth(window);
      if (width === null) {
        setState({
          decision: attemptActive ? 'allowed' : 'measuring',
          minViewportPx,
          width: null,
          narrowDuringAttempt: false,
        });
        return;
      }
      const measured = fullTestEntryDecision({ width, min: minViewportPx });
      setState({
        decision: attemptActive ? 'allowed' : measured,
        minViewportPx,
        width,
        narrowDuringAttempt: attemptActive && measured === 'blocked',
      });
    };

    evaluate();
    window.addEventListener('resize', evaluate);
    window.addEventListener('orientationchange', evaluate);
    return () => {
      window.removeEventListener('resize', evaluate);
      window.removeEventListener('orientationchange', evaluate);
    };
  }, [attemptActive]);

  return state;
}
