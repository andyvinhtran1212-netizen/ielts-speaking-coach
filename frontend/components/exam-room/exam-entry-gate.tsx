'use client';

// PHONEGATE-0081: shared entry gate wrapper for full-test exam rooms and pre-start screens.
// Holds neutral loading while viewport width is measuring on the client, shows FullTestPhoneBlock
// when a full test opens below threshold, and optionally displays non-blocking FullTestNarrowNotice
// if an active full-test attempt shrinks below threshold (FR-052).
import type { ComponentType, ReactNode } from 'react';

import { fullTestEntryDecision } from '@/lib/full-test-device-gate.mjs';
import { useFullTestGate } from '@/lib/use-full-test-gate';

import { FullTestNarrowNotice } from './full-test-narrow-notice';
import { FullTestPhoneBlock, type FullTestPhoneBlockProps } from './full-test-phone-block';

export interface ExamEntryGateProps extends Omit<FullTestPhoneBlockProps, 'minWidth' | 'viewportWidth'> {
  /** Only true for full tests; mini tests, practice, assigned_practice, and course tests must pass false (FR-053). */
  enabled: boolean;
  /** True once an attempt/sitting has already started or is being resumed (FR-052 / Q28). */
  attemptActive?: boolean;
  /** Render FullTestNarrowNotice above children when narrowDuringAttempt is true (ExamRoomShell draws its own inside .banners). */
  showNarrowNotice?: boolean;
  /** Rendered while viewport width or server sitting state is still measuring; defaults to null so auto-POST children stay unmounted. */
  loadingFallback?: ReactNode;
  /** True while an external async pre-entry check (e.g. server sitting verification) is in flight. */
  measuring?: boolean;
  /** True for embedded mock iframes so outer container viewport width decides tablet vs phone. */
  preferOuterViewport?: boolean;
  /** The page around the phone block, for a screen that has nothing around it yet: the room's own <main>. */
  blockFrame?: ComponentType<{ children: ReactNode }>;
  /** Tests only: width override matching ExamRoomShell.viewportWidth. */
  viewportWidth?: number;
  children: ReactNode;
}

export function ExamEntryGate({
  enabled,
  attemptActive = false,
  showNarrowNotice = false,
  loadingFallback = null,
  measuring = false,
  preferOuterViewport = false,
  blockFrame: BlockFrame,
  viewportWidth,
  alreadyRunning = false,
  backHref,
  backLabel,
  practiceHref,
  practiceLabel,
  viNote,
  surface,
  children,
}: ExamEntryGateProps) {
  const gate = useFullTestGate({ attemptActive, preferOuterViewport });

  if (!enabled) {
    return <>{children}</>;
  }

  const effectiveWidth = viewportWidth !== undefined ? viewportWidth : gate.width;
  const decision = attemptActive
    ? 'allowed'
    : measuring
      ? 'measuring'
      : viewportWidth !== undefined
        ? fullTestEntryDecision({ width: viewportWidth, min: gate.minViewportPx })
        : gate.decision;
  const narrowDuringAttempt = attemptActive
    && (viewportWidth !== undefined
      ? fullTestEntryDecision({ width: viewportWidth, min: gate.minViewportPx }) === 'blocked'
      : gate.narrowDuringAttempt);

  if (!attemptActive && decision === 'measuring') {
    return <>{loadingFallback}</>;
  }

  if (!attemptActive && decision === 'blocked') {
    const block = (
      <FullTestPhoneBlock
        minWidth={gate.minViewportPx}
        alreadyRunning={alreadyRunning}
        backHref={backHref}
        backLabel={backLabel}
        practiceHref={practiceHref}
        practiceLabel={practiceLabel}
        viNote={viNote}
        surface={surface}
        viewportWidth={effectiveWidth}
      />
    );
    return BlockFrame ? <BlockFrame>{block}</BlockFrame> : block;
  }

  return (
    <>
      {showNarrowNotice && narrowDuringAttempt ? <FullTestNarrowNotice open minWidth={gate.minViewportPx} /> : null}
      {children}
    </>
  );
}
