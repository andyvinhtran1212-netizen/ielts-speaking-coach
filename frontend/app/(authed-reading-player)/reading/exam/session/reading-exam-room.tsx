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
import { useState, type ReactNode } from 'react';

import { ExamRoomShell } from '@/components/exam-room/exam-room-shell';
import type {
  ExamRoomQuestion, ExamRoomSaveStatus, ExamRoomSection, ExamRoomSession, ExamRoomSubmit, ExamRoomTimer,
} from '@/components/exam-room/types';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import styles from './reading-exam-room.module.css';
// Tokens, base.css and fonts come from LegacyRoomRoot (lazyLegacyRoom in the session).

export const READING_ROOM_SURFACE = 'reading' as const;

/** Shown in the "Start a new attempt" box when the new attempt could not be started (no connection, server error). */
export const READING_START_FAILED_COPY = 'Could not connect. Your current attempt is still there.';
/** Shown when the server could not be read back either, so nothing is known about the current attempt (H81). */
export const READING_START_UNREACHABLE_COPY = 'Could not connect. Check your connection and try again.';

export const READING_OVERDUE_COPY = 'Your previous attempt ran out of time and was not submitted. It has no score.';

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
  /** Preview strip, review-flag status and other notes above the panes. */
  notes?: ReactNode;
  /** The Options button for the top bar; its panel is `notes`. */
  toolbar?: ReactNode;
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

export function ReadingExamRoom(props: ReadingExamRoomProps) {
  const {
    title, subtitle, isFullTest, embedded, preview, attemptKey, ownerKey, exitHref, timer, saveStatus, sections, questions,
    currentQ, onJump, onToggleFlag, flagsReady, passage, questionPane, submit, flush, losesWork, session, secureCopy,
    reloadFromServer, onWriteRightChange, ask, onAskChoice, clockRefreshFailed, onRetryClockRefresh, notes, toolbar,
  } = props;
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
        isFullTest={isFullTest}
        toolbar={toolbar}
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

function RoomScreen({ children }: { children: ReactNode }) {
  return <main className="exam-state-shell reading-next-state" data-exam-room-surface={READING_ROOM_SURFACE}>{children}</main>;
}

export function ReadingRoomPrestart(props: {
  title: string;
  meta: string;
  backHref: string;
  resumeAvailable: boolean;
  /** `submit_deadline_passed` of the attempt in progress; a missing field is `false`. */
  overdue: boolean;
  allowNewAttempt?: boolean;
  onResume(): void;
  /**
   * Start a fresh attempt. A promise resolving `false` means it could not start and the current attempt is
   * untouched: the box stays open and says so (H64). `'unreachable'` means it could not start and nothing could
   * be read back either (offline): the box stays open with a neutral message (H81).
   */
  onStart(): void | Promise<boolean | 'unreachable'>;
}) {
  const { title, meta, backHref, resumeAvailable, overdue, allowNewAttempt = true, onResume, onStart } = props;
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startFailed, setStartFailed] = useState<false | 'kept' | 'unreachable'>(false);
  const closeBox = () => { if (!starting) { setConfirmOpen(false); setStartFailed(false); } };
  const confirmStart = () => {
    if (starting) return;
    setStarting(true);
    setStartFailed(false);
    // A rejected promise counts as "could not start" like `false`: the box stays open and says so.
    (async () => onStart())().catch(() => false).then((ok) => {
      setStarting(false);
      if (ok === false) setStartFailed('kept'); else if (ok === 'unreachable') setStartFailed('unreachable'); else setConfirmOpen(false);
    });
  };
  return (
    <RoomScreen>
      <div className="exam-card">
        <h1 className="exam-card__title">{title}</h1>
        <div className="exam-card__meta">{meta}</div>
        {overdue ? <Notice kind="warning" lang="en">{READING_OVERDUE_COPY}</Notice> : null}
        <div className="exam-rules"><h3>Before you start</h3><ul><li>The timer runs continuously once you start.</li><li>Your answers are saved automatically.</li><li>Reloading the page resumes your current attempt.</li><li>Your answers are submitted automatically when time runs out.</li></ul></div>
        <div className="reading-next-prestart-actions">
          <Button variant="secondary" href={backHref}>Back</Button>
          {resumeAvailable && !overdue ? <Button onClick={onResume}>Continue</Button> : null}
          {!allowNewAttempt ? null : overdue || !resumeAvailable
            ? <Button onClick={onStart}>{overdue ? 'Start a new attempt' : 'Start test'}</Button>
            : <Button variant="secondary" onClick={() => setConfirmOpen(true)}>Start a new attempt</Button>}
        </div>
      </div>
      <ConfirmDialog
        open={confirmOpen}
        tone="warning"
        lang="en"
        title="Start a new attempt?"
        body={startFailed
          ? <>Your current attempt will be discarded and replaced.<br /><strong role="alert">{startFailed === 'unreachable' ? READING_START_UNREACHABLE_COPY : READING_START_FAILED_COPY}</strong></>
          : 'Your current attempt will be discarded and replaced.'}
        confirmLabel="Start a new attempt"
        cancelLabel="Continue current attempt"
        emphasis="cancel"
        busy={starting}
        onConfirm={confirmStart}
        onCancel={closeBox}
      />
    </RoomScreen>
  );
}

export function ReadingRoomPassword(props: { wrong: boolean; backHref: string; onUnlock(value: string): void }) {
  const [value, setValue] = useState('');
  return (
    <RoomScreen>
      <div className="exam-card">
        <h1 className="exam-card__title">This test is locked</h1>
        <form onSubmit={(event) => { event.preventDefault(); if (value.trim()) props.onUnlock(value.trim()); }}>
          <label>
            <span>Test password</span>{' '}
            <input type="password" autoComplete="off" value={value} onChange={(event) => setValue(event.target.value)} />
          </label>
          {props.wrong ? <p role="alert">That password is not correct.</p> : null}
          <div className="reading-next-prestart-actions">
            <Button variant="secondary" href={props.backHref}>Back</Button>
            <Button type="submit" disabled={!value.trim()}>Unlock</Button>
          </div>
        </form>
      </div>
    </RoomScreen>
  );
}

export const READING_SEALED_COPY = 'Reading answers collected. Waiting for the next section…';

export function ReadingRoomState(props: { kind: 'loading' | 'error' | 'sealed'; message?: string; backHref: string; onRetry?(): void }) {
  // FR-016: the sealed screen keeps the words the legacy page shows (mock sittings move on from here).
  if (props.kind === 'sealed') return <RoomScreen><PageState kind="empty" label="Reading" title={READING_SEALED_COPY} /></RoomScreen>;
  if (props.kind === 'loading') return <RoomScreen><PageState kind="loading" title="Đang tải bài thi…" /></RoomScreen>;
  return (
    <RoomScreen>
      <PageState
        kind="error"
        title={props.message || 'Đã xảy ra lỗi'}
        action={<><Button onClick={props.onRetry}>Thử lại</Button>{' '}<Button variant="secondary" href={props.backHref}>Về danh sách đề</Button></>}
      />
    </RoomScreen>
  );
}
