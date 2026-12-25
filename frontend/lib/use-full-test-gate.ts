'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
  DEFAULT_FULL_TEST_MIN_VIEWPORT_PX,
  fullTestEntryDecision,
  fullTestMinViewportPx,
  fullTestPhoneBlockedEvent,
  measureViewportWidth,
} from './full-test-device-gate.mjs';
import {
  isOpenMockSection,
  MOCK_LIVE_STATUSES,
  normalizeMockExamState,
} from './mock-exam-model.mjs';
import { whenGlobalReady } from './when-global-ready.mjs';

export type FullTestGateDecision = 'measuring' | 'allowed' | 'blocked';
export type LiveMockSectionStatus = 'idle' | 'checking' | 'authorized' | 'denied';

export interface FullTestGateState {
  decision: FullTestGateDecision;
  minViewportPx: number;
  width: number | null;
  narrowDuringAttempt: boolean;
}

/**
 * Resolve the outer browser window when evaluating an embedded exam player so
 * container padding (e.g. ExamRoomShell's 16px side padding at 768-799px) does
 * not shrink the iframe viewport below the tablet threshold.
 */
export function resolveOuterViewportWindow(win: Window, preferOuterViewport: boolean): Window {
  if (!preferOuterViewport) return win;
  try {
    if (win.top && win.top !== win && typeof win.top.innerWidth === 'number' && win.top.innerWidth > 0) {
      return win.top;
    }
  } catch {
    // Cross-origin top frame: try immediate parent before falling back to self.
  }
  try {
    if (win.parent && win.parent !== win && typeof win.parent.innerWidth === 'number' && win.parent.innerWidth > 0) {
      return win.parent;
    }
  } catch {
    // Cross-origin parent frame: fall back safely to self.
  }
  return win;
}

/**
 * PHONEGATE-0081: measures viewport width strictly on the client so SSR never
 * guesses a screen size and callers wait for `'allowed'` before creating attempts.
 * Once `attemptActive` is true, shrinking below threshold keeps the test open and
 * sets `narrowDuringAttempt` for the non-blocking FR-052 notice.
 */
export function useFullTestGate(options?: {
  attemptActive?: boolean;
  preferOuterViewport?: boolean;
}): FullTestGateState {
  const attemptActive = options?.attemptActive === true;
  const preferOuterViewport = options?.preferOuterViewport === true;
  const [state, setState] = useState<FullTestGateState>(() => ({
    decision: 'measuring',
    minViewportPx: DEFAULT_FULL_TEST_MIN_VIEWPORT_PX,
    width: null,
    narrowDuringAttempt: false,
  }));

  // Before paint: measured after it, the phone notice pushed the page down one
  // frame later (V2-LOAD-SETTLE-1).
  useLayoutEffect(() => {
    const outerWindow = resolveOuterViewportWindow(window, preferOuterViewport);
    const evaluate = () => {
      const targetWindow = resolveOuterViewportWindow(window, preferOuterViewport);
      const minViewportPx = fullTestMinViewportPx();
      const width = measureViewportWidth(targetWindow);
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
    if (outerWindow !== window) {
      outerWindow.addEventListener('resize', evaluate);
      outerWindow.addEventListener('orientationchange', evaluate);
    }
    return () => {
      window.removeEventListener('resize', evaluate);
      window.removeEventListener('orientationchange', evaluate);
      if (outerWindow !== window) {
        outerWindow.removeEventListener('resize', evaluate);
        outerWindow.removeEventListener('orientationchange', evaluate);
      }
    };
  }, [attemptActive, preferOuterViewport]);

  return state;
}

/**
 * Confirm against the server sitting payload whether `sittingId` is a live mock
 * sitting whose current open section matches `{ section, paperId }` (Q28).
 */
export async function verifyServerAuthorizedMockSection(opts: {
  sittingId: string;
  section: 'reading' | 'listening';
  paperId: string | null | undefined;
  get(path: string): Promise<unknown>;
}): Promise<boolean> {
  const raw = await opts.get(`/api/mock-exams/sittings/${encodeURIComponent(opts.sittingId)}`);
  const state = normalizeMockExamState(raw, opts.sittingId);
  if (state.sitting.id !== opts.sittingId) return false;
  if (!MOCK_LIVE_STATUSES.includes(state.sitting.status)) return false;
  if (!isOpenMockSection(state)) return false;
  if (state.activeSection !== opts.section) return false;
  if (state.selfPaced && (state.selfPaced.state === 'not_started' || (state.selfPaced.startsInSeconds ?? 0) > 0)) {
    return false;
  }
  const expectedPaper = opts.section === 'reading' ? state.exam.readingTestCode : state.exam.listeningTestId;
  if (expectedPaper && opts.paperId && expectedPaper !== opts.paperId) return false;
  return true;
}

/**
 * When a full-test player is opened at narrow width with a `sitting_id`, verify
 * against the server sitting endpoint whether the mock sitting is already live and
 * admitting this section (`Q28`), distinguishing resume/continue from new entry.
 */
export function useLiveMockSectionAuthorization(opts: {
  enabled: boolean;
  sittingId: string | null | undefined;
  section: 'reading' | 'listening';
  paperId: string | null | undefined;
}): LiveMockSectionStatus {
  const { enabled, sittingId, section, paperId } = opts;
  const key = enabled && sittingId ? `${sittingId}:${section}:${paperId || ''}` : null;
  const [resolved, setResolved] = useState<{ key: string; status: 'authorized' | 'denied' } | null>(null);

  useEffect(() => {
    if (!key || !sittingId) return undefined;
    let disposed = false;

    void (async () => {
      try {
        const ready = await whenGlobalReady(
          () => typeof (window as any).api?.get === 'function' || typeof (window as any).api?.getWith === 'function',
          'window.api (mock section gate)',
        );
        if (!ready || disposed) {
          if (!disposed) setResolved({ key, status: 'denied' });
          return;
        }
        const api = (window as any).api;
        const read = (path: string) => (typeof api.get === 'function' ? api.get(path) : api.getWith(path));
        const ok = await verifyServerAuthorizedMockSection({ sittingId, section, paperId, get: read });
        if (!disposed) setResolved({ key, status: ok ? 'authorized' : 'denied' });
      } catch {
        if (!disposed) setResolved({ key, status: 'denied' });
      }
    })();

    return () => {
      disposed = true;
    };
  }, [key, sittingId, section, paperId]);

  if (!key) return 'idle';
  return resolved?.key === key ? resolved.status : 'checking';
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
