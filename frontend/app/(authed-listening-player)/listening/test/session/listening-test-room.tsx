'use client';

// EXAMLISTENT-0070 T002 (G08-T14): the Listening test drawn inside the shared
// exam room (EXAMROOM-0066). Drawing only: boot, saving, review flags, submit,
// renderer affinity, MockHook and `mock-flush` stay in listening-test-session.tsx
// (FR-002), which passes its state and functions here. Mounted only when
// `examRoomEnabled('listening')` is true (FR-001).
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { ExamRoomAudioPlayer } from '@/components/exam-room/audio-player';
import { ExamRoomShell } from '@/components/exam-room/exam-room-shell';
import type {
  ExamRoomQuestion, ExamRoomSaveStatus, ExamRoomSection, ExamRoomSession, ExamRoomSubmitOutcome,
} from '@/components/exam-room/types';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Icon } from '@/components/ui/icon/icon';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import type { AudioPlayerProps, AudioPlayerState } from '@/components/ui/audio-player';
import { formatSpeed } from '@/components/ui/media-time';
import { LISTENING_SPEEDS } from '@/lib/listening-speed-preference.mjs';
import type { ListeningTextSize } from '@/lib/listening-text-size.mjs';
import {
  HOMEWORK_DONE_ERROR_COPY,
  HOMEWORK_DONE_LOADING_COPY,
  homeworkDoneMessage,
  type HomeworkDoneViewState,
} from '@/lib/use-homework-done';
import styles from './listening-test-room.module.css';

type SaveState = 'pending' | 'retrying' | 'failed';

export type ListeningRoomAudio = {
  policy: 'practice' | 'test';
  playing: boolean;
  buffering?: boolean;
  started: boolean;
  ended: boolean;
  current: number;
  duration: number;
  error: string;
  retrying: boolean;
  /** First play of a full test: the player waits for a click ("Play"). */
  needsGesture: boolean;
  /** Play waits until answers can be written; the recording is heard once. */
  playLocked?: boolean;
  /** The surface's <audio> element; this file never creates one. */
  element: ReactNode;
  onPlay(): void;
  onPause(): void;
  onSeek(seconds: number): void;
  onRetry(): void;
  /** FR-007: the learner's own volume, 0..1; never touches the recording or its position. */
  volume: number;
  onVolume(volume: number): void;
  /** Practice policy only: speed and A–B loop. A test recording never gets them. */
  speed?: number;
  loop?: AudioPlayerProps['loop'];
  /** Whether the learner can see the loop buttons at this window size. */
  onLoopControls?(shown: boolean): void;
  onSpeed?(speed: number): void;
  onSetA?(): void;
  onSetB?(): void;
  onClearLoop?(): void;
};

/** LISTENLEASE-0105 FR-004/FR-005: the guarded save's read-only notice and the chooser. */
export type ListeningRoomLease = {
  lost: boolean;
  taking: boolean;
  /** This tab is asking for the right to write and reading the saved answers: the fields are locked. */
  loading?: boolean;
  /** H108: the first lease request gave up; the notice offers a manual "Retry". */
  stopped?: boolean;
  /** False hides the line with "Use this tab" of a lost lease: the shell's line is up, the request runs by itself, or it is over. */
  canTakeOver?: boolean;
  /** Why the test cannot be sent while this tab asks for the lease by itself. */
  waitReason?: string;
  /** The server takes no more answers for this attempt: nothing is left to save or to ask for. */
  closedReason?: string;
  /** Unsent answers kept on this device, or a request for the lease still running. */
  holdsWork?(): boolean;
  divergences: Array<{ q: number; stored: string | null; pending: string }>;
  onTakeOver(): void;
  onResolve(q: number, choice: 'mine' | 'stored'): void;
};

export type ListeningRoomSubmit = {
  outcome: ExamRoomSubmitOutcome | 'abandoned' | 'expired';
  message?: string | null;
  onSubmit(): Promise<void>;
  onRetry(): void;
};

export type ListeningTestRoomProps = {
  phase: string;
  error: string;
  /** Ways on from an error that trying again cannot fix; they replace "Thử lại". */
  errorLinks?: Array<{ href: string; label: string }> | null;
  /** Why the last "Start a new attempt" stopped. */
  startNotice?: string;
  /** Another open attempt that a start closes (D-1245): asked first when this page has nothing to resume. */
  startQuestion?: { title: string; body: string; confirm: string; cancel: string } | null;
  /** Added to the question of "Start a new attempt". */
  startWarning?: string;
  /** Not 0: the server refused a start that would close more than the learner agreed to; the box opens by itself. */
  askAgain?: number;
  /** The start is refused: no question first, the press shows why. */
  startBlocked?: boolean;
  title: string;
  practice: boolean;
  isFullTest: boolean;
  adminPreview: boolean;
  embedded: boolean;
  attemptId: string | null;
  ownerKey: string;
  backHref: string;
  resultsHref?: string | null;
  homeworkDone?: HomeworkDoneViewState;
  closedElsewhere?: { message: string; resultsHref: string | null } | null;
  tabGuardEnabled?: boolean;
  sectionNums: number[];
  activeSection: number;
  questionsBySection: Map<number, number[]>;
  answers: Map<number, string>;
  saveStates: Map<number, SaveState>;
  lastSavedAt: Date | null;
  currentQuestion: number | null;
  reviewQuestions: Set<number>;
  flagsReady: boolean;
  resumeAvailable: boolean;
  admissionRequired: boolean;
  allowNewAttempt?: boolean;
  /** The open attempt is write-guarded, so another tab may be writing to it. */
  mayBeOpenElsewhere?: boolean;
  savedAnswerCount: number;
  submitBlocked: string;
  session: ExamRoomSession;
  audio: ListeningRoomAudio;
  textSize?: ListeningTextSize;
  onTextSize?(size: ListeningTextSize): void;
  submit: ListeningRoomSubmit;
  renderSection(sectionNum: number): ReactNode;
  onStartFresh(): void;
  onResume(): void;
  onReload(): void;
  onJump(q: number): void;
  onToggleFlag(q: number): void;
  onRetrySaves(): void;
  flush(): Promise<{ unsaved: number }>;
  abandon?: () => Promise<void>;
  saveLocalCopy(): boolean;
  reloadFromServer(): Promise<unknown>;
  onWriteRightChange(canWrite: boolean): void;
  lease?: ListeningRoomLease;
  nothingSavedAlarm?: { visible: boolean; onResendAll(): void };
  soundCheck?: ReactNode;
};

const RULES_FULL = 'The recording plays once. You cannot rewind or restart it.';
const RULES_PRACTICE = 'You can pause, seek and replay the practice audio.';
const AWAY_NOTE = 'The recording keeps playing on our side while you are away; when you return, it continues from the current point.';

function formatTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

/** What is really being saved: not an answer waiting for a choice, nor anything while another tab or device writes. */
function savingNow(saveStates: Map<number, SaveState>, lost = false, open: ListeningRoomLease['divergences'] = []): Map<number, SaveState> {
  if (lost) return new Map();
  if (!open.length) return saveStates;
  const choosing = new Set(open.map((item) => item.q));
  return new Map([...saveStates].filter(([q]) => !choosing.has(q)));
}

/** FR-009: the frame's save status from the coordinator snapshot; the ack time comes from the surface. */
export function listeningRoomSaveStatus(saveStates: Map<number, SaveState>, lastSavedAt: Date | null, onRetry: () => void): ExamRoomSaveStatus {
  const values = [...saveStates.values()];
  const failed = values.filter((s) => s === 'failed').length;
  const retrying = values.filter((s) => s === 'retrying').length;
  const at = lastSavedAt ?? undefined;
  if (failed) return { state: 'failed', lastSavedAt: at, unsaved: values.length, onRetry };
  if (retrying) return { state: 'retrying', lastSavedAt: at, unsaved: values.length };
  if (values.length) return { state: 'saving', lastSavedAt: at };
  return at ? { state: 'saved', lastSavedAt: at } : { state: 'idle' };
}

/** FR-004: audio progress in words; Listening has no server clock, so no "Time remaining". */
export function listeningAudioStatus(
  audio: Pick<ListeningRoomAudio, 'policy' | 'playing' | 'started' | 'ended' | 'current' | 'duration' | 'buffering'> & { error?: string },
) {
  if (audio.policy === 'practice') return audio.playing ? 'Practice audio playing' : 'Practice audio ready';
  if (audio.ended) return 'Audio has ended';
  if (audio.error) return 'Audio interrupted · Reload audio';
  if (audio.buffering) return `Audio loading (slow connection) · ${formatTime(audio.current)} / ${formatTime(audio.duration)}`;
  if (audio.playing) return `Audio ${formatTime(audio.current)} / ${formatTime(audio.duration)}`;
  return audio.started ? 'Audio paused by the browser' : 'Audio ready';
}

/** Under an error the player keeps its place, out of sight, as it stood before. */
function playerState(audio: ListeningRoomAudio): AudioPlayerState {
  if (audio.ended && audio.policy === 'test') return 'locked';
  if (audio.playing) return 'playing';
  return audio.started ? 'paused' : 'ready';
}

const SKIP_SECONDS = 5;
/** A shorter wait says nothing. */
const LOADING_NOTE_MS = 1000;

/** The player that leaves the paper enough room: practice gets the one with skip, A–B and speed when it fits. */
export function listeningPlayerLayout(practice: boolean, width: number, height: number): 'compact' | 'phone' {
  return practice && (width >= 768 ? height >= 480 : height >= 740) ? 'phone' : 'compact';
}

function useWindowSize() {
  const [size, setSize] = useState({ width: 1280, height: 720 });
  useEffect(() => {
    const read = () => setSize({ width: window.innerWidth, height: window.innerHeight });
    read();
    window.addEventListener('resize', read);
    return () => window.removeEventListener('resize', read);
  }, []);
  return size;
}

const SCREEN = `listening-next-shell ${styles.screen}`;
/** The page of every screen outside the room itself, for one the session draws: the phone block. */
export function ListeningRoomScreen({ children }: { children: ReactNode }) {
  return <main className={SCREEN}>{children}</main>;
}

export function ListeningTestRoom(props: ListeningTestRoomProps) {
  const {
    phase, error, errorLinks = null, startNotice = '', startQuestion = null, startWarning = '', askAgain = 0, startBlocked = false, title, practice, isFullTest, adminPreview, embedded, attemptId, ownerKey, backHref,
    sectionNums, activeSection, questionsBySection, answers, saveStates, lastSavedAt, currentQuestion,
    reviewQuestions, flagsReady, resumeAvailable, admissionRequired, allowNewAttempt = true, mayBeOpenElsewhere = false, savedAnswerCount, submitBlocked,
    session, audio, submit, renderSection, onStartFresh, onResume, onReload, onJump, onToggleFlag,
    onRetrySaves, flush, abandon, saveLocalCopy, reloadFromServer, onWriteRightChange, lease,
    nothingSavedAlarm, soundCheck, textSize = 'medium', onTextSize, closedElsewhere = null, tabGuardEnabled = true,
    homeworkDone,
  } = props;
  const [confirmNewOpen, setConfirmNewOpen] = useState(false);
  const asksBeforeStart = !startBlocked && (resumeAvailable || Boolean(startQuestion));
  useEffect(() => { if (askAgain) setConfirmNewOpen(asksBeforeStart); }, [askAgain, asksBeforeStart]);
  // The button that was pressed is gone by the time the notice comes, so the notice takes the focus.
  const startNoticeRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (phase === 'prestart' && startNotice) startNoticeRef.current?.focus(); }, [phase, startNotice]);
  const { width, height } = useWindowSize();
  const layout = listeningPlayerLayout(practice, width, height);
  // The compact player has no loop buttons, so a loop waits until they are back: the learner could not stop it.
  const onLoopControls = useRef(audio.onLoopControls);
  onLoopControls.current = audio.onLoopControls;
  useEffect(() => { onLoopControls.current?.(layout === 'phone'); }, [layout]);
  const divergenceCount = closedElsewhere ? 0 : lease?.divergences.length ?? 0;
  const chooserRef = useRef<HTMLElement>(null);
  // The chooser stands at the top of the paper, which may be scrolled away from it.
  useEffect(() => { if (divergenceCount) chooserRef.current?.scrollIntoView?.({ block: 'start' }); }, [divergenceCount]);

  // The failed player is out of reach: a learner standing on one of its buttons goes to the one that helps.
  const playerRef = useRef<HTMLFieldSetElement>(null);
  const reloadRef = useRef<HTMLDivElement>(null);
  const audioFailed = Boolean(audio.error);
  useLayoutEffect(() => {
    if (audioFailed && playerRef.current?.contains(document.activeElement)) reloadRef.current?.querySelector('button')?.focus();
  }, [audioFailed]);

  // Never together with the notice of a failed request (`submitBlocked`), which already says what is happening.
  const waiting = Boolean(lease?.loading) && !submitBlocked && !closedElsewhere;
  const [waitingLong, setWaitingLong] = useState(false);
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setTimeout(() => setWaitingLong(true), LOADING_NOTE_MS);
    return () => { clearTimeout(timer); setWaitingLong(false); };
  }, [waiting]);

  const leaseLost = lease?.lost; const openChoices = lease?.divergences;
  const saving = useMemo(() => savingNow(saveStates, leaseLost, openChoices), [leaseLost, openChoices, saveStates]);
  const sections: ExamRoomSection[] = useMemo(() => sectionNums.map((num, index) => {
    const qs = questionsBySection.get(num) ?? [];
    return { id: `part-${num}`, kind: 'part', index: index + 1, firstQ: qs[0] ?? 0, lastQ: qs.at(-1) ?? 0 };
  }), [questionsBySection, sectionNums]);
  const questions: ExamRoomQuestion[] = useMemo(() => sectionNums.flatMap((num) => (questionsBySection.get(num) ?? []).map((q) => ({
    q, sectionId: `part-${num}`, answered: answers.has(q), flagged: reviewQuestions.has(q), saveState: saving.get(q),
  }))), [answers, questionsBySection, reviewQuestions, saving, sectionNums]);
  const total = questions.length;

  if (phase === 'loading') return <main className={SCREEN} data-exam-room-pending><PageState kind="loading" title="Đang tải bài Listening…" /></main>;
  if (phase === 'error') {
    return <main className={SCREEN}><div role="alert">
      <PageState
        kind="error"
        title={error}
        action={<div className={styles.stateActions}>{errorLinks
          ? errorLinks.map((link, index) => <Button key={link.href} variant={index ? 'secondary' : 'primary'} href={link.href}>{link.label}</Button>)
          : <><Button onClick={onReload}>Thử lại</Button><Button variant="secondary" href={backHref}>← Về danh sách đề</Button></>}</div>}
      />
    </div></main>;
  }
  if (phase === 'sealed') return <main className={SCREEN}><section className="ft-prestart"><p>Listening answers collected. Waiting for the next section…</p></section></main>;

  if (phase === 'prestart') {
    const hwStatus = !resumeAvailable ? homeworkDone?.status : undefined;
    const hwDone = hwStatus === 'done' && homeworkDone?.attempt && homeworkDone.resultsHref ? homeworkDone : null;
    const hwLoading = hwStatus === 'loading';
    const hwError = hwStatus === 'error' ? homeworkDone : null;
    const hwNotice = hwDone ? (
      <Notice kind="info" lang="en">{homeworkDoneMessage(hwDone.attempt!)}</Notice>
    ) : hwLoading ? (
      <p className="ft-resume-note" role="status">{HOMEWORK_DONE_LOADING_COPY}</p>
    ) : hwError ? (
      <Notice kind="warning" lang="en" action={<Button variant="secondary" onClick={hwError.retry}>Retry</Button>}>
        {HOMEWORK_DONE_ERROR_COPY}
      </Notice>
    ) : null;
    const startAction = (label: string, variant: 'primary' | 'secondary', onClick: () => void) => (
      <Button variant={variant} onClick={onClick}>{label}</Button>
    );
    // FR-005: English pre-start screen; "Start a new attempt" asks in the page.
    return <main className={SCREEN} data-exam-room-prestart>
      {admissionRequired ? <section className="ft-prestart av2-always-light"><h1>Listening test</h1><p>Start the test to continue to Listening.</p>
        {soundCheck}
        {hwNotice}
        <div className="listening-next-actions">
          {hwDone ? (
            <>
              <Button href={hwDone.resultsHref!}>View results</Button>
              {startAction('Start a new attempt', 'secondary', onStartFresh)}
            </>
          ) : !hwLoading ? (
            startAction('Start test', 'primary', onStartFresh)
          ) : null}
          <Button variant="secondary" href={backHref}>← Back</Button>
        </div>
      </section> : <section className="ft-prestart av2-always-light">
        <p className="eyebrow">{practice ? 'LISTENING PRACTICE' : 'FULL LISTENING TEST'}</p>
        <h1>{title}</h1><p>{sectionNums.length} parts · {total} questions</p>
        <div className="ft-rules"><ul><li>Your answers are saved automatically.</li><li>Reloading the page resumes your current attempt.</li><li>{practice ? RULES_PRACTICE : RULES_FULL}</li></ul></div>
        {soundCheck}
        {resumeAvailable ? <p className="ft-resume-note">You have an unfinished attempt with {savedAnswerCount} saved answers. Resume to keep your answers and audio position.</p> : null}
        {hwNotice}
        {startNotice ? <p ref={startNoticeRef} tabIndex={-1} className={`ft-audio-error ${styles.startNotice}`} role="alert">{startNotice}</p> : null}
        <div className="listening-next-actions"><Button variant="secondary" href={backHref}>← Back</Button>
          {resumeAvailable ? <Button onClick={onResume}>Resume test</Button> : null}
          {hwDone ? (
            <>
              <Button href={hwDone.resultsHref!}>View results</Button>
              {allowNewAttempt ? startAction('Start a new attempt', 'secondary', () => { if (asksBeforeStart) setConfirmNewOpen(true); else onStartFresh(); }) : null}
            </>
          ) : allowNewAttempt && !hwLoading ? (
            <Button variant={resumeAvailable ? 'secondary' : 'primary'} onClick={() => { if (asksBeforeStart) setConfirmNewOpen(true); else onStartFresh(); }}>{resumeAvailable ? 'Start a new attempt' : 'Start test'}</Button>
          ) : null}
        </div>
      </section>}
      <ConfirmDialog
        open={confirmNewOpen}
        lang="en"
        tone="warning"
        {...(startQuestion && !resumeAvailable ? {
          title: startQuestion.title, body: startQuestion.body, confirmLabel: startQuestion.confirm, cancelLabel: startQuestion.cancel,
        } : {
          title: 'Start a new attempt?',
          body: `Your current attempt will be discarded.${mayBeOpenElsewhere ? ' It may be open in another tab.' : ''}${startWarning ? ` ${startWarning}` : ''}`,
          confirmLabel: 'Start new attempt', cancelLabel: 'Keep current attempt',
        })}
        onCancel={() => setConfirmNewOpen(false)}
        onConfirm={() => { setConfirmNewOpen(false); onStartFresh(); }}
      />
    </main>;
  }

  const isClosedElsewhere = Boolean(closedElsewhere);
  const outcome = isClosedElsewhere || submit.outcome === 'abandoned' || submit.outcome === 'expired' ? 'idle' : submit.outcome;
  const terminal = isClosedElsewhere || submit.outcome === 'abandoned' || submit.outcome === 'expired';
  const unsavedList = isClosedElsewhere ? [] : [...saveStates.keys()].sort((a, b) => a - b);
  const divergences = isClosedElsewhere ? [] : (lease?.divergences ?? []);
  const disabledReason = adminPreview ? 'Preview only: answers are not submitted.'
    : !isClosedElsewhere && (lease?.closedReason || lease?.waitReason) ? lease.closedReason || lease.waitReason
    : !isClosedElsewhere && lease?.lost ? 'Another tab is editing this test. Select “Use this tab” first.'
      : divergences.length ? `Choose which answer to keep for question${divergences.length > 1 ? 's' : ''} ${divergences.map((d) => d.q).join(', ')} first.`
    : unsavedList.length && submitBlocked ? `Questions ${unsavedList.join(', ')} are not saved yet. Select “Retry”, then submit again.`
      : undefined;

  // The compact player has no skip or speed buttons; only a practice recording may have them.
  const skips = practice && layout === 'compact';
  const textSizeInPaper = skips && width < 768;
  const textSizeControl = onTextSize ? (
    <label className={`listening-next-text-size ${styles.control}`}>
      <span className={styles.controlName}>Text size</span>
      <select value={textSize} onChange={(event) => onTextSize(event.target.value as ListeningTextSize)}>
        <option value="small">Small</option><option value="medium">Medium</option><option value="large">Large</option>
      </select>
    </label>
  ) : null;
  const speed = audio.speed ?? 1;
  const nextSpeed = LISTENING_SPEEDS[(LISTENING_SPEEDS.indexOf(speed) + 1) % LISTENING_SPEEDS.length]!;
  const seekBy = (delta: number) => audio.onSeek(Math.min(audio.duration, Math.max(0, audio.current + delta)));

  // Outside the paper's scroll area, so it is always at hand. The <audio> element lives here
  // and this section is never taken down while the room is open: that would stop the sound.
  const player = <section className={`listening-next-room listening-next-player ${styles.player}`} aria-label="Audio controls">
    <div className={styles.playerMain}>
      {audio.error ? <div ref={reloadRef} className={`ft-audio-error ${styles.audioError}`} role="alert"><span>{audio.error}</span><Button variant="secondary" size="sm" onClick={audio.onRetry} disabled={audio.retrying}>{audio.retrying ? 'Reloading…' : 'Reload audio'}</Button></div> : null}
      <fieldset ref={playerRef} className={`${styles.playerBox}${audio.error ? ` ${styles.playerHidden}` : ''}`} inert={audioFailed} disabled={audio.playLocked}><ExamRoomAudioPlayer
        policy={audio.policy}
        ownsSpaceKey={!audio.error}
        layout={layout}
        title={title}
        state={playerState(audio)}
        current={audio.current}
        duration={audio.duration}
        lockedNote={audio.ended && audio.policy === 'test' ? 'Continue answering before you submit.' : undefined}
        onPlay={audio.onPlay}
        onPause={audio.onPause}
        onSeek={audio.onSeek}
        onRetry={audio.onRetry}
        lang="en"
        speed={audio.speed}
        loop={audio.loop}
        onSpeed={audio.onSpeed}
        onSetA={audio.onSetA}
        onSetB={audio.onSetB}
        onClearLoop={audio.onClearLoop}
      /></fieldset>
    </div>
    <div className={styles.controls}>
      {skips ? <>
        <button type="button" className={styles.skip} disabled={audioFailed} aria-label={`Back ${SKIP_SECONDS} seconds`} onClick={() => seekBy(-SKIP_SECONDS)}><Icon name="back-10" size={20} /></button>
        <button type="button" className={styles.skip} disabled={audioFailed} aria-label={`Forward ${SKIP_SECONDS} seconds`} onClick={() => seekBy(SKIP_SECONDS)}><Icon name="fwd-10" size={20} /></button>
        {audio.onSpeed ? <button type="button" className={`${styles.skip} ${styles.speed}`} disabled={audioFailed} aria-label={`Speed ${formatSpeed(speed)}. Press to change to ${formatSpeed(nextSpeed)}`} onClick={() => audio.onSpeed!(nextSpeed)}>{formatSpeed(speed)}</button> : null}
      </> : null}
      <label className={`listening-next-volume ${styles.control} ${styles.volume}`}>
        <span className={styles.controlName}>Volume</span>
        <input
          type="range" min={0} max={1} step={0.05}
          value={audio.volume}
          aria-label="Volume"
          aria-valuetext={`${Math.round(audio.volume * 100)}%`}
          onChange={(event) => audio.onVolume(Number(event.target.value))}
        />
      </label>
      {textSizeInPaper ? null : textSizeControl}
    </div>
    {audio.element}
    <span className="sr-only" aria-live="polite">
      {audio.policy !== 'practice' && !audio.error && !audio.ended && audio.buffering ? 'Audio loading, slow connection' : ''}
    </span>
  </section>;

  // Always in view: each one means answers are not being kept or the test cannot be sent.
  const notices = isClosedElsewhere ? null : <>
    {nothingSavedAlarm?.visible ? <div id="ft-nothing-saved" role="alert" aria-live="assertive"><Notice kind="error" live="none" action={<Button variant="secondary" size="sm" onClick={nothingSavedAlarm.onResendAll}>Gửi lại toàn bộ</Button>}>
      MÁY CHỦ CHƯA NHẬN ĐƯỢC CÂU TRẢ LỜI NÀO của bạn. Nếu để nguyên, bài này sẽ bị chấm 0. BÁO GIÁM THỊ NGAY và đừng đóng tab.
    </Notice></div> : null}
    {submitBlocked ? <Notice kind="error" lang="en" action={!lease?.closedReason && (unsavedList.length || lease?.stopped) ? <Button variant="secondary" size="sm" onClick={onRetrySaves}>Retry</Button> : undefined}>{submitBlocked}</Notice> : null}
    {lease?.lost && lease.canTakeOver !== false ? <div data-lease-lost><Notice kind="warning" lang="en" action={<Button variant="secondary" size="sm" onClick={lease.onTakeOver} disabled={lease.taking}>{lease.taking ? 'Switching…' : 'Use this tab'}</Button>}>
      This test is open for editing in another tab or window, so this tab is read-only. Your answers here are kept on this device.
    </Notice></div> : null}
  </>;

  const body = <div className={`listening-next-shell listening-next-room ${styles.room}`} data-exam-room-listening>
    <div className={styles.waitLayer} role="status" data-answers-loading>
      {waiting && waitingLong ? <p className={styles.wait}>Loading your saved answers. You can answer in a moment.</p> : null}
    </div>
    {adminPreview ? <aside className="listening-admin-preview" role="status"><strong>Admin preview</strong><span>Preview only. Answers stay in this tab and no test attempt or result is saved.</span></aside> : null}
    {closedElsewhere ? (
      <section className="error-banner" role="alert" data-closed-elsewhere>
        <p>{closedElsewhere.message}</p>
        {(closedElsewhere.resultsHref || !embedded) ? (
          <div className="listening-next-actions">
            {closedElsewhere.resultsHref ? <Button href={closedElsewhere.resultsHref}>View results</Button> : null}
            {!embedded ? <Button variant={closedElsewhere.resultsHref ? 'secondary' : 'primary'} href={backHref}>Back</Button> : null}
          </div>
        ) : null}
      </section>
    ) : terminal ? <section className="error-banner" role="alert"><p>{submit.message}</p><div className="listening-next-actions"><Button href={backHref}>Back</Button></div></section> : null}
    {audio.needsGesture ? <p className={styles.hint}>When you press Play, the recording starts immediately. You cannot pause, rewind or play it again.</p> : null}
    {textSizeInPaper ? textSizeControl : null}
    {divergences.length ? <section className="error-banner" role="alert" data-lease-chooser ref={chooserRef}>
      <p>{divergences.length > 1 ? 'These answers' : 'This answer'} changed in another tab. Choose which to keep; nothing is overwritten until you do.</p>
      <ul>{divergences.map((d) => <li key={d.q}>
        <strong>Question {d.q}</strong>
        <div>This tab: <q>{d.pending || '(blank)'}</q> · Saved: <q>{d.stored || '(blank)'}</q></div>
        <div className="listening-next-actions">
          <Button variant="secondary" disabled={lease!.lost} onClick={() => lease!.onResolve(d.q, 'mine')}>Keep mine</Button>
          <Button variant="secondary" disabled={lease!.lost} onClick={() => lease!.onResolve(d.q, 'stored')}>Use saved answer</Button>
        </div>
      </li>)}</ul>
    </section> : null}
    <div className="ielts-test-paper" id="listening-paper">{renderSection(activeSection)}</div>
  </div>;

  const partIndex = Math.max(0, sectionNums.indexOf(activeSection)) + 1;
  return <ExamRoomShell
    mode="test"
    surface="listening"
    embedded={embedded}
    // The paper shows one Part at a time, so a mock test needs the strip to move between them.
    embeddedNavigator={!terminal}
    isFullTest={isFullTest}
    attemptKey={attemptId || 'admin-preview'}
    title={`Listening · ${title}`}
    subtitle={`${adminPreview ? 'Admin preview · ' : ''}Part ${partIndex} of ${sectionNums.length || 1} · ${listeningAudioStatus(audio)}`}
    timer={null}
    saveStatus={adminPreview || isClosedElsewhere || lease?.lost || (divergences.length && !saving.size) ? { state: 'idle' } : listeningRoomSaveStatus(saving, lastSavedAt, onRetrySaves)}
    sections={sections}
    questions={questions}
    currentQ={currentQuestion ?? undefined}
    onJump={onJump}
    onToggleFlag={onToggleFlag}
    flagsReady={flagsReady}
    notices={notices}
    layout={{ kind: 'single', body, pinned: player, bodyKey: activeSection }}
    submit={embedded || terminal ? undefined : {
      label: 'Submit answers',
      onSubmit: submit.onSubmit,
      disabledReason,
      outcome,
      outcomeMessage: outcome === 'unconfirmed_manual' ? submit.message : undefined,
      onRetry: submit.onRetry,
    }}
    exit={{
      href: backHref,
      flush,
      losesWork: () => !terminal && !lease?.closedReason && (saveStates.size > 0 || divergences.length > 0 || !!lease?.holdsWork?.()),
      // FR-011: the full test says it in the leave box (CR #2557 F3).
      note: isFullTest && !terminal ? AWAY_NOTE : undefined,
      abandon: abandon && !terminal ? { onAbandon: abandon } : undefined,
    }}
    ownerKey={ownerKey}
    session={session}
    onSessionExpired={adminPreview ? undefined : { saveLocalCopy, returnUrl: typeof window === 'undefined' ? '' : window.location.pathname + window.location.search }}
    tabGuard={adminPreview || !attemptId || !tabGuardEnabled ? undefined : { reloadFromServer, onWriteRightChange }}
  />;
}
