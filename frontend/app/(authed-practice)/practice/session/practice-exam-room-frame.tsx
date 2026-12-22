'use client';

// EXAMSPEAK-0072 FR-001, FR-011 (G08-T18): the focus bar around the Speaking
// page. practice-page-shell.tsx loads this file with React.lazy only when the
// `speaking` flag is on, so the flag-off page loads the same assets as before
// (UIBASE-0056 FR-003). The (authed-practice) layout is legacy and loads none
// of the "Bản in" styles, so this chunk brings tokens.css, base.css and the
// fonts. `.av2-root` (and with it base.css) goes only on the room's own parts,
// the mic and recording slots; the legacy page body is never inside it, so its
// h2, links and buttons keep their own classes. The bar needs no `.av2-root`:
// FocusShell's module CSS draws it, and the root below gives it the fonts.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import type { CSSProperties } from 'react';
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';

import { FullTestNarrowNotice } from '@/components/exam-room/full-test-narrow-notice';
import { FocusShell, FocusStatus, FocusTimer } from '@/components/ui/shell/focus-shell';
import { speakingRoomStrings, type SpeakingRoomMode } from '@/lib/exam-room/strings-speaking.mjs';
import { useFullTestGate } from '@/lib/use-full-test-gate';
import { av2FontClass } from '@/styles/av2/fonts';

import { callApp, elapsedClock } from './practice-exam-room';
import styles from './practice-exam-room.module.css';
import { SpeakingRoomDialogs, dialogKind, useSpeakingLinkGuard } from './speaking-room-dialogs';
import { SpeakingTabNotice, speakingAttemptKey, useSpeakingTabGuard } from './speaking-tab-guard';

function useElapsed(running: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!running) return undefined;
    const started = Date.now() - seconds * 1000;
    const id = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(id);
    // Resume from where it stopped; `seconds` is read once per start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);
  return seconds;
}

/**
 * UIBASE-0056 FR-009: the focus bar has no site navigation or account button
 * above it. page.tsx renders `<aver-chrome>` for the flag-off page; the room
 * hides it while shown and gives it back after (the same as the Reading and
 * Quick Check rooms). Inline `display` because the design sheet sets
 * `aver-chrome { display: block }`, which outranks the `hidden` attribute.
 */
function useHideSiteChrome() {
  useLayoutEffect(() => {
    const hidden = Array.from(document.querySelectorAll<HTMLElement>('aver-chrome'))
      .filter((element) => element.style.display !== 'none')
      .map((element) => ({ element, display: element.style.display }));
    hidden.forEach(({ element }) => { element.style.display = 'none'; });
    return () => { hidden.forEach(({ element, display }) => { element.style.display = display; }); };
  }, []);
}

// tokens.css declares the font stacks on `.av2-root` only; the room root sets
// the same two stacks, so FocusShell finds them without base.css on the body.
const FONT_STACKS = {
  '--av2-font-serif': 'var(--av2-ff-serif), Georgia, serif',
  '--av2-font-sans': 'var(--av2-ff-sans), system-ui, sans-serif',
} as CSSProperties;

export function PracticeExamRoom({
  view,
  activeState,
  mode,
  returnHref,
  children,
}: {
  view: any;
  activeState: string;
  mode: SpeakingRoomMode;
  returnHref: string;
  children: ReactNode;
}) {
  useHideSiteChrome();
  const strings = speakingRoomStrings(mode);
  const elapsed = useElapsed(!['loading', 'error', 'completion', 'test-results'].includes(activeState));
  const title = typeof view.frame?.contextLabel === 'string' && view.frame.contextLabel ? view.frame.contextLabel : 'Speaking';
  // practice.js writes "Part 1 · <topic>"; with no topic it leaves "Part 1 · ",
  // which the bar would print as "Speaking · Part 1 ·".
  const info = view.header?.visible && view.header.info ? String(view.header.info).replace(/\s*·\s*$/, '').trim() : '';
  const detail = info || undefined;
  const progress = view.header?.visible && view.header.progress ? String(view.header.progress) : '';
  // FR-007: "‹ Thoát" with unsent recordings says so; the exam bar always asks,
  // so its words depend on what was unsent when the box opened.
  const [unsentAtOpen, setUnsentAtOpen] = useState(mode !== 'test');
  const unsentCopy = { title: strings.leaveTitle, body: strings.leaveBody, stayLabel: strings.leaveStay, leaveLabel: strings.leaveGo };
  useSpeakingLinkGuard(true);
  // R149 "Hai tab cùng phiên": one writing tab per session (EXAMROOM-0066 FR-017).
  const tab = useSpeakingTabGuard(speakingAttemptKey());
  const fullTestGate = useFullTestGate({ attemptActive: true });
  const showFullTestNarrowNotice = mode === 'test'
    && !['loading', 'error', 'completion', 'test-results'].includes(activeState)
    && fullTestGate.narrowDuringAttempt;
  return (
    <div className={av2FontClass} style={FONT_STACKS} data-speaking-room-root="">
      <FocusShell
        mode={mode === 'test' ? 'exam' : 'practice'}
        // Speaking has no server timer (open question 3): never say it keeps running.
        leaveCopy={mode === 'test'
          ? (unsentAtOpen ? { ...unsentCopy, lead: undefined } : { lead: undefined })
          : unsentCopy}
        onLeaveOpen={() => {
          // The bar draws its own leave box: the Part 2 "stop early?" box closes
          // first, the "Nói tiếp" way, so two boxes never stack.
          callApp('confirmP2EarlyStop', false);
          setUnsentAtOpen(callApp('hasUnsavedWork') === true);
        }}
        // The learner chose to drop the unsent takes; the bar navigates itself.
        onLeave={() => { callApp('confirmLeave', true); }}
        title={title}
        detail={detail}
        exitHref={returnHref}
        hasUnsavedWork={() => callApp('hasUnsavedWork') === true}
        right={(
          <>
            {progress ? <FocusStatus>{progress}</FocusStatus> : null}
            <FocusTimer label={strings.elapsed} value={elapsedClock(elapsed)} />
          </>
        )}
      >
        <SpeakingTabNotice
          state={tab.state}
          refused={tab.refused}
          strings={strings}
          lang={mode === 'test' ? 'en' : 'vi'}
          onTakeover={() => { tab.takeover(); }}
          onReload={() => { tab.reload(); }}
        />
        {showFullTestNarrowNotice ? <FullTestNarrowNotice open minWidth={fullTestGate.minViewportPx} /> : null}
        <div className={`flex-1 flex flex-col ${styles.body}`} data-exam-room-speaking>{children}</div>
      </FocusShell>
      {/* The boxes are dialogs on the top layer; they sit outside the body, inside the room's fonts. */}
      <div className="av2-root">
        <SpeakingRoomDialogs kind={dialogKind(view.dialog?.kind)} unsent={Number(view.dialog?.unsent) || 0} mode={mode} />
      </div>
    </div>
  );
}
