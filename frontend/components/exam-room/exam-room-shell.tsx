'use client';

// EXAMROOM-0066 T002 (G08-T03): the exam room frame. It wraps FocusShell and
// never calls an API: every save, submit and reload comes from the surface
// through props (plan.md "Data and contracts").
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { blocksManualSubmit, connectionReducer, initialConnectionState } from '@/lib/exam-room/connection-state.mjs';
import { clearForeignLocalCopies, clearLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import { clearSplitRatio, pruneSplitRatios } from '@/lib/exam-room/split-ratio.mjs';
import { clockTime, submitButtonState, submitOutcomeModel } from '@/lib/exam-room/submit-guard.mjs';
import { createTabGuard } from '@/lib/exam-room/tab-guard.mjs';
import { fullTestEntryDecision } from '@/lib/full-test-device-gate.mjs';
import { registerNavigationGuard } from '@/lib/navigation-guard';
import { useFullTestGate } from '@/lib/use-full-test-gate';

type TabGuardChannel = { postMessage(m: unknown): void; close(): void; onmessage: ((e: { data: unknown }) => void) | null };

import { Button } from '../ui/button';
import { Notice } from '../ui/notice';
import { FOCUS_WORDS } from '../ui/shell/focus-copy';
import { FocusShell, FocusStatus, FocusTimer, type FocusLeaveCopy } from '../ui/shell/focus-shell';
import { AbandonDialog } from './abandon-dialog';
import { ConnectionBanner } from './connection-banner';
import styles from './exam-room.module.css';
import { useSignalToHost } from './embedded-room-signal';
import { FullTestNarrowNotice } from './full-test-narrow-notice';
import { OtherTabNotice, type TabGuardState } from './other-tab-notice';
import { QuestionNavigator } from './question-navigator';
import { SaveStatus } from './save-status';
import { SessionExpiredDialog } from './session-expired-dialog';
import { SplitPane } from './split-pane';
import { examRoomStrings } from './strings';
import { SubmitDialog } from './submit-dialog';
import { OutcomePanel, outcomeSentence, TimeUpChoice } from './time-up-panel';
import { trackExamRoomEvent } from './track';
import type { ExamRoomSaveStatus, ExamRoomShellProps } from './types';
import { useGuardWait } from './use-guard-wait';
import { useOpenAfterSave } from './use-open-after-save';

type ConnectionState = ReturnType<typeof initialConnectionState>;

const FIVE_MINUTES = 5 * 60;
const DEFAULT_WIDTH = 1280;

/** "mm:ss", or "h:mm:ss" past an hour; never negative. */
export function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${String(m).padStart(2, '0')}:${sec}`;
}

/** Answers not yet acked by the server, from the save status and the cells. */
export function unsavedCount(status: ExamRoomSaveStatus, questions: ExamRoomShellProps['questions'] = []): number {
  const fromStatus = status.state === 'retrying' || status.state === 'failed' ? status.unsaved : 0;
  const fromCells = questions.filter((q) => q.saveState).length;
  return Math.max(fromStatus, fromCells);
}

function useViewportWidth(override?: number): number {
  const [width, setWidth] = useState(override ?? DEFAULT_WIDTH);
  useEffect(() => {
    if (override != null) { setWidth(override); return undefined; }
    const read = () => setWidth(window.innerWidth || DEFAULT_WIDTH);
    read();
    window.addEventListener('resize', read);
    return () => window.removeEventListener('resize', read);
  }, [override]);
  return width;
}

function safeLocalStorage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
}

export function ExamRoomShell(props: ExamRoomShellProps) {
  const {
    mode, surface, embedded = false, embeddedNavigator = false, connectionShownInFrame = false, connectionCopy, bare = false, isFullTest = false, toolbar, notices, attemptKey, title, subtitle, timer = null, saveStatus,
    sections = [], questions = [], currentQ, onJump, onToggleFlag, flagsReady, layout, submit, exit,
    onSessionExpired, onSessionConflict, timeUpChoice, session = 'active', tabGuard, viewportWidth, ownerKey,
  } = props;
  const strings = useMemo(() => examRoomStrings(mode), [mode]);
  const track = props.track ?? trackExamRoomEvent;
  const trackRef = useRef(track);
  trackRef.current = track;
  const width = useViewportWidth(viewportWidth);
  const fullTestGate = useFullTestGate({ attemptActive: true });
  const showFullTestNarrowNotice = Boolean(
    mode === 'test'
      && isFullTest
      && !embedded
      && (viewportWidth != null
        ? fullTestEntryDecision({ width: viewportWidth, min: fullTestGate.minViewportPx }) === 'blocked'
        : fullTestGate.narrowDuringAttempt),
  );
  const lang = strings.lang === 'en' ? 'en' : 'vi';

  const unsaved = unsavedCount(saveStatus, questions);
  const unsavedRef = useRef(unsaved);
  unsavedRef.current = unsaved;
  const savingRef = useRef(false);
  savingRef.current = saveStatus.state === 'saving';
  const savedUpTo = clockTime(saveStatus.lastSavedAt);

  // ---- connection (FR-014) -------------------------------------------
  const [connection, setConnection] = useState<ConnectionState>(() => initialConnectionState(
    typeof navigator === 'undefined' || navigator.onLine !== false,
  ));
  const dispatch = useCallback((event: Parameters<typeof connectionReducer>[1]) => {
    setConnection((prev) => {
      const { state, offlineDurationS } = connectionReducer(prev, event);
      if (offlineDurationS != null) trackRef.current('exam_room_offline', { duration_s: offlineDurationS });
      return state;
    });
  }, []);
  useEffect(() => {
    const off = () => dispatch({ type: 'offline', at: Date.now() });
    // A save still on its way is not saved yet: the strip waits for its answer.
    const on = () => dispatch({ type: 'online', at: Date.now(), unsaved: Math.max(unsavedRef.current, savingRef.current ? 1 : 0) });
    window.addEventListener('offline', off);
    window.addEventListener('online', on);
    return () => { window.removeEventListener('offline', off); window.removeEventListener('online', on); };
  }, [dispatch]);
  useEffect(() => {
    if (connection.status === 'syncing' && unsaved === 0 && saveStatus.state !== 'saving') {
      dispatch({ type: 'queue-drained', at: Date.now() });
    }
  }, [connection.status, unsaved, saveStatus.state, dispatch]);
  useEffect(() => {
    if (connection.status !== 'back-online' || connection.backOnlineUntil == null) return undefined;
    const id = window.setTimeout(() => dispatch({ type: 'tick', at: Date.now() }), Math.max(0, connection.backOnlineUntil - Date.now()));
    return () => window.clearTimeout(id);
  }, [connection.status, connection.backOnlineUntil, dispatch]);

  useSignalToHost(embedded && session !== 'not_current');

  // ---- one writing tab (FR-017) ----------------------------------------
  const [guardState, setGuardState] = useState<TabGuardState>(tabGuard ? 'pending' : 'unsupported');
  const [handoverRefused, setHandoverRefused] = useState(false);
  const [otherTabUnsaved, setOtherTabUnsaved] = useState(false);
  const guardRef = useRef<ReturnType<typeof createTabGuard> | null>(null);
  const tabGuardRef = useRef(tabGuard);
  tabGuardRef.current = tabGuard;
  const exitRef = useRef(exit);
  exitRef.current = exit;
  const guardOn = Boolean(tabGuard) && !embedded;
  useEffect(() => {
    if (!guardOn) { setGuardState('unsupported'); return undefined; }
    let reported = false;
    const guard = createTabGuard({
      surface,
      attemptKey,
      flush: () => {
        const own = tabGuardRef.current?.flush;
        if (own) return own();
        return exitRef.current.flush().then((r) => ({ secured: r.unsaved === 0, unsaved: r.unsaved }));
      },
      reloadFromServer: () => tabGuardRef.current?.reloadFromServer() ?? Promise.resolve(),
      onChange: (next: TabGuardState) => {
        setGuardState(next);
        if (next !== 'writer') setHandoverRefused(false);
        if (next === 'read-only' && !reported) { reported = true; trackRef.current('exam_room_other_tab', { surface }); }
      },
      onHandoverRefused: () => setHandoverRefused(true),
      onOtherTabUnsaved: setOtherTabUnsaved,
      locks: typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : null,
      // The guard reads `e.data` only; the DOM MessageEvent type is wider than its port type.
      channelFactory: typeof BroadcastChannel === 'undefined' ? null : (name: string) => new BroadcastChannel(name) as unknown as TabGuardChannel,
      storage: safeLocalStorage(),
    });
    setOtherTabUnsaved(false);
    guardRef.current = guard;
    guard.start();
    setGuardState(guard.state);
    return () => { guard.stop(); guardRef.current = null; };
  }, [guardOn, surface, attemptKey]);
  const canWrite = guardState === 'writer' || guardState === 'unsupported';
  const guardWait = useGuardWait(guardState);
  // Token fallback (no Web Locks): only canWrite() notices that another tab took
  // the token, so ask it while this tab writes; a loss turns the tab read-only.
  useEffect(() => {
    const guard = guardRef.current;
    if (!guard || guard.mode !== 'token' || guardState !== 'writer') return undefined;
    const id = window.setInterval(() => { guard.canWrite(); }, 1000);
    return () => window.clearInterval(id);
  }, [guardState]);
  // `releasing` may still save (the hand-over flush does) but the learner may not type.
  useEffect(() => { tabGuardRef.current?.onWriteRightChange?.(canWrite || guardState === 'releasing'); }, [canWrite, guardState]);
  useEffect(() => { tabGuardRef.current?.onGuardStateChange?.(guardState); }, [guardState]);

  // ---- timer (FR-018, FR-019) ------------------------------------------
  const remaining = timer?.kind === 'countdown' ? timer.remainingSeconds : null;
  const timeUp = remaining != null && remaining <= 0;
  const expired = useRef(false);
  const onExpireRef = useRef(timer?.kind === 'countdown' ? timer.onExpire : undefined);
  onExpireRef.current = timer?.kind === 'countdown' ? timer.onExpire : undefined;
  useEffect(() => {
    if (!timeUp || expired.current) return;
    expired.current = true;
    onExpireRef.current?.();
  }, [timeUp]);
  const fiveLeft = remaining != null && remaining > 0 && remaining <= FIVE_MINUTES;
  const [announce, setAnnounce] = useState('');
  const announced = useRef(false);
  useEffect(() => {
    if (fiveLeft && !announced.current) { announced.current = true; setAnnounce(strings.fiveLeft); }
  }, [fiveLeft, strings.fiveLeft]);
  // A new attempt in the same room starts its timer marks over.
  useEffect(() => { expired.current = false; announced.current = false; setAnnounce(''); }, [attemptKey]);

  // ---- session (FR-015, FR-016) ----------------------------------------
  const [copySaved, setCopySaved] = useState<boolean | null>(null);
  const [stayed, setStayed] = useState(false);
  const copySavedRef = useRef(copySaved);
  copySavedRef.current = copySaved;
  const sessionCallbacks = useRef({ onSessionExpired, onSessionConflict });
  sessionCallbacks.current = { onSessionExpired, onSessionConflict };
  const sessionRef = useRef<typeof session>('active');
  useEffect(() => {
    const prev = sessionRef.current;
    sessionRef.current = session;
    if (session === prev && session === 'active') return;
    if (session === 'expired' || session === 'displaced') {
      if (copySavedRef.current == null) {
        const saver = sessionCallbacks.current.onSessionExpired;
        let ok = false;
        try { ok = saver ? saver.saveLocalCopy() === true : false; } catch { ok = false; }
        copySavedRef.current = ok;
        setCopySaved(ok);
        trackRef.current('exam_room_session_expired', { surface });
      }
      if (session === 'displaced' && prev !== 'displaced') sessionCallbacks.current.onSessionConflict?.('displaced');
    } else if (session === 'not_current' && prev !== 'not_current') {
      sessionCallbacks.current.onSessionConflict?.('not_current');
    } else if (session === 'active') {
      setCopySaved(null);
      setStayed(false);
    }
  }, [session, surface]);
  const sessionBlocked = session === 'expired' || session === 'displaced';
  const returnUrl = onSessionExpired?.returnUrl
    ?? (typeof window === 'undefined' ? '/' : `${window.location.pathname}${window.location.search}`);

  // ---- submit (FR-010, FR-034) -----------------------------------------
  const reasonId = useId();
  const [submitOpen, setSubmitOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(false);
  const outcome = submit?.outcome ?? 'idle';
  const offline = blocksManualSubmit(connection);
  // FR-035/FR-032 (R150-3): on entry, copies another account left on this
  // device are removed by key alone (never read), and stale split ratios go.
  useEffect(() => {
    const storage = safeLocalStorage();
    clearForeignLocalCopies(storage, ownerKey);
    pruneSplitRatios(storage);
  }, [ownerKey]);
  // FR-035: an attempt that is finished drops its on-device copy and its split
  // ratio: submitted and `confirmed`, closed by the server, refused after the
  // grace period, or abandoned (see confirmAbandon).
  const dropAttemptStorage = useCallback(() => {
    const storage = safeLocalStorage();
    clearLocalCopy(storage, { surface, ownerKey, attemptKey });
    clearSplitRatio(storage, attemptKey);
  }, [surface, ownerKey, attemptKey]);
  const attemptFinished = outcome === 'confirmed' || submitOutcomeModel({ outcome, strings }).clearCopy;
  useEffect(() => {
    if (attemptFinished) dropAttemptStorage();
  }, [attemptFinished, dropAttemptStorage]);
  // A save in flight counts as unsaved even when the surface tracks no per-question state.
  const pendingSaves = Math.max(unsaved, saveStatus.state === 'saving' ? 1 : 0);
  // Amendment 2 / R150-2: with no device copy, any work the server lacks makes
  // "Sign in again" lose answers, including a typed answer still in the
  // surface's debounce (not yet in saveStatus), which only exit.losesWork() sees.
  const stayOnly = copySaved === false && (pendingSaves > 0 || exit.losesWork());
  const button = submit ? submitButtonState({
    online: !offline,
    submitting: submitting || outcome === 'submitting',
    unsaved: pendingSaves,
    // "Press Retry" only when the bar has that button. A failed save the room is
    // still re-sending by itself reads "Retrying…" on the save line, so here too.
    notSaved: saveStatus.state === 'failed' && saveStatus.onRetry && saveStatus.stopped !== false ? 'failed'
      : saveStatus.state === 'failed' || saveStatus.state === 'retrying' ? 'retrying' : null,
    opening: guardWait,
    readOnly: !canWrite,
    strings,
    disabledReason: submit.disabledReason ?? null,
  }) : null;
  // While the tab is still being checked no other tab is known to hold the test:
  // the button waits without that claim.
  const checkingTab = guardState === 'pending' || guardState === 'acquiring';
  const submitReason = checkingTab && button?.why === 'read_only' ? null : button?.reason;
  const openSubmit = () => {
    if (!button || button.disabled) return;
    setSubmitError(false);
    setSubmitOpen(true);
    track('exam_room_submit_dialog_opened', { surface, unanswered: questions.filter((q) => !q.answered).length });
  };
  // FR-010/FR-014: everything that locks the manual submit is checked again at
  // the moment of confirming, and an open box closes as soon as one of them holds,
  // so the lock reason shows next to the button instead.
  const submitBlocked = !submit || timeUp || outcome !== 'idle' || sessionBlocked || !canWrite || offline || pendingSaves > 0 || Boolean(submit?.disabledReason);
  const submitBlockedRef = useRef(submitBlocked);
  submitBlockedRef.current = submitBlocked;
  useEffect(() => {
    if (submitOpen && !submitting && submitBlocked) setSubmitOpen(false);
  }, [submitOpen, submitting, submitBlocked]);
  // Pressing Submit right after typing lands on the save of that last answer.
  const saveOnItsWay = button?.why === 'saving';
  const openAfterSave = useOpenAfterSave({
    waiting: saveOnItsWay, open: openSubmit, blocked: submitBlocked, cancelKey: `${attemptKey}|${currentQ ?? ''}`,
  });
  const confirmSubmit = () => {
    if (!submit || submitting) return;
    const liveWriter = guardRef.current ? guardRef.current.canWrite() : true;
    if (submitBlocked || submitBlockedRef.current || !liveWriter || unsavedRef.current > 0 || sessionRef.current === 'expired' || sessionRef.current === 'displaced') {
      setSubmitOpen(false);
      return;
    }
    setSubmitting(true);
    setSubmitError(false);
    track('exam_room_submit_confirmed', { surface });
    submit.onSubmit().then(
      () => { setSubmitting(false); setSubmitOpen(false); },
      () => { setSubmitting(false); setSubmitError(true); },
    );
  };

  // ---- abandon (FR-012) ------------------------------------------------
  const [abandonOpen, setAbandonOpen] = useState(false);
  const [abandoning, setAbandoning] = useState(false);
  const abandon = mode === 'test' ? exit.abandon : undefined;
  const confirmAbandon = () => {
    if (!abandon || abandoning) return;
    setAbandoning(true);
    abandon.onAbandon().then(
      () => { dropAttemptStorage(); setAbandoning(false); setAbandonOpen(false); },
      () => { setAbandoning(false); },
    );
  };

  // ---- leave (FR-011) --------------------------------------------------
  const [leaveUnsaved, setLeaveUnsaved] = useState<number | null>(null);
  // A jump from the navigator (cell, section chip, review sheet, ‹ ›) brings the
  // questions tab to the front when the room is narrow (EXAMROOM-0066).
  const [revealQuestions, setRevealQuestions] = useState(0);
  const jumpTo = useCallback((q: number) => {
    setRevealQuestions((n) => n + 1);
    onJump?.(q);
  }, [onJump]);
  // A proctor lock (exit.locked) also closes the abandon box, unless an abandon is already running.
  useEffect(() => { if (exit.locked && !abandoning) setAbandonOpen(false); }, [exit.locked, abandoning]);
  const hasUnsavedWork = useCallback(() => unsavedRef.current > 0 || exitRef.current.losesWork(), []);
  // Bare mode has no FocusShell, so the page-close warning lives here (FR-011).
  useEffect(() => {
    if (!bare || embedded) return undefined;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasUnsavedWork()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    // Through the shared guard, so the chrome bridge also keeps an in-app link
    // in the host's top bar from leaving with unsaved answers.
    return registerNavigationGuard(onBeforeUnload);
  }, [bare, embedded, hasUnsavedWork]);
  const onLeaveOpen = useCallback(() => {
    setLeaveUnsaved(unsavedRef.current > 0 ? unsavedRef.current : null);
    exitRef.current.flush().then((r) => setLeaveUnsaved(r.unsaved), () => setLeaveUnsaved(Math.max(1, unsavedRef.current)));
  }, []);
  const shownUnsaved = useRef<number | null>(null);
  shownUnsaved.current = leaveUnsaved;
  const beforeLeave = useCallback(async () => {
    let r: { unsaved: number };
    try {
      r = await exitRef.current.flush();
    } catch (error) {
      // A failed last flush never leaves the box saying the answers are saved.
      setLeaveUnsaved(Math.max(1, unsavedRef.current));
      throw error;
    }
    // Never leave quietly with answers the box did not mention.
    if (r.unsaved > 0 && r.unsaved !== shownUnsaved.current) {
      setLeaveUnsaved(r.unsaved);
      throw new Error('unsaved');
    }
    trackRef.current('exam_room_exit_confirmed', { unsaved: r.unsaved });
  }, []);
  const leaveCopy = useMemo<Partial<FocusLeaveCopy>>(() => {
    const base: Partial<FocusLeaveCopy> = mode === 'practice'
      ? { title: strings.shell.leaveTitle, lead: undefined, stayLabel: strings.shell.leaveStay, leaveLabel: strings.shell.leaveGo, body: undefined }
      : {};
    const withNote: Partial<FocusLeaveCopy> = exit.note ? { ...base, note: exit.note } : base;
    if (leaveUnsaved != null && leaveUnsaved > 0) return { ...withNote, body: strings.shell.leaveUnsaved(leaveUnsaved) };
    if (leaveUnsaved === 0 && mode === 'test') return { ...withNote, body: FOCUS_WORDS.exam.leave.body };
    return withNote;
  }, [mode, leaveUnsaved, strings, exit.note]);

  // ---- layout ----------------------------------------------------------
  const outcomeShown = outcome !== 'idle' || timeUp;
  const choosingAtTimeUp = Boolean(timeUp && timeUpChoice && outcome === 'idle');
  // Time up and each step of a submit are said once, in the live region that was
  // there before them. Behind an open dialog nothing is read, so that waits for it to close.
  const outcomeText = outcomeSentence({ outcome, outcomeMessage: submit?.outcomeMessage, savedUpTo: submit?.savedUpTo, closedAt: submit?.closedAt, strings, timeUp });
  const spoken = choosingAtTimeUp
    ? [strings.timeUpChoiceTitle, timeUpChoice?.costNote].filter(Boolean).join('. ')
    : outcomeText ?? (timeUp ? strings.timeUp : '');
  const lastSpoken = useRef('');
  useEffect(() => {
    if (spoken && !submitOpen) { lastSpoken.current = spoken; setAnnounce(spoken); }
    // The paper opened again (the device clock was wrong): the old sentence goes, so the real end is heard.
    else if (!spoken && lastSpoken.current) { const old = lastSpoken.current; lastSpoken.current = ''; setAnnounce((current) => (current === old ? '' : current)); }
  }, [spoken, submitOpen, attemptKey]);
  // The page is held to one screen, each column scrolling on its own, only while the
  // columns are the whole room. With a result or a choice above them the page scrolls.
  const fill = layout.kind === 'single' && Boolean(layout.fill);
  // A pinned player keeps the hold: its room locks <body>, so there the room itself scrolls.
  const pinned = layout.kind === 'single' && !bare ? layout.pinned : undefined;
  const isPinned = pinned != null;
  const fit = isPinned || ((layout.kind === 'split' || fill) && !bare && !choosingAtTimeUp && (embedded || !outcomeShown));
  const bodyRef = useRef<HTMLDivElement>(null);
  const bodyKey = layout.kind === 'single' ? layout.bodyKey : undefined;
  // Before the surface's own jump to a question, which scrolls in a later frame.
  useLayoutEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0; }, [bodyKey]);
  const inputsLocked = timeUp || outcome !== 'idle' || !canWrite || sessionBlocked;
  const narrowNotice = showFullTestNarrowNotice ? <FullTestNarrowNotice open minWidth={fullTestGate.minViewportPx} /> : null;
  const work = layout.kind === 'split'
    ? (
      <SplitPane
        attemptKey={attemptKey}
        width={width}
        left={layout.left}
        right={layout.right}
        leftLabel={layout.leftLabel}
        leftKey={layout.leftKey}
        rightLabel={layout.rightLabel}
        separatorLabel={`${layout.leftLabel} / ${layout.rightLabel}`}
        locked={inputsLocked}
        revealRight={revealQuestions}
      />
    )
    : (
      <div className={fill ? `${styles.single} ${styles.fill}` : styles.single} ref={bodyRef} tabIndex={isPinned ? 0 : undefined}>
        {isPinned ? narrowNotice : null}
        <fieldset className={styles.work} disabled={inputsLocked}>{layout.body}</fieldset>
      </div>
    );

  if (session === 'not_current') {
    const body = (
      <div className={styles.outcome} data-exam-room="" lang={strings.lang}>
        <Notice kind="warning" lang={lang} live="alert" action={<Button variant="secondary" href={exit.href}>{strings.back}</Button>}>
          {strings.notCurrentDevice}
        </Notice>
      </div>
    );
    if (embedded || bare) return body;
    return (
      <FocusShell mode={mode === 'test' ? 'exam' : 'practice'} title={title} detail={subtitle} exitHref={exit.href} hasUnsavedWork={() => false} fullTestRoom={isFullTest}>
        {body}
      </FocusShell>
    );
  }

  const navigatorNode = sections.length > 0 && questions.length > 0 ? (
    <QuestionNavigator
      sections={sections}
      questions={questions}
      currentQ={currentQ}
      width={width}
      strings={strings}
      onJump={onJump ? jumpTo : undefined}
      onToggleFlag={inputsLocked ? undefined : onToggleFlag}
      flagsReady={flagsReady}
    />
  ) : null;

  const connectionStrip = connection.status === 'online' || connectionShownInFrame ? null : <ConnectionBanner state={connection} strings={strings} savedUpTo={savedUpTo} keepOpen={embedded || surface === 'mock'} copy={connectionCopy} />;
  const head = (
    <>
      <div className={styles.banners}>
        {isPinned ? null : narrowNotice}
        {guardOn ? (
          <OtherTabNotice
            state={guardState}
            otherTabUnsaved={otherTabUnsaved}
            strings={strings}
            onTakeover={() => guardRef.current?.requestTakeover()}
            onReload={() => guardRef.current?.reload()}
          />
        ) : null}
        {handoverRefused && guardState === 'writer' ? <Notice kind="info" lang={lang}>{strings.shell.handoverRefused}</Notice> : null}
        {notices}
      </div>
      {choosingAtTimeUp && timeUpChoice
        ? <TimeUpChoice choice={timeUpChoice} strings={strings} />
        : outcomeShown && !embedded
          ? (
            <OutcomePanel
              outcome={outcome}
              outcomeMessage={submit?.outcomeMessage}
              timeUp={timeUp}
              savedUpTo={submit?.savedUpTo}
              closedAt={submit?.closedAt}
              onRetry={submit?.onRetry}
              exitHref={exit.href}
              strings={strings}
            />
          )
          : null}
    </>
  );
  const embedStrip = embedded && embeddedNavigator && navigatorNode
    ? <div className={styles.embedStrip} data-embedded-navigator="">{toolbar}{navigatorNode}</div>
    : null;
  const room = (
    <div
      className={styles.root}
      data-exam-room=""
      data-mode={mode}
      data-surface={surface}
      data-fit={fit ? '' : undefined}
      data-pinned={isPinned ? '' : undefined}
      data-result={isPinned && ((outcomeShown && !embedded) || choosingAtTimeUp) ? '' : undefined}
      data-embedded={embedded ? '' : undefined}
      lang={strings.lang}
    >
      {isPinned ? (
        <div className={styles.head}>
          {head}
          <fieldset className={styles.pinned} disabled={inputsLocked}>{pinned}</fieldset>
        </div>
      ) : head}
      <div className={styles.work} aria-busy={checkingTab || undefined}>
        {work}
      </div>
      {embedStrip || (embedded && connectionStrip) ? (
        <div className={styles.embedFoot}>
          {connectionStrip}
          {embedStrip}
        </div>
      ) : null}
    </div>
  );

  // FR-023: embedded (mock_embed=1): no top bar, timer, submit or leave box; the question
  // strip only where the surface asks for it.
  if (embedded) return room;

  const timerNode = timer?.kind === 'countdown'
    ? (
      <span className={styles.barRight}>
        {timeUp
          ? <FocusStatus>{strings.timeUp}</FocusStatus>
          : <FocusTimer label={strings.timeRemaining} value={formatClock(timer.remainingSeconds)} />}
        {fiveLeft ? <span className={styles.fiveLeft}>{strings.fiveLeft}</span> : null}
      </span>
    )
    : timer?.kind === 'elapsed'
      ? <FocusTimer label={strings.shell.timeElapsed} value={formatClock(timer.elapsedSeconds)} />
      : null;
  const saveNode = <SaveStatus status={saveStatus} strings={strings} />;
  const phone = width < 768;
  const disconnected = connection.status === 'offline';

  const submitNode = submit && button && !outcomeShown ? (
    <span className={styles.submitGroup}>
      <Button
        variant="primary"
        aria-describedby={submitReason ? reasonId : undefined}
        // A native `disabled` set while the button is being pressed swallows the click.
        disabled={button.disabled && !saveOnItsWay}
        aria-disabled={saveOnItsWay || undefined}
        aria-haspopup="dialog"
        onClick={saveOnItsWay ? openAfterSave : openSubmit}
      >
        {button.why === 'offline' ? button.label : submit.label}
      </Button>
      <span className={styles.reason} id={reasonId}>{submitReason}</span>
    </span>
  ) : null;
  const bottom = navigatorNode || submitNode ? (
    <div className={styles.bottomBar}>
      {navigatorNode}
      {submitNode}
    </div>
  ) : undefined;

  const dialogs = (
    <>
      {submit ? (
        <SubmitDialog
          open={submitOpen}
          busy={submitting}
          error={submitError}
          questions={questions}
          strings={strings}
          confirmLabel={submit.label}
          title={submit.title}
          cancelLabel={submit.cancelLabel}
          costNote={submit.costNote}
          extraWarning={submit.extraWarning}
          onConfirm={confirmSubmit}
          onCancel={() => { if (!submitting) setSubmitOpen(false); }}
        />
      ) : null}
      {abandon ? (
        <AbandonDialog open={abandonOpen} busy={abandoning} strings={strings} onConfirm={confirmAbandon} onCancel={() => setAbandonOpen(false)} />
      ) : null}
      <SessionExpiredDialog
        open={sessionBlocked && copySaved != null && !(stayed && stayOnly)}
        copySaved={copySaved === true}
        stayOnly={stayOnly}
        onStay={() => setStayed(true)}
        savedUpTo={savedUpTo}
        returnUrl={returnUrl}
        strings={strings}
      />
    </>
  );
  const announceNode = <span className={styles.srOnly} aria-live="assertive" aria-atomic="true">{announce}</span>;

  if (bare) {
    return (
      <div className={styles.bare} data-exam-room-bare="">
        <div className={styles.bareStatus}>{saveNode}{timerNode}</div>
        {room}
        {connectionStrip ? <div className={styles.bareFoot}>{connectionStrip}</div> : null}
        {bottom}
        {announceNode}
        {dialogs}
      </div>
    );
  }

  return (
    <FocusShell
      mode={mode === 'test' ? 'exam' : 'practice'}
      title={title}
      detail={subtitle}
      exitHref={exit.href}
      hasUnsavedWork={hasUnsavedWork}
      right={(
        <span className={`${styles.barRight} ${styles.topBar}`} data-offline={disconnected ? '' : undefined}>
          {toolbar}
          {phone ? null : saveNode}
          {/* Said by the banner's live region; this one stays in sight while the page scrolls. */}
          {disconnected ? <span className={styles.offlineLabel}>{strings.shell.offlineLabel}</span> : null}
          {timerNode}
        </span>
      )}
      subline={phone ? saveNode : undefined}
      bottom={bottom || connectionStrip ? <div className={styles.bottomStack}>{connectionStrip}{bottom}</div> : undefined}
      onAbandon={abandon && !exit.locked ? () => setAbandonOpen(true) : undefined}
      leaveCopy={leaveCopy}
      onLeaveOpen={onLeaveOpen}
      beforeLeave={beforeLeave}
      leaveLocked={Boolean(exit.locked)}
      fullTestRoom={isFullTest}
    >
      {room}
      {announceNode}
      {dialogs}
    </FocusShell>
  );
}
