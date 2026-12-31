'use client';

// EXAMREAD-0067 T001 (G08-T07): the exam-room branch of the Reading player.
// `ReadingExamSession` keeps every request, hook and handler; when
// `examRoomEnabled('reading')` is on it renders these pieces instead of its own
// top bar, palette and window.confirm/prompt. Nothing here calls an API.
//   FR-003 top bar: "Reading · <title>" and "Passage i of n", never an email
//   FR-005 prestart: "Start a new attempt" box in the page; an attempt that ran
//          past its submit deadline offers only "Start a new attempt"
//   FR-006/FR-007 two panes and the question strip come from the frame
//   FR-022 locked test: password field in the page, no window.prompt
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';

import { ExamRoomShell } from '@/components/exam-room/exam-room-shell';
import type {
  ExamRoomQuestion, ExamRoomSaveStatus, ExamRoomSection, ExamRoomSession, ExamRoomSubmit, ExamRoomTimer,
} from '@/components/exam-room/types';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import {
  HOMEWORK_DONE_ERROR_COPY,
  HOMEWORK_DONE_LOADING_COPY,
  homeworkDoneMessage,
  type HomeworkDoneViewState,
} from '@/lib/use-homework-done';
import styles from './reading-exam-room.module.css';
// Tokens, base.css and fonts come from LegacyRoomRoot (lazyLegacyRoom in the session).

export const READING_ROOM_SURFACE = 'reading' as const;

/** Shown in the "Start a new attempt" box when the new attempt could not be started (no connection, server error). */
export const READING_START_FAILED_COPY = 'Could not connect. Your current attempt is still there.';
/** Shown when the server could not be read back either, so nothing is known about the current attempt (H81). */
export const READING_START_UNREACHABLE_COPY = 'Could not connect. Check your connection and try again.';

export const READING_OVERDUE_COPY = 'Your previous attempt ran out of time and was not submitted. It has no score.';

export interface ReadingRoomOptionsState {
  open: boolean;
  onOpen(open: boolean): void;
  size: string;
  onSize(value: string): void;
  theme: string;
  /** Left out in a full test, which has no colour choice. */
  onTheme?(value: string): void;
}

/** A local answer that differs from the saved one and was never sent on its own. */
export interface ReadingAskItem { qNum: number; local: string; saved: string }

export interface ReadingExamRoomProps {
  title: string;
  /** "Passage i of n". */
  subtitle: string;
  isFullTest: boolean;
  embedded: boolean;
  /** Admin preview: nothing is saved, no submit, no tab lock. */
  preview: boolean;
  attemptKey: string;
  ownerKey: string;
  exitHref: string;
  timer: ExamRoomTimer;
  saveStatus: ExamRoomSaveStatus;
  sections: ExamRoomSection[];
  questions: ExamRoomQuestion[];
  currentQ?: number;
  onJump(q: number): void;
  onToggleFlag(q: number): void;
  flagsReady: boolean;
  passage: ReactNode;
  questionPane: ReactNode;
  submit?: ExamRoomSubmit;
  flush(): Promise<{ unsaved: number }>;
  losesWork(): boolean;
  session: ExamRoomSession;
  secureCopy(): boolean;
  reloadFromServer(): Promise<unknown>;
  onWriteRightChange(canWrite: boolean): void;
  ask: ReadingAskItem[];
  onAskChoice(item: ReadingAskItem, choice: 'use-local' | 'keep-saved'): void;
  clockRefreshFailed?: boolean;
  onRetryClockRefresh?(): void;
  /** Preview strip, review-flag status and other notes at the top of the passage. */
  notes?: ReactNode;
  options: ReadingRoomOptionsState;
}

function AskPanel({ ask, onAskChoice }: Pick<ReadingExamRoomProps, 'ask' | 'onAskChoice'>) {
  if (!ask.length) return null;
  return (
    <Notice kind="warning" lang="en" title="Some answers on this device differ from the saved ones">
      <ul>
        {ask.map((item) => (
          <li key={item.qNum}>
            Question {item.qNum}: on this device “{item.local || '(blank)'}”, saved “{item.saved || '(blank)'}”.{' '}
            <Button size="sm" onClick={() => onAskChoice(item, 'use-local')}>Use this device</Button>{' '}
            <Button size="sm" variant="secondary" onClick={() => onAskChoice(item, 'keep-saved')}>Keep saved</Button>
          </li>
        ))}
      </ul>
    </Notice>
  );
}

/** Text size and colours. Opening it takes the focus; Escape closes it before anything else that listens for Escape. */
function ReadingRoomOptions({ options, buttonRef }: { options: ReadingRoomOptionsState; buttonRef: RefObject<HTMLButtonElement | null> }) {
  const { size, onSize, theme, onTheme, onOpen } = options;
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => { panelRef.current?.querySelector('select')?.focus(); }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // A box open over the room, or an input method still composing, has the key first.
      if (event.key !== 'Escape' || event.isComposing || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const active = document.activeElement;
      onOpen(false);
      // Someone typing an answer or a note keeps their place.
      if (!active || active === document.body || panelRef.current?.contains(active)) buttonRef.current?.focus();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [buttonRef, onOpen]);
  return (
    <aside ref={panelRef} className={styles.options} aria-label="Reading display options" lang="en">
      <label className={styles.option}><span>Text size</span>{' '}
        <select value={size} onChange={(event) => onSize(event.target.value)}>
          <option value="small">Small</option><option value="medium">Medium</option><option value="large">Large</option>
        </select></label>
      {onTheme ? <label className={styles.option}><span>Colour theme</span>{' '}
        <select value={theme} onChange={(event) => onTheme(event.target.value)}>
          <option value="default">Default</option><option value="cream">Black on cream</option><option value="dark">White on black</option><option value="yellow-on-blue">Yellow on blue</option>
        </select></label> : null}
    </aside>
  );
}

export function ReadingExamRoom(props: ReadingExamRoomProps) {
  const {
    title, subtitle, isFullTest, embedded, preview, attemptKey, ownerKey, exitHref, timer, saveStatus, sections, questions,
    currentQ, onJump, onToggleFlag, flagsReady, passage, questionPane, submit, flush, losesWork, session, secureCopy,
    reloadFromServer, onWriteRightChange, ask, onAskChoice, clockRefreshFailed, onRetryClockRefresh, notes, options,
  } = props;
  const optionsButton = useRef<HTMLButtonElement>(null);
  const toggle = { ref: optionsButton, 'aria-expanded': options.open, onClick: () => options.onOpen(!options.open) };
  // `.exam-tool` is drawn for the dark top bar; the question strip of a mock test has the paper's colours.
  const toolbar = embedded
    ? <Button variant="secondary" {...toggle}>Options</Button>
    : <button className="exam-tool" type="button" {...toggle}>Options</button>;
  const layoutLeft = (
    <>
      {notes}
      {clockRefreshFailed && onRetryClockRefresh ? (
        <Notice
          kind="warning"
          lang="en"
          live="alert"
          action={<Button size="sm" variant="secondary" onClick={onRetryClockRefresh}>Try again</Button>}
        >
          {READING_START_UNREACHABLE_COPY}
        </Notice>
      ) : null}
      <AskPanel ask={ask} onAskChoice={onAskChoice} />
      {passage}
    </>
  );
  return (
    <div data-exam-room-surface={READING_ROOM_SURFACE} className={styles.room}>
      <ExamRoomShell
        mode="test"
        surface={READING_ROOM_SURFACE}
        embedded={embedded}
        embeddedNavigator
        isFullTest={isFullTest}
        toolbar={toolbar}
        notices={options.open ? <ReadingRoomOptions options={options} buttonRef={optionsButton} /> : null}
        attemptKey={attemptKey}
        title={`Reading · ${title}`}
        subtitle={subtitle}
        timer={timer}
        saveStatus={saveStatus}
        sections={sections}
        questions={questions}
        currentQ={currentQ}
        onJump={onJump}
        onToggleFlag={onToggleFlag}
        flagsReady={flagsReady}
        layout={{ kind: 'split', left: layoutLeft, right: questionPane, leftLabel: 'Reading passage', rightLabel: 'Questions', leftKey: subtitle }}
        submit={preview || embedded ? undefined : submit}
        exit={{ href: exitHref, flush, losesWork }}
        ownerKey={ownerKey}
        onSessionExpired={{ saveLocalCopy: secureCopy, returnUrl: typeof window === 'undefined' ? '/' : `${window.location.pathname}${window.location.search}` }}
        session={session}
        tabGuard={preview ? undefined : { reloadFromServer, onWriteRightChange }}
      />
    </div>
  );
}

/** Every screen outside the room itself: loading, error, password, pre-start, phone block, sealed. */
export function ReadingRoomScreen({ children }: { children: ReactNode }) {
  return <main className={`exam-state-shell reading-next-state ${styles.screen}`} data-exam-room-surface={READING_ROOM_SURFACE}>{children}</main>;
}

export function ReadingRoomPrestart(props: {
  title: string;
  meta: string;
  backHref: string;
  resumeAvailable: boolean;
  /** `submit_deadline_passed` of the attempt in progress; a missing field is `false`. */
  overdue: boolean;
  allowNewAttempt?: boolean;
  /** Another open attempt that a start closes (D-1245): asked first when this page has nothing to resume. */
  startQuestion?: { title: string; body: string; confirm: string; cancel: string } | null;
  /** Added to the question of "Start a new attempt". */
  startWarning?: string;
  /** Not 0: the server refused a start that would close more than the learner agreed to; the box opens by itself. */
  askAgain?: number;
  homeworkDone?: HomeworkDoneViewState;
  onResume(): void;
  /**
   * Start a fresh attempt. A promise resolving `false` means it could not start and the current attempt is
   * untouched: the box stays open and says so (H64). `'unreachable'` means it could not start and nothing could
   * be read back either (offline): the box stays open with a neutral message (H81).
   * `'changed'`: refused, and `askAgain` puts the new question in the box.
   */
  onStart(): void | Promise<boolean | 'unreachable' | 'changed'>;
}) {
  const { title, meta, backHref, resumeAvailable, overdue, allowNewAttempt = true, startQuestion = null, startWarning = '', askAgain = 0, homeworkDone, onResume, onStart } = props;
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startFailed, setStartFailed] = useState<false | 'kept' | 'unreachable'>(false);
  const asks = resumeAvailable || Boolean(startQuestion);
  useEffect(() => { if (askAgain) setConfirmOpen(asks); }, [askAgain, asks]);
  const question = startQuestion?.body ?? `Your current attempt will be discarded and replaced.${startWarning ? ` ${startWarning}` : ''}`;
  const closeBox = () => { if (!starting) { setConfirmOpen(false); setStartFailed(false); } };
  const confirmStart = () => {
    if (starting) return;
    setStarting(true);
    setStartFailed(false);
    // A rejected promise counts as "could not start" like `false`: the box stays open and says so.
    (async () => onStart())().catch(() => false).then((ok) => {
      setStarting(false);
      if (ok === false) setStartFailed('kept'); else if (ok === 'unreachable') setStartFailed('unreachable'); else if (ok !== 'changed') setConfirmOpen(false);
    });
  };
  const hwStatus = !resumeAvailable ? homeworkDone?.status : undefined;
  const hwDone = hwStatus === 'done' && homeworkDone?.attempt && homeworkDone.resultsHref ? homeworkDone : null;
  const hwLoading = hwStatus === 'loading';
  const hwError = hwStatus === 'error' ? homeworkDone : null;
  return (
    <ReadingRoomScreen>
      <div className="exam-card">
        <h1 className="exam-card__title">{title}</h1>
        <div className="exam-card__meta">{meta}</div>
        {overdue ? <Notice kind="warning" lang="en">{READING_OVERDUE_COPY}</Notice> : null}
        {hwDone ? <Notice kind="info" lang="en">{homeworkDoneMessage(hwDone.attempt!)}</Notice> : null}
        {hwLoading ? <p className="exam-card__note" role="status">{HOMEWORK_DONE_LOADING_COPY}</p> : null}
        {hwError ? (
          <Notice kind="warning" lang="en" action={<Button variant="secondary" onClick={hwError.retry}>Retry</Button>}>
            {HOMEWORK_DONE_ERROR_COPY}
          </Notice>
        ) : null}
        <div className="exam-rules"><h3>Before you start</h3><ul><li>The timer runs continuously once you start.</li><li>Your answers are saved automatically.</li><li>Reloading the page resumes your current attempt.</li><li>Your answers are submitted automatically when time runs out.</li></ul></div>
        <div className="reading-next-prestart-actions">
          <Button variant="secondary" href={backHref}>Back</Button>
          {resumeAvailable && !overdue ? <Button onClick={onResume}>Continue</Button> : null}
          {hwDone ? (
            <>
              <Button href={hwDone.resultsHref!}>View results</Button>
              {allowNewAttempt ? (
                <Button variant="secondary" onClick={startQuestion ? () => setConfirmOpen(true) : onStart}>Start a new attempt</Button>
              ) : null}
            </>
          ) : !allowNewAttempt || hwLoading ? null : overdue || !resumeAvailable
            ? <Button onClick={startQuestion ? () => setConfirmOpen(true) : onStart}>{overdue ? 'Start a new attempt' : 'Start test'}</Button>
            : <Button variant="secondary" onClick={() => setConfirmOpen(true)}>Start a new attempt</Button>}
        </div>
      </div>
      <ConfirmDialog
        open={confirmOpen}
        tone="warning"
        lang="en"
        title={startQuestion?.title ?? 'Start a new attempt?'}
        body={startFailed
          ? <>{question}<br /><strong role="alert">{startFailed === 'unreachable' ? READING_START_UNREACHABLE_COPY : READING_START_FAILED_COPY}</strong></>
          : question}
        confirmLabel={startQuestion?.confirm ?? 'Start a new attempt'}
        cancelLabel={startQuestion?.cancel ?? 'Continue current attempt'}
        emphasis="cancel"
        busy={starting}
        onConfirm={confirmStart}
        onCancel={closeBox}
      />
    </ReadingRoomScreen>
  );
}

export function ReadingRoomPassword(props: { wrong: boolean; backHref: string; onUnlock(value: string): void }) {
  const [value, setValue] = useState('');
  const wrongId = useId();
  return (
    <ReadingRoomScreen>
      <div className="exam-card">
        <h1 className="exam-card__title">This test is locked</h1>
        <form className={styles.password} onSubmit={(event) => { event.preventDefault(); if (value.trim()) props.onUnlock(value.trim()); }}>
          <label className={styles.passwordField}>
            <span>Test password</span>
            <input
              type="password"
              autoComplete="off"
              value={value}
              aria-invalid={props.wrong || undefined}
              aria-describedby={props.wrong ? wrongId : undefined}
              onChange={(event) => setValue(event.target.value)}
            />
          </label>
          {props.wrong ? <p id={wrongId} role="alert" className={styles.passwordWrong}>That password is not correct.</p> : null}
          <div className="reading-next-prestart-actions">
            <Button variant="secondary" href={props.backHref}>Back</Button>
            <Button type="submit" disabled={!value.trim()}>Unlock</Button>
          </div>
        </form>
      </div>
    </ReadingRoomScreen>
  );
}

export const READING_SEALED_COPY = 'Reading answers collected. Waiting for the next section…';

export function ReadingRoomState(props: { kind: 'loading' | 'error' | 'sealed'; message?: string; backHref: string; onRetry?(): void; links?: Array<{ href: string; label: string }> | null }) {
  // FR-016: the sealed screen keeps the words the legacy page shows (mock sittings move on from here).
  if (props.kind === 'sealed') return <ReadingRoomScreen><PageState kind="empty" label="Reading" title={READING_SEALED_COPY} /></ReadingRoomScreen>;
  if (props.kind === 'loading') return <ReadingRoomScreen><PageState kind="loading" title="Đang tải bài thi…" /></ReadingRoomScreen>;
  return (
    <ReadingRoomScreen>
      <PageState
        kind="error"
        title={props.message || 'Đã xảy ra lỗi'}
        action={<div className={styles.stateActions}>{props.links
          ? props.links.map((link, index) => <Button key={link.href} variant={index ? 'secondary' : 'primary'} href={link.href}>{link.label}</Button>)
          : <><Button onClick={props.onRetry}>Thử lại</Button><Button variant="secondary" href={props.backHref}>Về danh sách đề</Button></>}</div>}
      />
    </ReadingRoomScreen>
  );
}
