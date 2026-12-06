'use client';

import { useEffect, useRef, useState } from 'react';

import {
  DEFAULT_FULL_TEST_MIN_VIEWPORT_PX,
  fullTestEntryDecision,
  fullTestMinViewportPx,
  fullTestPhoneBlockedEvent,
  measureViewportWidth,
} from './full-test-device-gate.mjs';
import { whenGlobalReady } from './when-global-ready.mjs';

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
        // Invalid/zero width fails closed so pre-entry gates never stall in 'measuring'.
        setState({
          decision: attemptActive ? 'allowed' : 'blocked',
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

/**
 * PHONEGATE-0081 (plan §5.4): fire-and-forget `full_test_phone_blocked` once
 * per mount when a surface blocks full-test entry on a narrow screen.
 */
export function useReportFullTestPhoneBlocked(
  blocked: boolean,
  surface?: string,
  width?: number | null,
): void {
  const reportedRef = useRef(false);

  useEffect(() => {
    if (!blocked || !surface || reportedRef.current || typeof window === 'undefined') return undefined;

    const send = () => {
      if (reportedRef.current) return false;
      const post = (window as any).api?.post;
      if (typeof post !== 'function') return false;
      reportedRef.current = true;
      const resolvedWidth = width ?? measureViewportWidth(window);
      try {
        Promise.resolve(
          post('/api/analytics/events', fullTestPhoneBlockedEvent(surface, resolvedWidth)),
        ).catch(() => {});
      } catch {
        // Telemetry must never surface errors on a blocked screen.
      }
      return true;
    };

    if (send()) return undefined;

    const controller = new AbortController();
    void whenGlobalReady(
      () => typeof (window as any).api?.post === 'function',
      'window.api.post (phone gate analytics)',
      { timeoutMs: 3000, report: () => {}, signal: controller.signal },
    ).then((ready) => {
      if (ready && !controller.signal.aborted) send();
    });

    return () => controller.abort();
  }, [blocked, surface, width]);
}
