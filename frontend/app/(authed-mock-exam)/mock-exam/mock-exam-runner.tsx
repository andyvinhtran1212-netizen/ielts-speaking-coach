'use client';

import { withDeadline } from '@/lib/request-with-timeout.mjs';
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'next/navigation';

import { ExamImage, type ExamImageRefresh } from '@/components/exam-room/exam-image';
import { FullTestNarrowNotice } from '@/components/exam-room/full-test-narrow-notice';
import { lazyLegacyRoom } from '@/components/exam-room/lazy-legacy-room';
import { FullTestPhoneBlock } from '@/components/exam-room/full-test-phone-block';
import { MockPostTestCapture, type CaptureEnvelope } from '@/components/mock-post-test-capture';
import { useAuth } from '@/lib/auth/auth-provider';
import { coreOperationRequest } from '@/lib/core-operation-intent.mjs';
import { createClockWatch } from '@/lib/clock-jump.mjs';
import { examRoomEnabled } from '@/lib/exam-room/flags.mjs';
import { useFullTestGate } from '@/lib/use-full-test-gate';
import {
  MOCK_START_NEEDS_WIDE,
  MOCK_LIVE_STATUSES,
  MOCK_OPEN_BLOCK_COPY,
  MOCK_SECTION_LABELS,
  MOCK_SUBMIT_AUTO_RETRIES,
  MOCK_WRITING_GUIDANCE,
  MOCK_WRITING_TIME_SHARE_TOTAL,
  canDiscardWritingDrafts,
  chooseWritingDraft,
  configuredMockSections,
  formatMockTime,
  holdBlockedMockSubmit,
  isMockSubmitSettled,
  keptFinalWriting,
  mockBlockingSitting,
  mockExamParams,
  mockExamView,
  mockFrameQuestions,
  mockOpenRefusal,
  mockPlayerHref,
  mockSpeakingHref,
  mockSpeakingTopic,
  mockSubmitOutcome,
  mockWordCount,
  mockWritingTasks,
  mockWritingTimeAllocation,
  normalizeIntegrity,
  normalizeMockExamState,
  parseLocalWritingDraft,
  replayBlockedMockSubmit,
  selfPacedView,
  submittedAtFor,
} from '@/lib/mock-exam-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';

import type { MockExamRoomProps, MockSubmitTrack } from './mock-exam-room';
import type { MockWritingBridge } from './mock-writing-room';

// The room and its look (--av2-* tokens, base.css, fonts) load only when the flag is on;
// this route group's layout has none of them.
const MockExamRoom = lazyLegacyRoom<MockExamRoomProps>(() => import('./mock-exam-room').then((m) => m.MockExamRoom));

export type Section = 'listening' | 'reading' | 'writing';
/** Why the server did not seat the learner: their other live sitting, or its own words. */
export type MockOpenBlock =
  | { kind: 'other-test'; sittingId: string; name: string | null }
  | { kind: 'denied'; note: string | null };
export type ConnectionState = null | 'offline' | 'submitting' | 'submit_failed';
type SaveCue = 'idle' | 'saving' | 'saved' | 'failed';
type Layout = 'left' | 'right' | 'top' | 'bottom';
type PendingCapture = {
  section: 'reading' | 'listening';
  envelope: CaptureEnvelope;
};

export interface MockState {
  sitting: {
    id: string;
    userId: string | null;
    status: string;
    listeningAttemptId: string | null;
    readingAttemptId: string | null;
    listeningSubmittedAt: string | null;
    readingSubmittedAt: string | null;
    writingSubmittedAt: string | null;
    writingSubmission: Record<'task1' | 'task2', { text: string; submittedAt: string | null }>;
  };
  exam: {
    listeningTestId: string | null;
    readingTestCode: string | null;
    examTitle?: string;
    readingTitle: string;
    writingTask1: Prompt | null;
    writingTask2: Prompt | null;
    /** Slots the exam set; null or absent when the server does not say. */
    writingTasksSet?: ReadonlyArray<'task1' | 'task2'> | null;
    speakingTopicSet: Record<string, unknown>;
    hasSpeaking?: boolean;
    writingMinutes: number;
    reviewSlaDays: number;
  };
  examMode: 'sequential' | 'retake';
  assignedSkills: Section[] | null;
  activeSection: Section | 'not_started' | 'done';
  collectedSection: Section | null;
  sectionTimeLeftSeconds: number | null;
  sectionDurationSeconds: number | null;
  /** EXAMMOCK-0071 FR-014: back-to-back state of a self-paced sitting, else null. */
  selfPaced?: MockSelfPaced | null;
  /** Mục 847 (D-1075): active/expired Speaking Part 1 summary from server. */
  speakingResume?: {
    hasInProgress: boolean;
    expiredRestart: boolean;
    sessionId: string | null;
  } | null;
}

export interface MockSelfPaced {
  state: 'not_started' | 'in_progress' | 'submitted' | 'missed';
  startedAt: string | null;
  expectedEndAt: string | null;
  currentSection: Section | null;
  /** > 0 only inside a gap before the current section opens. */
  startsInSeconds: number;
  gapSeconds: number;
  openUntil: string | null;
  totalSeconds: number;
  sections: ReadonlyArray<{ section: Section; status: string; startedAt: string | null; endsAt: string | null }>;
}

interface Prompt {
  taskType: string | null;
  title: string;
  promptText: string;
  promptImageUrl: string | null;
  promptImageLookupFailed: boolean;
}

interface WritingBridge {
  flush(): Promise<void>;
  finalize(): Promise<{ task1_text: string; task2_text: string }>;
  /** Text in the boxes the server has not acknowledged, before a final submit reads them. */
  hasUnsavedText(): boolean;
}

const POLL_MS = 8_000;
/** The server refuses a section handed in with more time than this left (`_EARLY_SUBMIT_GRACE_SECONDS`). */
const TIME_UP_GRACE_SECONDS = 5;
/** The question about the time before a timed submit waits this long, in both rooms: a silent server must not hold the submit. */
const TIME_CHECK_DEADLINE_MS = 5_000;
/** After the device clock jumped, a failed state read is tried again this often. */
const CLOCK_REREAD_MS = 5_000;
const WARN_SECONDS = 120;
const EMBED_FLUSH_TIMEOUT_MS = 8_000;
/** Two sends started by a returning connection are at least this far apart. */
const RECONNECT_SUBMIT_GAP_MS = 8_000;
const SUBMIT_RETRY_DELAYS = [2_000, 5_000, 10_000, 20_000] as const;
const CONNECTION_MESSAGES: Record<Exclude<ConnectionState, null>, string> = {
  offline: 'Connection lost. Your answers are still in this tab. Keep it open without reloading; saving will retry automatically.',
  submitting: 'Submitting answers. The connection is unstable; retrying…',
  submit_failed: 'Answers have not been submitted. Keep this tab open while submission retries. The invigilator can collect your saved answers.',
};

/**
 * Request helpers of the runner. Flag off: the exact calls of today. Flag on
 * (EXAMMOCK-0071 FR-012): every call passes `{ noRedirect: true }`, so a 401
 * throws instead of leaving the page before the Writing copy is kept.
 * Flag off, sends pass `{ rejectUnauthorized: true }`: the shared sign-in box
 * still opens, but a 401 throws too, so it is never taken for a kept answer.
 */
export const REQUEST_DEADLINE_MS = 30_000;
/**
 * The invigilator waits 15 seconds for the last answers, a tab learns of it up
 * to 8 seconds late, and the hand-in and its acknowledgement still need a second
 * try. The server replays both.
 */
export const HAND_IN_DEADLINE_MS = 4_000;
/** Older page: pause before a collection the server refused with a 401 is tried again. */
const SIGNED_OUT_RETRY_MS = 5_000;
/** Under the 8-second poll, so one swallowed read never costs a whole collection. */
export const STATE_DEADLINE_MS = 7_000;
function bounded<T>(run: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal, timeoutMs = REQUEST_DEADLINE_MS): Promise<T> {
  const controller = new AbortController();
  if (outer?.aborted) controller.abort();
  outer?.addEventListener('abort', () => controller.abort(), { once: true });
  return withDeadline(run(controller.signal), { timeoutMs, message: 'Request timed out.', onTimeout: () => controller.abort() }) as Promise<T>;
}
export function mockRunnerApi(noRedirect: boolean) {
  const handIns = new Map<string, { open: Set<Promise<unknown>>; owed: boolean; late: { reply: unknown; at: number } | null }>();
  const opts = (signal?: AbortSignal, keepalive?: boolean) => ({
    ...(signal ? { signal } : {}), ...(keepalive !== undefined ? { keepalive } : {}), ...(noRedirect ? { noRedirect: true } : { rejectUnauthorized: true }),
  });
  return {
    get<T = unknown>(path: string, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
      if (noRedirect) return bounded((own) => window.api.getWith<T>(path, undefined, opts(own)), signal, timeoutMs);
      if (signal) return window.api.getWith<T>(path, undefined, { signal });
      return window.api.get<T>(path);
    },
    post<T = unknown>(path: string, body: unknown, headers?: Record<string, string>, timeoutMs?: number): Promise<T> {
      if (noRedirect) return bounded((own) => window.api.postWith<T>(path, body, headers, opts(own)), undefined, timeoutMs);
      return window.api.postWith<T>(path, body, headers, opts());
    },
    /**
     * A hand-in the deadline gives up on is not cancelled: on a slow line it may
     * still arrive, and its answer then settles the next try, also when it came
     * in the pause between the two.
     */
    handIn<T = unknown>(path: string, body: unknown): Promise<T> {
      if (!noRedirect) return window.api.postWith<T>(path, body, undefined, opts());
      const key = `${path} ${JSON.stringify(body)}`;
      const line = handIns.get(key) || { open: new Set<Promise<unknown>>(), owed: false, late: null };
      handIns.set(key, line);
      const { late } = line;
      line.late = null;
      line.owed = false;
      // Only for the retry that follows at once: a later collection asks the server.
      if (late && Date.now() - late.at < HAND_IN_DEADLINE_MS) return Promise.resolve(late.reply as T);
      const earlier = [...line.open];
      const own = window.api.postWith<T>(path, body, undefined, opts());
      line.open.add(own);
      const first = new Promise<T>((resolve, reject) => {
        own.then(resolve, reject);
        for (const request of earlier) request.then((reply) => resolve(reply as T), () => {});
      });
      own.then((reply) => {
        line.open.delete(own);
        if (line.owed) line.late = { reply, at: Date.now() };
      }, () => { line.open.delete(own); });
      return (withDeadline(first, { timeoutMs: HAND_IN_DEADLINE_MS, message: 'Request timed out.' }) as Promise<T>)
        .catch((caught: unknown) => { line.owed = Boolean((caught as { timeout?: boolean })?.timeout); throw caught; });
    },
    postWith<T = unknown>(path: string, body: unknown, options: { signal?: AbortSignal; keepalive?: boolean }): Promise<T> {
      if (noRedirect) return bounded((own) => window.api.postWith<T>(path, body, undefined, opts(own, options.keepalive)), options.signal);
      return window.api.postWith<T>(path, body, undefined, opts(options.signal, options.keepalive));
    },
  };
}

function statusOf(caught: unknown) {
  if (!caught || typeof caught !== 'object' || !('status' in caught)) return null;
  const status = Number((caught as { status?: unknown }).status);
  return Number.isFinite(status) ? status : null;
}

function isAbort(caught: unknown) {
  return caught instanceof DOMException && caught.name === 'AbortError';
}

function userMessage(caught: unknown, fallback: string) {
  const status = statusOf(caught);
  if (status === 401) return 'Your session has expired. Please sign in again.';
  if (status === 403) return 'You no longer have access to this attempt. Contact your invigilator.';
  if (status === 404) return 'Attempt not found. Contact your invigilator.';
  if (status === 409) return 'The test status has changed. Synchronising…';
  return fallback;
}

function isTransient(caught: unknown) {
  const status = statusOf(caught);
  return status == null || status === 408 || status === 425 || status === 429 || status >= 500;
}

async function retryIdempotent<T>(operation: () => Promise<T>) {
  const delays = [400, 1_200, 3_000];
  let last: unknown;
  for (let index = 0; index <= delays.length; index += 1) {
    try { return await operation(); } catch (caught) {
      last = caught;
      if (!isTransient(caught) || index === delays.length) throw caught;
      await new Promise((resolve) => window.setTimeout(resolve, delays[index]));
    }
  }
  throw last;
}

function localDraftKey(sittingId: string, task: 'task1' | 'task2') {
  return `mock-writing:${sittingId}:${task}`;
}

function readLocalDraft(sittingId: string, task: 'task1' | 'task2') {
  try { return parseLocalWritingDraft(localStorage.getItem(localDraftKey(sittingId, task))); }
  catch { return null; }
}

function writeLocalDraft(sittingId: string, task: 'task1' | 'task2', text: string, synced: boolean) {
  try {
    localStorage.setItem(localDraftKey(sittingId, task), JSON.stringify({ text, ts: Date.now(), synced }));
    return true;
  } catch { return false; }
}

function clearLocalDrafts(sittingId: string) {
  try {
    localStorage.removeItem(localDraftKey(sittingId, 'task1'));
    localStorage.removeItem(localDraftKey(sittingId, 'task2'));
  } catch {}
}

function LoadingCard({ children }: { children: string }) {
  return <div className="me-center me-muted me-loading" role="status">{children}</div>;
}

export function MockExamRunnerLoading() {
  return <LoadingCard>Đang tải bài thi…</LoadingCard>;
}

export function ErrorCard({ message, retry, back }: { message: string; retry?: () => void; back?: { href: string; label: string } }) {
  return (
    <main className="me-center">
      <section className="me-card me-status-card" role="alert">
        <div className="me-status-icon" aria-hidden="true">!</div>
        <h1 className="me-h1">Unable to open the test</h1>
        <p className="me-muted">{message}</p>
        {retry ? <button className="av-button av-button-primary" type="button" onClick={retry}>Retry</button> : null}
        {back ? <a className="av-button av-button-primary" href={back.href}>{back.label}</a> : null}
      </section>
    </main>
  );
}

function OpenBlockCard({ block, retry }: { block: MockOpenBlock; retry: () => void }) {
  const copy = MOCK_OPEN_BLOCK_COPY;
  const other = block.kind === 'other-test';
  const vi = other ? copy.otherVi : block.note;
  return (
    <main className="me-center">
      <section className="me-card me-status-card" role="alert">
        <div className="me-status-icon" aria-hidden="true">!</div>
        <h1 className="me-h1">{other ? copy.otherTitle : 'Unable to open the test'}</h1>
        <p className="me-muted">{other ? copy.otherBody(block.name) : copy.denied}</p>
        {vi ? <p className="me-muted" lang="vi">{vi}</p> : null}
        <div className="me-checklist">
          {other
            ? <a className="av-button av-button-primary" href={`/mock-exam?sitting=${encodeURIComponent(block.sittingId)}`}>{copy.otherAction}</a>
            : <button className="av-button av-button-primary" type="button" onClick={retry}>Retry</button>}
          <a className="av-button av-button-secondary" href={copy.backHref}>{copy.back}</a>
        </div>
      </section>
    </main>
  );
}

function Checklist({ state, retake, onStart, starting, locked }: {
  state: MockState;
  retake: boolean;
  onStart(section: Section): void;
  starting: Section | null;
  locked: boolean;
}) {
  return (
    <div className="me-checklist">
      {configuredMockSections(state).map((section: Section) => {
        const done = Boolean(submittedAtFor(state, section));
        if (retake && !done) {
          return (
            <button
              className="av-button av-button-primary"
              disabled={locked || Boolean(starting)}
              key={section}
              type="button"
              onClick={() => onStart(section)}
            >
              {starting === section ? 'Opening…' : `Start ${MOCK_SECTION_LABELS[section]}`}
            </button>
          );
        }
        return <span className={`me-check-pill${done ? ' done' : ''}`} key={section}>{MOCK_SECTION_LABELS[section]}{done ? ' ✓' : ''}</span>;
      })}
    </div>
  );
}

function WaitingRoom({ state, code, onStart, starting, startError, startLocked }: {
  state: MockState;
  code: string | null;
  onStart(section: Section): void;
  starting: Section | null;
  startError: string | null;
  startLocked: boolean;
}) {
  const retake = state.examMode === 'retake';
  const title = `${retake ? 'Retake' : 'Mock test'}: ${state.exam.examTitle || state.exam.readingTitle || code || 'IELTS'}`;
  const message = retake
    ? 'Select a section to start. Each section has its own timer and is submitted automatically when time runs out.'
    : state.activeSection === 'not_started'
      ? 'Waiting for the invigilator to start the test…'
      : 'Section submitted. Waiting for the invigilator to open the next section…';
  return (
    <main className="me-center">
      <section className="me-card me-status-card">
        <div className="me-waiting-icon" aria-hidden="true">⏳</div>
        <h1 className="me-h1">{title}</h1>
        <p className="me-muted">{startError || message}</p>
        {retake && startLocked ? <p className="me-muted">{MOCK_START_NEEDS_WIDE}</p> : null}
        <Checklist state={state} retake={retake} onStart={onStart} starting={starting} locked={startLocked} />
      </section>
    </main>
  );
}

function SubmittedCard({ state, onSpeaking, openingSpeaking }: {
  state: MockState;
  onSpeaking(): void;
  openingSpeaking: boolean;
}) {
  const speakingPending = state.sitting.status === 'speaking_pending';
  return (
    <main className="me-center">
      <section className="me-card me-status-card">
        <div className="me-status-icon me-status-icon--success" aria-hidden="true">✓</div>
        <h1 className="me-h1">Test collected</h1>
        <p className="me-muted">
          Your answers have been received. Results are expected in <strong>{state.exam.reviewSlaDays ?? 3} days</strong>. Your scores will appear on the <a href="/tests">Mock Tests page</a> when available.
        </p>
        {speakingPending ? (
          <div className="me-submitted-extra">
            <p className="me-muted">
              {state.speakingResume?.expiredRestart
                ? 'Your previous Speaking attempt expired after 24 hours. Starting again will begin a new attempt.'
                : <>Complete the three-part <strong>Speaking</strong> section to finish the test.</>}
            </p>
            <button className="av-button av-button-primary" disabled={openingSpeaking} type="button" onClick={onSpeaking}>
              {openingSpeaking ? 'Opening…' : (state.speakingResume?.hasInProgress ? 'Continue Speaking →' : 'Start Speaking →')}
            </button>
          </div>
        ) : <p className="me-muted me-submitted-extra">Your results are awaiting examiner review.</p>}
        <a className="av-button av-button-secondary" href="/tests">Back to Mock Tests</a>
      </section>
    </main>
  );
}

function WritingWorkspace({ state, register, remaining, locked = false, refreshImage }: {
  state: MockState;
  register(bridge: WritingBridge | null): void;
  remaining: number;
  locked?: boolean;
  refreshImage?: ExamImageRefresh;
}) {
  const sittingId = state.sitting.id;
  const initial = useMemo(() => {
    const task1 = chooseWritingDraft(state.sitting.writingSubmission.task1, readLocalDraft(sittingId, 'task1'));
    const task2 = chooseWritingDraft(state.sitting.writingSubmission.task2, readLocalDraft(sittingId, 'task2'));
    return { task1, task2 };
  }, [sittingId]);
  const tasks = mockWritingTasks(state);
  const [task, setTask] = useState<'task1' | 'task2'>(tasks[0].slot);
  const [task1, setTask1] = useState(initial.task1.text);
  const [task2, setTask2] = useState(initial.task2.text);
  const [saveCue, setSaveCue] = useState<SaveCue>('idle');
  const [localBackupFailed, setLocalBackupFailed] = useState(false);
  const [savedAt, setSavedAt] = useState<string>('');
  const [narrow, setNarrow] = useState(false);
  const [layout, setLayout] = useState<Layout>(() => {
    try {
      const saved = localStorage.getItem('mock-writing-layout');
      return ['left', 'right', 'top', 'bottom'].includes(String(saved)) ? saved as Layout : 'left';
    } catch { return 'left'; }
  });
  const [split, setSplit] = useState(() => {
    try {
      const saved = Number(localStorage.getItem('mock-writing-split'));
      if (saved > 0) return Math.max(25, Math.min(75, saved));
      // Below 860px the question always sits above the answer, which needs the height.
      return window.matchMedia('(max-width: 860px)').matches ? 25 : 45;
    } catch { return 45; }
  });
  const task1Ref = useRef(task1);
  const task2Ref = useRef(task2);
  const dirtyRef = useRef(initial.task1.localWon || initial.task2.localWon);
  const finalizedRef = useRef(false);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const retryRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const lastSavedRef = useRef({
    task1: initial.task1.localWon ? '' : initial.task1.text,
    task2: initial.task2.localWon ? '' : initial.task2.text,
  });
  const draggingRef = useRef(false);
  const splitRef = useRef<HTMLDivElement | null>(null);

  task1Ref.current = task1;
  task2Ref.current = task2;

  const cancelTimer = useCallback(() => {
    if (timerRef.current != null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const flush = useCallback(async ({ keepalive = false }: { keepalive?: boolean } = {}) => {
    cancelTimer();
    if (finalizedRef.current || !dirtyRef.current) return inFlightRef.current || Promise.resolve();
    if (inFlightRef.current && !keepalive) return inFlightRef.current;
    if (keepalive) abortRef.current?.abort();

    const controller = new AbortController();
    abortRef.current = controller;
    const generation = ++generationRef.current;
    const body = { task1_text: task1Ref.current, task2_text: task2Ref.current };
    setSaveCue('saving');
    const request = window.api.postWith(
      `/api/mock-exams/sittings/${encodeURIComponent(sittingId)}/writing`,
      body,
      undefined,
      { keepalive, signal: controller.signal, rejectUnauthorized: true },
    ).then(() => {
      if (generation !== generationRef.current) return;
      lastSavedRef.current = { task1: body.task1_text, task2: body.task2_text };
      retryRef.current = 0;
      if (task1Ref.current === body.task1_text && task2Ref.current === body.task2_text) {
        dirtyRef.current = false;
        const task1BackedUp = writeLocalDraft(sittingId, 'task1', body.task1_text, true);
        const task2BackedUp = writeLocalDraft(sittingId, 'task2', body.task2_text, true);
        setLocalBackupFailed(!task1BackedUp || !task2BackedUp);
        setSavedAt(new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }));
        setSaveCue('saved');
      }
    }).catch((caught: unknown) => {
      if (isAbort(caught) || generation !== generationRef.current) return;
      setSaveCue('failed');
      if (retryRef.current < 6 && !finalizedRef.current) {
        retryRef.current += 1;
        timerRef.current = window.setTimeout(() => { timerRef.current = null; void flush(); }, 5_000);
      }
    }).finally(() => {
      if (generation === generationRef.current) {
        inFlightRef.current = null;
        abortRef.current = null;
        if (dirtyRef.current && !timerRef.current && !finalizedRef.current) {
          timerRef.current = window.setTimeout(() => { timerRef.current = null; void flush(); }, 15_000);
        }
      }
    });
    inFlightRef.current = request;
    return request;
  }, [cancelTimer, sittingId]);

  const schedule = useCallback(() => {
    dirtyRef.current = true;
    // A new edit does not make an outstanding server failure disappear. Keep
    // its bounded retry timer/budget; otherwise a keystroke cancels the timer,
    // starts a fresh request, and downgrades the visible failure warning.
    const retryPending = retryRef.current > 0;
    const delta = Math.abs(task1Ref.current.length - lastSavedRef.current.task1.length)
      + Math.abs(task2Ref.current.length - lastSavedRef.current.task2.length);
    if (delta >= 400 && !inFlightRef.current && !retryPending) { void flush(); return; }
    if (timerRef.current == null) {
      timerRef.current = window.setTimeout(() => { timerRef.current = null; void flush(); }, 15_000);
    }
  }, [flush]);

  const edit = useCallback((which: 'task1' | 'task2', value: string) => {
    if (locked) return;
    if (which === 'task1') { task1Ref.current = value; setTask1(value); }
    else { task2Ref.current = value; setTask2(value); }
    // The last server ACK covers the previous snapshot, not this edit. Reset
    // the cue immediately so a learner is never told the current text is saved
    // during the debounce window (especially when device backup is unavailable).
    setSaveCue((current) => current === 'failed' ? current : 'idle');
    setLocalBackupFailed(!writeLocalDraft(sittingId, which, value, false));
    schedule();
  }, [locked, schedule, sittingId]);

  useEffect(() => {
    if (initial.task1.localWon || initial.task2.localWon) void flush();
  }, [flush, initial.task1.localWon, initial.task2.localWon]);

  useEffect(() => {
    const query = window.matchMedia('(max-width: 860px)');
    const sync = () => setNarrow(query.matches);
    sync();
    query.addEventListener?.('change', sync);
    return () => query.removeEventListener?.('change', sync);
  }, []);

  useEffect(() => {
    const pagehide = () => { void flush({ keepalive: true }); };
    const hidden = () => { if (document.visibilityState === 'hidden') void flush({ keepalive: true }); };
    const online = () => { void flush(); };
    window.addEventListener('pagehide', pagehide);
    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('pagehide', pagehide);
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, [flush]);

  useEffect(() => {
    const bridge: WritingBridge = {
      async flush() {
        await flush();
        if (dirtyRef.current) throw new Error('mock-writing-flush-failed');
      },
      async finalize() {
        finalizedRef.current = true;
        cancelTimer();
        const active = inFlightRef.current;
        if (active) { try { await active; } catch {} }
        abortRef.current?.abort();
        return { task1_text: task1Ref.current, task2_text: task2Ref.current };
      },
      hasUnsavedText() {
        return !finalizedRef.current && dirtyRef.current;
      },
    };
    register(bridge);
    return () => register(null);
  }, [cancelTimer, register]);

  useEffect(() => () => {
    cancelTimer();
    if (!finalizedRef.current) void flush({ keepalive: true });
  }, [cancelTimer, flush]);

  const setPreferredLayout = (next: Layout) => {
    setLayout(next);
    try { localStorage.setItem('mock-writing-layout', next); } catch {}
  };
  const setPreferredSplit = (next: number) => {
    const clamped = Math.max(25, Math.min(75, next));
    setSplit(clamped);
    try { localStorage.setItem('mock-writing-split', String(clamped)); } catch {}
  };
  const effectiveLayout = () => window.matchMedia('(max-width: 860px)').matches ? 'top' : layout;
  const moveDivider = (clientX: number, clientY: number) => {
    const box = splitRef.current?.getBoundingClientRect();
    if (!box) return;
    const effective = effectiveLayout();
    const raw = effective === 'left' ? (clientX - box.left) / box.width
      : effective === 'right' ? (box.right - clientX) / box.width
        : effective === 'top' ? (clientY - box.top) / box.height
          : (box.bottom - clientY) / box.height;
    setPreferredSplit(raw * 100);
  };
  const pointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    moveDivider(event.clientX, event.clientY);
  };
  const pointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    draggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  const pointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    draggingRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const keyDivider = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const base = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!base) return;
    const effective = effectiveLayout();
    const direction = effective === 'right' || effective === 'bottom' ? -base : base;
    setPreferredSplit(split + direction * 2);
    event.preventDefault();
  };
  const prompt = task === 'task1' ? state.exam.writingTask1 : state.exam.writingTask2;
  const value = task === 'task1' ? task1 : task2;
  const counts = { task1: mockWordCount(task1), task2: mockWordCount(task2) };
  const current = tasks.find((item) => item.slot === task) || tasks[0];
  const guidance = MOCK_WRITING_GUIDANCE[current.kind];
  const timeAllocation = mockWritingTimeAllocation(
    state.sectionDurationSeconds,
    state.exam.writingMinutes,
    tasks,
  );
  const recommendedMinutes = task === 'task1'
    ? timeAllocation.task1Minutes
    : timeAllocation.task2Minutes;
  const timeGuidance = recommendedMinutes == null
    ? `Suggested time: ${guidance.timeShare}/${MOCK_WRITING_TIME_SHARE_TOTAL} of the section`
    : `Suggested time: ${recommendedMinutes} minutes`;
  const currentCount = counts[task];
  const targetReached = currentCount >= guidance.minWords;
  const taskVariant = prompt?.taskType === 'task1_academic' ? 'Academic'
    : prompt?.taskType === 'task1_general' ? 'General Training' : null;
  const taskInstruction = current.kind === 'task2'
    ? 'Present a clear position, develop your ideas and support them with relevant examples.'
    : prompt?.taskType === 'task1_academic'
      ? 'Summarise and compare the main features. Do not include personal opinions.'
      : prompt?.taskType === 'task1_general'
        ? 'Write a letter using the appropriate role, purpose and tone. Address all bullet points.'
        : 'Follow the instructions and write a complete response.';
  const shortTasks = tasks.filter(({ slot, kind }) => (
    counts[slot] < MOCK_WRITING_GUIDANCE[kind].minWords
  ));
  const taskStatus = ({ slot, kind }: (typeof tasks)[number]) => {
    const count = counts[slot];
    const target = MOCK_WRITING_GUIDANCE[kind].minWords;
    if (count === 0) return 'Not started';
    if (count >= target) return 'Minimum reached';
    return `${count}/${target} words`;
  };
  const splitStyle = { '--mw-split': `${split}%` } as CSSProperties;

  return (
    <div className="me-writing">
      <div className="mw-toolbar">
        <div className="me-wtabs" role="tablist" aria-label="Select task">
          {tasks.map((item) => (
            <button
              aria-selected={task === item.slot}
              className={`me-tab${task === item.slot ? ' active' : ''}`}
              key={item.slot}
              role="tab"
              type="button"
              onClick={() => setTask(item.slot)}
            >
              <span className="me-tab__label">{item.label}</span>
              <span className="me-tab__status">{taskStatus(item)}</span>
            </button>
          ))}
        </div>
        <span className={`mw-savecue${saveCue === 'failed' || localBackupFailed ? ' is-failed' : ''}`} role="status" aria-live="polite">
          {localBackupFailed && saveCue === 'failed' ? 'Server save and local backup failed. Do not close or reload this tab; saving is still retrying.'
            : localBackupFailed && saveCue === 'saved' ? `Saved to the server at ${savedAt}, but a local backup could not be created.`
            : localBackupFailed ? 'A local backup could not be created. Keep this tab open until “Saved” appears.'
            : saveCue === 'saving' ? 'Saving…' : saveCue === 'saved' ? `Saved at ${savedAt}`
              : saveCue === 'failed' ? 'Not saved to the server. Your local backup is available; saving will retry automatically.' : ''}
        </span>
        <div className="mw-layout" role="group" aria-label="Question and answer layout">
          <span className="mw-layout__label">Question position:</span>
          {(['left', 'right', 'top', 'bottom'] as const).map((name) => (
            <button
              aria-pressed={layout === name}
              className="mw-layout__btn"
              key={name}
              type="button"
              onClick={() => setPreferredLayout(name)}
            >
              <span className={`mw-glyph mw-glyph--${name}`} aria-hidden="true" />
              {{ left: 'Left', right: 'Right', top: 'Above', bottom: 'Below' }[name]}
            </button>
          ))}
        </div>
      </div>
      {remaining > 0 && remaining <= 600 && shortTasks.length ? (
        <div className="mw-time-guidance">
          <strong>{formatMockTime(remaining)} remaining</strong>
          <span>
            {shortTasks.map(({ slot, kind, label }) => `${label} needs ${MOCK_WRITING_GUIDANCE[kind].minWords - counts[slot]} more words`).join(' · ')}.
             This is a word count guideline, not an assessment of writing quality.
          </span>
        </div>
      ) : null}
      <div className="mw-split" data-layout={layout} ref={splitRef} style={splitStyle}>
        <section className="mw-pane mw-pane--prompt" aria-label="Question">
          <header className="mw-prompt-head">
            <p>WRITING {current.label.toUpperCase()}</p>
            <h1>{prompt?.title || current.label}</h1>
            <div className="mw-task-meta" aria-label="Task information">
              <span>At least {guidance.minWords} words</span>
              <span>{timeGuidance}</span>
              {taskVariant ? <span>{taskVariant}</span> : null}
              {guidance.scoreWeight === 2 && tasks.some((item) => item.kind === 'task1') ? <span>Worth twice as much as Task 1</span> : null}
            </div>
          </header>
          <aside className="mw-instructions">
            <strong>Instructions</strong>
            <p>{taskInstruction}</p>
          </aside>
          <div className="me-prompt-text">
            {prompt?.promptText || `(No question available for ${current.label})`}
          </div>
          {current.kind === 'task1' && prompt?.promptImageUrl ? <ExamImage className="me-prompt-image" src={prompt.promptImageUrl} alt="Task 1 chart or illustration" refresh={refreshImage} closed={locked} /> : null}
          {current.kind === 'task1' && prompt?.promptImageLookupFailed ? <p className="me-prompt-image-failed" role="alert">The Task 1 chart could not be loaded. Retrying automatically — tell your invigilator if it does not appear.</p> : null}
        </section>
        <div
          aria-label="Resize question and answer panels"
          aria-orientation={narrow || layout === 'top' || layout === 'bottom' ? 'horizontal' : 'vertical'}
          aria-valuemax={75}
          aria-valuemin={25}
          aria-valuenow={Math.round(split)}
          className={`mw-divider${draggingRef.current ? ' is-dragging' : ''}`}
          role="separator"
          tabIndex={0}
          onKeyDown={keyDivider}
          onPointerCancel={pointerUp}
          onPointerDown={pointerDown}
          onPointerMove={pointerMove}
          onPointerUp={pointerUp}
        />
        <section className="mw-pane mw-pane--editor" aria-label="Your answer">
          <header className="mw-editor-head">
            <div><span>YOUR ANSWER</span><strong>{current.label}</strong></div>
            <span className={`mw-target-state${targetReached ? ' is-ready' : ''}`}>
              {targetReached ? 'Minimum word count reached' : `${guidance.minWords - currentCount} more words to reach the minimum`}
            </span>
          </header>
          <textarea
            aria-label={`Answer for ${current.label}`}
            aria-describedby={`mock-writing-count-${task}`}
            autoCorrect="off"
            className="me-essay"
            placeholder={`Write your answer for ${current.label}…`}
            readOnly={locked}
            spellCheck={false}
            value={value}
            onChange={(event) => edit(task, event.target.value)}
          />
          <div className="mw-count-row" id={`mock-writing-count-${task}`}>
            <strong>{currentCount} words</strong>
            <span>Minimum: {guidance.minWords} words</span>
          </div>
          <div
            aria-label={`Word count progress for ${current.label}`}
            aria-valuemax={guidance.minWords}
            aria-valuemin={0}
            aria-valuenow={Math.min(currentCount, guidance.minWords)}
            className={`mw-word-progress${targetReached ? ' is-ready' : ''}`}
            role="progressbar"
          ><span style={{ width: `${Math.min(100, currentCount / guidance.minWords * 100)}%` }} /></div>
        </section>
      </div>
    </div>
  );
}

export function MockExamRunner() {
  const searchParams = useSearchParams();
  const { status, user } = useAuth();
  const queryKey = searchParams?.toString() || '';
  const params = useMemo(() => {
    try { return { value: mockExamParams(queryKey), error: null }; }
    // U-16: a link without a code or attempt cannot be retried — send the
    // learner back to the Full Test page instead.
    catch { return { value: null, error: 'This link does not say which test to open. Go back to Full Test and open your test from there.' }; }
  }, [queryKey]);
  const [state, setState] = useState<MockState | null>(null);
  const [fatal, setFatal] = useState<string | null>(params.error);
  const [openBlock, setOpenBlock] = useState<MockOpenBlock | null>(null);
  // G02-T11: a link without a code or sitting goes back to Full Test with a
  // notice (shown there in Vietnamese); the English card above is only what
  // flashes while the browser leaves.
  useEffect(() => {
    if (params.error) leaveForParent('/tests');
  }, [params.error]);
  const [connection, setConnection] = useState<ConnectionState>(null);
  // The countdown belongs to the state it was counted from. Until the first tick of a new state, the server's own
  // number is shown: never the 0 this starts with, nor what was left of the section before.
  const [ticked, setTicked] = useState<{ state: MockState; seconds: number } | null>(null);
  const [starting, setStarting] = useState<Section | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [openingSpeaking, setOpeningSpeaking] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [flushedCollectionKey, setFlushedCollectionKey] = useState<string | null>(null);
  const [pendingCapture, setPendingCapture] = useState<PendingCapture | null>(null);
  const stateRef = useRef<MockState | null>(null);
  const stateDeadlineRef = useRef(STATE_DEADLINE_MS);
  const stateReadGenerationRef = useRef(0);
  const stateReadsOpenRef = useRef(0);
  const stateReadSentAtRef = useRef(0);
  const bootRef = useRef(0);
  const ownerRef = useRef<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const pollingRef = useRef(false);
  const pollFailuresRef = useRef(0);
  const submittingRef = useRef(false);
  const owedSubmitRef = useRef<Section | null>(null);
  // FR-007: the exam-room branch stops after its 3 automatic retries and waits
  // for "Try again"; a poll or an `online` event must not restart the ladder.
  const manualRetryRef = useRef<Section | null>(null);
  // Exam room: the connection was lost and no state read has worked since, or one
  // has but the owed submit could not go out yet. Mirrored for the learner's notice.
  const connectionLostRef = useRef(false);
  const [connectionLost, setConnectionLost] = useState(false);
  // The browser said the connection went, and no state read has finished since it came back.
  const [rereading, setRereading] = useState(false);
  const reconnectSubmitAtRef = useRef(-Infinity);
  const submitTimersRef = useRef<Set<number>>(new Set());
  const activeSectionRef = useRef<Section | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const writingBridgeRef = useRef<WritingBridge | null>(null);
  /** A Writing submit was sent and the server has not answered that it took it. */
  const writingSubmitOpenRef = useRef(false);
  const finalWritingBodyRef = useRef<{ task1_text: string; task2_text: string } | null>(null);
  /** Set with every state read that is taken in, also when its number of seconds is the one before. */
  const timerAnchorRef = useRef<{ state: MockState; seconds: number; at: number } | null>(null);
  const [clockWatch] = useState(() => createClockWatch());
  const clockRereadAtRef = useRef(0);
  /** The section whose submit was started by the end of its time. Every retry of it asks the server for the time first. */
  const timeUpSubmitRef = useRef<Section | null>(null);
  /** The question put to the server before such a submit; `answer` takes the state another read brought meanwhile. A question no longer waited for is dropped. */
  const timeCheckRef = useRef<{ readonly answer: (state: MockState) => void } | null>(null);
  /** The section whose paper this tab has locked to hand in: there is no way back from that, so no more questions. */
  const handInStartedRef = useRef<Section | null>(null);
  const timerSubmitTriggeredRef = useRef<Section | null>(null);
  /** FR-013: a submit refused for lack of the write right, with its retry turn, run once it is granted. */
  const blockedSubmitRef = useRef<{ readonly section: string; readonly attempt: number } | null>(null);
  const submitRef = useRef<(section: Section, attempt?: number) => Promise<void>>(async () => {});
  const integrityRef = useRef<Record<string, number> | null>(null);
  const hiddenAtRef = useRef<number | null>(null);
  const currentSittingRef = useRef<string | null>(null);
  const captureResolveRef = useRef<(() => void) | null>(null);
  // EXAMMOCK-0071 FR-001: the flag is read on the client once window.api is
  // ready (see the boot effect), so the first paint is the old loading card in
  // both branches; the one render branch is below the hooks.
  const [examRoom, setExamRoom] = useState(false);
  const examRoomRef = useRef(false);
  // FR-007: what this tab saw of a submit, for mockSubmitOutcome. Sections whose
  // submit or collection this tab started (observed), and whose last flush
  // reported nothing unsaved before that submit (flush secured).
  const observedSubmitRef = useRef<Set<Section>>(new Set());
  const flushSecuredRef = useRef<Set<Section>>(new Set());
  const [submitTrack, setSubmitTrack] = useState<MockSubmitTrack | null>(null);
  const apiRef = useRef(mockRunnerApi(false));
  // FR-012: a 401 seen by the exam-room branch (no redirect) opens the frame's
  // sign-in box after the Writing copy is kept.
  const [session, setSession] = useState<'active' | 'expired'>('active');
  // FR-013: false while another tab of this sitting holds the write right.
  // Starts false: the shell's tab guard reports writer/unsupported on its first
  // effect, so a second tab never mounts the frame or an editable Writing box
  // for one render before turning read-only. The old branch never reads it.
  const [canWrite, setCanWrite] = useState(false);
  const canWriteRef = useRef(false);
  canWriteRef.current = canWrite;
  const [guardState, setGuardState] = useState<MockExamRoomProps['guardState']>('pending');
  const noteAuthError = useCallback((caught: unknown) => {
    if (examRoomRef.current && statusOf(caught) === 401) setSession('expired');
  }, []);

  const sittingActive = Boolean(params.value?.sittingId || state?.sitting?.id);
  const phoneGate = useFullTestGate({ attemptActive: sittingActive });
  // `?code=` on a narrow screen: is there a sitting to go back to? Null until the list has answered.
  const [narrowEntry, setNarrowEntry] = useState<{ running: boolean; read: boolean } | null>(null);
  const [narrowEntryNonce, setNarrowEntryNonce] = useState(0);
  const startLockedRef = useRef(false);

  stateRef.current = state;
  const view = state ? mockExamView(state) : 'loading';
  // FR-050: opening this page starts no clock, but starting the first section does.
  // Once one has been taken the test has started, and it goes on at any width.
  const startLocked = Boolean(state && phoneGate.narrowDuringAttempt
    && !(configuredMockSections(state) as Section[]).some((section) => submittedAtFor(state, section)));
  startLockedRef.current = startLocked;
  // FR-014, exam room only: inside a gap the server already names the next
  // section, but it opens after the countdown, so nothing runs before then.
  const inGap = Boolean(examRoom && state && selfPacedView(state) === 'gap');
  const activeSection = view === 'section' && !inGap ? state?.activeSection as Section : null;
  const remaining = ticked && ticked.state === state ? ticked.seconds : Math.max(0, state?.sectionTimeLeftSeconds ?? 0);
  const pendingCollectionSection = state
    && (state.collectedSection === 'listening'
      || state.collectedSection === 'reading'
      || state.collectedSection === 'writing')
    && state.activeSection === state.collectedSection
    && !submittedAtFor(state, state.collectedSection)
    ? state.collectedSection
    : null;
  const collectionKey = pendingCollectionSection && state
    ? `${state.sitting.id}:${pendingCollectionSection}`
    : null;
  const awaitingCollectionFlush = Boolean(collectionKey && collectionKey !== flushedCollectionKey);
  const renderedSection = activeSection || (awaitingCollectionFlush ? pendingCollectionSection : null);
  activeSectionRef.current = activeSection;
  currentSittingRef.current = state?.sitting.id || null;

  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  useEffect(() => {
    if (!params.error) return;
    stateReadGenerationRef.current += 1;
    controllerRef.current?.abort();
    setState(null);
    setFatal(params.error);
  }, [params.error]);

  const commitState = useCallback((next: MockState) => {
    if (ownerRef.current && next.sitting.userId && ownerRef.current !== next.sitting.userId) {
      throw new Error('mock-sitting-owner-mismatch');
    }
    if (next.sitting.writingSubmittedAt) {
      // The reply to a slow hand-in may still be on its way: the paper the
      // server holds, word for word what was sent, is the same proof.
      const sentBody = finalWritingBodyRef.current;
      const held = next.sitting.writingSubmission;
      if (examRoomRef.current && sentBody && held.task1.text === sentBody.task1_text && held.task2.text === sentBody.task2_text) {
        flushSecuredRef.current.add('writing');
      }
      const localDrafts = {
        task1: readLocalDraft(next.sitting.id, 'task1'),
        task2: readLocalDraft(next.sitting.id, 'task2'),
      };
      if (canDiscardWritingDrafts(next.sitting.writingSubmission, localDrafts)) {
        clearLocalDrafts(next.sitting.id);
        finalWritingBodyRef.current = null;
      }
    }
    stateRef.current = next;
    timerAnchorRef.current = next.sectionTimeLeftSeconds == null ? null : { state: next, seconds: next.sectionTimeLeftSeconds, at: Date.now() };
    clockWatch.mark();
    setState(next);
    if (next.sitting.status === 'released') {
      window.location.replace(`/tests/mock/result?sitting=${encodeURIComponent(next.sitting.id)}`);
    }
    return next;
  }, [clockWatch]);

  const loadState = useCallback(async (sittingId?: string, signal?: AbortSignal) => {
    const id = sittingId || currentSittingRef.current;
    if (!id) throw new Error('missing-mock-sitting');
    const generation = ++stateReadGenerationRef.current;
    stateReadsOpenRef.current += 1;
    stateReadSentAtRef.current = performance.now();
    const payload = await apiRef.current.get(
      `/api/mock-exams/sittings/${encodeURIComponent(id)}`, signal, signal ? undefined : stateDeadlineRef.current,
    ).catch((caught: unknown) => {
      // Slow rather than lost: give the next read the full time.
      if ((caught as { timeout?: boolean })?.timeout) stateDeadlineRef.current = REQUEST_DEADLINE_MS;
      throw caught;
    }).finally(() => { stateReadsOpenRef.current -= 1; });
    stateDeadlineRef.current = STATE_DEADLINE_MS;
    const next = normalizeMockExamState(payload, id) as MockState;
    if (generation !== stateReadGenerationRef.current) return next;
    return commitState(next);
  }, [commitState]);

  /** EXAM-IMAGE-LOAD-FAIL-1: a fresh address for the Task 1 chart; the state on screen is left alone. */
  const refreshImage = useCallback(async (): Promise<string | null> => {
    const id = currentSittingRef.current;
    if (!id) return null;
    // The classic frame's own read has no limit; a read that never answers would keep the button waiting for good.
    const payload = await bounded((own) => apiRef.current.get(`/api/mock-exams/sittings/${encodeURIComponent(id)}`, own));
    if (id !== currentSittingRef.current) return null;
    return (normalizeMockExamState(payload, id) as MockState).exam.writingTask1?.promptImageUrl ?? null;
  }, []);

  const integrityKey = useCallback(() => currentSittingRef.current ? `mock-integrity:${currentSittingRef.current}` : null, []);
  const loadIntegrity = useCallback(() => {
    if (integrityRef.current) return integrityRef.current;
    const key = integrityKey();
    let parsed = null;
    try { parsed = key ? JSON.parse(localStorage.getItem(key) || 'null') : null; } catch {}
    integrityRef.current = normalizeIntegrity(parsed);
    return integrityRef.current;
  }, [integrityKey]);
  const bumpIntegrity = useCallback((key: string, by = 1) => {
    const values = loadIntegrity();
    values[key] = (values[key] || 0) + by;
    const storageKey = integrityKey();
    try { if (storageKey) localStorage.setItem(storageKey, JSON.stringify(values)); } catch {}
  }, [integrityKey, loadIntegrity]);
  const reportIntegrity = useCallback((keepalive = false) => {
    const sittingId = currentSittingRef.current;
    if (!sittingId) return;
    const values = loadIntegrity();
    if (!(values.blur_count || values.resumes || values.offline_events)) return;
    void apiRef.current.postWith(
      `/api/mock-exams/sittings/${encodeURIComponent(sittingId)}/integrity`,
      values,
      { keepalive },
    ).catch(() => {});
  }, [loadIntegrity]);

  // FR-016: a link error never reaches the boot effect below, so read the flag
  // here too (same point: once window.api is ready) and show the room's link
  // error while the page leaves for /full-test (G02-T11). No request is made.
  useEffect(() => {
    if (!params.error) return undefined;
    let disposed = false;
    void whenGlobalReady(
      () => typeof window.api?.getWith === 'function' && typeof window.api?.postWith === 'function',
      'window.api (mock exam)',
    ).then((ready) => {
      if (!ready || disposed) return;
      const on = examRoomEnabled('mock');
      examRoomRef.current = on;
      setExamRoom(on);
    });
    return () => { disposed = true; };
  }, [params.error]);

  useEffect(() => {
    const code = params.value?.code;
    if (
      status !== 'signed-in'
      || params.error
      || !code
      || params.value?.sittingId
      || state
      || phoneGate.decision !== 'blocked'
    ) return undefined;
    const controller = new AbortController();
    setNarrowEntry(null);
    void (async () => {
      const unread = { running: false, read: false };
      try {
        const ready = await whenGlobalReady(
          () => typeof window.api?.getWith === 'function',
          'window.api (mock exam list)',
        );
        if (controller.signal.aborted) return;
        if (!ready) { setNarrowEntry(unread); return; }
        const payload = await bounded(
          (own) => window.api.getWith<{ exams?: Array<Record<string, unknown>> } | null>('/api/mock-exams', undefined, { signal: own }),
          controller.signal,
          STATE_DEADLINE_MS,
        );
        if (controller.signal.aborted) return;
        if (!Array.isArray(payload?.exams)) { setNarrowEntry(unread); return; }
        const targetCode = code.trim().toUpperCase();
        const match = payload.exams.find((item) => String(item?.code || '').trim().toUpperCase() === targetCode);
        const sittingId = typeof match?.my_sitting_id === 'string' ? match.my_sitting_id.trim() : '';
        if (sittingId) {
          // PHONEGATE-0081 Q28: a test that has started always opens again, by the
          // address "Continue" uses. `useSearchParams` follows replaceState, and with
          // a sitting in the address this effect does not run a second time.
          const url = new URL(window.location.href);
          url.searchParams.delete('code');
          url.searchParams.set('sitting', sittingId);
          window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
          return;
        }
        setNarrowEntry({ running: Boolean(match && match.exam_mode !== 'retake'), read: true });
      } catch {
        if (!controller.signal.aborted) setNarrowEntry(unread);
      }
    })();
    return () => controller.abort();
  }, [narrowEntryNonce, params.error, params.value, phoneGate.decision, state, status, user?.id]);

  useEffect(() => {
    if (status !== 'signed-in' || !user?.id || !params.value) return undefined;
    if (!params.value.sittingId && !stateRef.current && phoneGate.decision !== 'allowed') return undefined;
    const boot = ++bootRef.current;
    stateReadGenerationRef.current += 1;
    ownerRef.current = user.id;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    integrityRef.current = null;
    setFatal(null);
    setOpenBlock(null);
    setConnection(null);
    setState(null);

    (async () => {
      const ready = await whenGlobalReady(
        () => typeof window.api?.getWith === 'function' && typeof window.api?.postWith === 'function',
        'window.api (mock exam)',
      );
      if (!ready || controller.signal.aborted || boot !== bootRef.current) return;
      // FR-001: decide the branch once window.api is ready. The route script
      // chain loads runtime-config.js before the client and api.js, so the
      // config is there now; reading it at mount could run before it loads.
      const on = examRoomEnabled('mock');
      examRoomRef.current = on;
      apiRef.current = mockRunnerApi(on);
      setExamRoom(on);
      try {
        let sittingId = params.value.sittingId;
        let createdNow = false;
        if (!sittingId) {
          const code = params.value.code!;
          let created: any;
          try {
            created = await retryIdempotent<any>(() => apiRef.current.post(
              `/api/mock-exams/${encodeURIComponent(code)}/sittings`,
              {},
            ));
          } catch (caught) {
            // Only creating the sitting can be refused for another exam; an error
            // later in the test keeps the messages of `userMessage`.
            const refusal = mockOpenRefusal(caught);
            if (!refusal || controller.signal.aborted || boot !== bootRef.current) throw caught;
            // The server answers 409 for more than one reason, so the learner's own
            // list decides. It is a help, not a condition: unread means "denied".
            const mine = statusOf(caught) === 409
              ? await bounded((own) => apiRef.current.get('/api/mock-exams/my-sittings', own), controller.signal, STATE_DEADLINE_MS).catch(() => null)
              : null;
            if (controller.signal.aborted || boot !== bootRef.current) return;
            const blocking = mockBlockingSitting(mine, code);
            setOpenBlock(blocking ? { kind: 'other-test', ...blocking } : { kind: 'denied', note: refusal.note });
            setFatal(blocking ? MOCK_OPEN_BLOCK_COPY.otherBody(blocking.name) : MOCK_OPEN_BLOCK_COPY.denied);
            return;
          }
          sittingId = String(created?.id || '').trim();
          createdNow = created?.created === true;
          if (!sittingId) throw new Error('invalid-open-sitting-response');
        }
        currentSittingRef.current = sittingId;
        const next = await loadState(sittingId, controller.signal);
        if (controller.signal.aborted || boot !== bootRef.current) return;
        if (!createdNow && MOCK_LIVE_STATUSES.includes(next.sitting.status)) bumpIntegrity('resumes');
        reportIntegrity();
        const debt = (window as any).SpeakingDebt;
        if (debt && typeof debt.retryAll === 'function') debt.retryAll();
      } catch (caught) {
        if (controller.signal.aborted || boot !== bootRef.current || isAbort(caught)) return;
        setFatal(userMessage(caught, 'Unable to load the test status. Try again or contact your invigilator.'));
      }
    })();
    return () => controller.abort();
  }, [bumpIntegrity, loadState, params.value, phoneGate.decision, reloadNonce, reportIntegrity, status, user?.id]);

  const noteConnectionLost = useCallback((lost: boolean) => {
    if (!examRoomRef.current) return;
    connectionLostRef.current = lost;
    setConnectionLost(lost);
  }, []);

  /**
   * After a state read that worked: what happens to a submit still owed.
   * `clearNotice`: the connection notice may go, because the read recovered.
   */
  const settleOwedSubmit = useCallback((clearNotice: boolean) => {
    const owed = owedSubmitRef.current;
    if (submittingRef.current) {
      // A submit is running its own retries. In the exam room its notice stays,
      // and so does the lost connection: it earns one more send if they run out.
      if (!clearNotice) return;
      if (examRoomRef.current) setConnection((current) => (current ? 'submitting' : null));
      else setConnection(null);
      return;
    }
    if (!owed) {
      noteConnectionLost(false);
      if (clearNotice) setConnection(null);
      return;
    }
    if (isMockSubmitSettled(stateRef.current, owed)) {
      owedSubmitRef.current = null;
      manualRetryRef.current = null;
      noteConnectionLost(false);
      setConnection(null);
      return;
    }
    if (examRoomRef.current && manualRetryRef.current === owed) {
      // Exhausted in the exam room: only "Try again" submits again, except once
      // after the connection was lost. The last turn of the retries means one
      // request, never a new run of them.
      if (!connectionLostRef.current) return;
      if (!canWriteRef.current || Date.now() - reconnectSubmitAtRef.current < RECONNECT_SUBMIT_GAP_MS) return;
      reconnectSubmitAtRef.current = Date.now();
      noteConnectionLost(false);
      setConnection('submitting');
      void submitRef.current(owed, MOCK_SUBMIT_AUTO_RETRIES);
      return;
    }
    if (clearNotice) setConnection(null);
    owedSubmitRef.current = null;
    void submitRef.current(owed);
  }, [noteConnectionLost]);

  useEffect(() => {
    if (!state || !MOCK_LIVE_STATUSES.includes(state.sitting.status) || fatal) return undefined;
    let disposed = false;
    const poll = async () => {
      if (pollingRef.current || disposed) return;
      pollingRef.current = true;
      try {
        await loadState();
        if (disposed) return;
        const recovered = pollFailuresRef.current > 0;
        pollFailuresRef.current = 0;
        settleOwedSubmit(recovered);
      } catch (caught) {
        if (disposed || isAbort(caught)) return;
        noteAuthError(caught);
        const statusCode = statusOf(caught);
        if (statusCode === 403 || statusCode === 404) {
          setFatal(userMessage(caught, 'This attempt is no longer accessible.'));
          return;
        }
        pollFailuresRef.current += 1;
        if (statusCode !== 401) noteConnectionLost(true);
        if (pollFailuresRef.current >= 2 && !submittingRef.current) setConnection('offline');
      } finally { pollingRef.current = false; }
    };
    const interval = window.setInterval(poll, POLL_MS);
    return () => { disposed = true; window.clearInterval(interval); };
  }, [fatal, loadState, noteAuthError, noteConnectionLost, settleOwedSubmit, state?.sitting.id, state?.sitting.status]);

  const closeHiddenInterval = useCallback(() => {
    if (hiddenAtRef.current == null) return false;
    bumpIntegrity('blur_seconds', Math.round((Date.now() - hiddenAtRef.current) / 1000));
    hiddenAtRef.current = null;
    return true;
  }, [bumpIntegrity]);

  useEffect(() => {
    const visibility = () => {
      if (document.visibilityState === 'hidden') {
        if (!activeSectionRef.current) return;
        hiddenAtRef.current = Date.now();
        bumpIntegrity('blur_count');
      } else if (closeHiddenInterval()) reportIntegrity();
    };
    const offline = () => {
      setRereading(true);
      noteConnectionLost(true);
      if (!activeSectionRef.current) return;
      bumpIntegrity('offline_events');
      setConnection('offline');
    };
    const online = () => {
      pollFailuresRef.current = 0;
      void loadState().then(() => {
        settleOwedSubmit(true);
      }).catch(() => {}).finally(() => { if (navigator.onLine) setRereading(false); });
    };
    const pagehide = () => { closeHiddenInterval(); reportIntegrity(true); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    window.addEventListener('pagehide', pagehide);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
      window.removeEventListener('pagehide', pagehide);
    };
  }, [bumpIntegrity, closeHiddenInterval, loadState, noteConnectionLost, reportIntegrity, settleOwedSubmit]);

  // Resolves with the child's `unsaved` count (a finite number ≥ 0); anything
  // else, a timeout or no frame rejects (FR-004 `mock-flushed` contract).
  // LISTENLEASE-0105 FR-006: the guarded Listening attempt's write-lease token,
  // reported by the embedded child with its `mock-flushed` reply.
  const embedLeaseTokenRef = useRef<string | null>(null);
  // The child locks its paper on a flush, for a submit or a collection. `stay`
  // asks it to save only: the learner can still close "Leave test" and go on.
  const requestEmbedFlush = useCallback((section: Section, stay = false) => new Promise<number>((resolve, reject) => {
    const frame = frameRef.current;
    if (!frame?.contentWindow) { reject(new Error('mock-embed-not-ready')); return; }
    let settled = false;
    let timeout: number | null = null;
    const finish = (error?: Error, unsaved = 0) => {
      if (settled) return;
      settled = true;
      if (timeout != null) window.clearTimeout(timeout);
      window.removeEventListener('message', message);
      if (error) reject(error); else resolve(unsaved);
    };
    const message = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== frame.contentWindow) return;
      if (event.data?.type !== 'mock-flushed' || event.data?.section !== section) return;
      // The answer to a save-only flush never stands in for the locked one.
      if (!stay && event.data?.stay === true) return;
      const unsaved = event.data?.unsaved;
      if (typeof unsaved !== 'number' || !Number.isFinite(unsaved) || unsaved < 0) {
        finish(new Error('mock-embed-invalid-flush-response'));
        return;
      }
      const token = event.data?.leaseToken;
      embedLeaseTokenRef.current = typeof token === 'string' && token ? token : null;
      finish(undefined, unsaved);
    };
    window.addEventListener('message', message);
    try {
      frame.contentWindow.postMessage({
        type: 'mock-flush', ...(examRoomRef.current ? { resend: true } : {}), ...(stay ? { stay: true } : {}),
      }, window.location.origin);
    } catch {
      finish(new Error('mock-embed-postmessage-failed'));
      return;
    }
    timeout = window.setTimeout(
      () => finish(new Error('mock-embed-flush-timeout')),
      EMBED_FLUSH_TIMEOUT_MS,
    );
  }), []);

  const flushEmbed = useCallback(async (section: Section) => {
    const unsaved = await requestEmbedFlush(section);
    if (unsaved > 0) throw new Error('mock-embed-unsaved-answers');
    // FR-007 (2): the child reported nothing unsaved before this submit or collection.
    flushSecuredRef.current.add(section);
  }, [requestEmbedFlush]);

  const acknowledgeCollectionFlush = useCallback(async (section: Section) => {
    const sittingId = currentSittingRef.current;
    if (!sittingId) throw new Error('missing-mock-sitting');
    await apiRef.current.handIn(
      `/api/mock-exams/sittings/${encodeURIComponent(sittingId)}/sections/${section}/flush-ack`,
      {},
    );
  }, []);

  // The one request that hands Writing in, for the timer, the learner and an
  // invigilator collection. The boxes are read once: every retry sends the same
  // text until the section settles.
  const postFinalWriting = useCallback(async (sittingId: string) => {
    writingSubmitOpenRef.current = true;
    if (!finalWritingBodyRef.current) {
      finalWritingBodyRef.current = await writingBridgeRef.current?.finalize()
        || { task1_text: '', task2_text: '' };
    }
    const body = finalWritingBodyRef.current;
    const reply = await apiRef.current.handIn(
      `/api/mock-exams/sittings/${encodeURIComponent(sittingId)}/sections/writing/submit`,
      body,
    );
    writingSubmitOpenRef.current = false;
    // The server keeps the first text it closed the section with and answers a
    // later submit with that paper: a success, but not proof this text is in.
    if (!keptFinalWriting(reply, body)) return;
    // FR-007 (2): the exact text reached the server. A lost reply leaves this
    // unset, so the outcome stays closed_unconfirmed instead of "submitted".
    if (examRoomRef.current) flushSecuredRef.current.add('writing');
    clearLocalDrafts(sittingId);
  }, []);

  /**
   * Hands Writing in while the invigilator collects it, sharing the submit latch
   * so the text is never on its way twice. Resolves only once the server holds the
   * text of this tab; otherwise it throws and the caller tries again.
   */
  const submitCollectedWriting = useCallback(async () => {
    const sittingId = currentSittingRef.current;
    if (!sittingId) throw new Error('missing-mock-sitting');
    if (isMockSubmitSettled(stateRef.current, 'writing')) return;
    if (submittingRef.current) {
      // A request is out: wait for its answer. Between two retries nothing is,
      // and the invigilator waits 15 seconds at most, so send now instead.
      // A retry that is still asking for the time has sent nothing either.
      if (!submitTimersRef.current.size && !timeCheckRef.current) throw new Error('mock-submit-in-flight');
      for (const timer of submitTimersRef.current) window.clearTimeout(timer);
      submitTimersRef.current.clear();
    }
    // Without the boxes there is no text to send; never submit blanks for them.
    const bridge = writingBridgeRef.current;
    if (!finalWritingBodyRef.current && !bridge) throw new Error('missing-writing-bridge');
    // Nothing unsaved here: the server's draft stands. It can be newer than these
    // boxes, from another tab or device, and a submit would write over it.
    if (!writingSubmitOpenRef.current && !bridge?.hasUnsavedText()) {
      flushSecuredRef.current.add('writing');
      return;
    }
    timeCheckRef.current = null;
    submittingRef.current = true;
    owedSubmitRef.current = null;
    manualRetryRef.current = null;
    if (examRoomRef.current) setSubmitTrack({ section: 'writing', retries: 0, error: null });
    try {
      await postFinalWriting(sittingId);
      setConnection(null);
    } catch (caught) {
      noteAuthError(caught);
      throw caught;
    } finally {
      submittingRef.current = false;
    }
  }, [noteAuthError, postFinalWriting]);

  const requestPostTestCapture = useCallback((section: 'reading' | 'listening', envelope: CaptureEnvelope) => (
    new Promise<void>((resolve) => {
      captureResolveRef.current = resolve;
      setPendingCapture({ section, envelope });
    })
  ), []);

  const completePostTestCapture = useCallback(() => {
    const resolve = captureResolveRef.current;
    captureResolveRef.current = null;
    setPendingCapture(null);
    resolve?.();
  }, []);

  useEffect(() => {
    if (!collectionKey || !pendingCollectionSection || !awaitingCollectionFlush) return undefined;
    // FR-013: a read-only tab neither flushes nor acknowledges the collection.
    if (examRoom && !canWrite) return undefined;
    let disposed = false;
    let retryTimer: number | null = null;
    // FR-007: an invigilator collection is a submit this tab saw. Track it from
    // the collection signal, before the final flush, so the outcome reads
    // `submitting` while the flush retries; if the server then closes the
    // section without a secured flush, the outcome is `closed_unconfirmed`.
    observedSubmitRef.current.add(pendingCollectionSection);
    // A secured flush from an earlier failed submit must not make this
    // collection read `confirmed`: only this collection's flush counts.
    flushSecuredRef.current.delete(pendingCollectionSection);
    if (examRoomRef.current) setSubmitTrack({ section: pendingCollectionSection, retries: 0, error: null });
    let writingSubmitted = false;
    const drain = async () => {
      try {
        if (pendingCollectionSection === 'writing') {
          // The server refuses Writing drafts from the moment it is collected, so
          // a submit carries any unsaved text. No acknowledgement before it succeeds.
          if (!writingSubmitted) await submitCollectedWriting();
          writingSubmitted = true;
        } else {
          await flushEmbed(pendingCollectionSection);
        }
        await acknowledgeCollectionFlush(pendingCollectionSection);
        // Read the state first: the next screen then comes from the server's word,
        // with no passing "section submitted" before it.
        if (pendingCollectionSection === 'writing') await loadState().catch(() => {});
        if (!disposed) setFlushedCollectionKey(collectionKey);
      } catch (caught) {
        const pause = !examRoomRef.current && statusOf(caught) === 401 ? SIGNED_OUT_RETRY_MS : 1_000;
        if (!disposed) retryTimer = window.setTimeout(() => { void drain(); }, pause);
      }
    };
    void drain();
    return () => {
      disposed = true;
      if (retryTimer != null) window.clearTimeout(retryTimer);
    };
  }, [acknowledgeCollectionFlush, awaitingCollectionFlush, canWrite, collectionKey, examRoom, flushEmbed, loadState, pendingCollectionSection, submitCollectedWriting]);

  useEffect(() => {
    if (!collectionKey && flushedCollectionKey) setFlushedCollectionKey(null);
  }, [collectionKey, flushedCollectionKey]);

  const doSubmit = useCallback(async (section: Section) => {
    const current = stateRef.current;
    if (!current) throw new Error('missing-mock-state');
    const sittingId = current.sitting.id;
    if (section === 'writing') {
      await postFinalWriting(sittingId);
      return;
    }

    await flushEmbed(section);
    const fresh = await loadState(sittingId);
    const attemptId = section === 'reading'
      ? fresh.sitting.readingAttemptId
      : fresh.sitting.listeningAttemptId;
    if (!attemptId) throw Object.assign(new Error('mock-attempt-not-attached'), { status: 409 });
    const domainPath = section === 'reading'
      ? `/api/reading/test/attempts/${encodeURIComponent(attemptId)}/submit`
      : `/api/listening/tests/attempts/${encodeURIComponent(attemptId)}/submit`;
    const body = section === 'reading' ? { answers: [] }
      : (embedLeaseTokenRef.current ? { lease_token: embedLeaseTokenRef.current } : {});
    await coreOperationRequest({
      accountId: user?.id, method: 'POST', path: domainPath, input: { body, sitting_id: sittingId, section },
      acknowledged: (reply: any) => reply?.attempt_id === attemptId || (reply?.received === true && reply?.sealed === true),
    }, async (headers: Record<string, string>) => {
      const domainResponse = await apiRef.current.post<Partial<CaptureEnvelope> & {
        attempt_id?: string; received?: boolean; sealed?: boolean;
      }>(domainPath, body, headers);
      if (domainResponse?.post_test_capture_required) {
        await requestPostTestCapture(section, domainResponse as CaptureEnvelope);
      }
      // Keep the domain hint pending until the parent also acknowledges the
      // collection. A failed second step must retry the same two-step intent.
      await apiRef.current.post(
        `/api/mock-exams/sittings/${encodeURIComponent(sittingId)}/sections/${section}/submit`,
        {},
      );
      return domainResponse;
    });
  }, [flushEmbed, loadState, postFinalWriting, requestPostTestCapture, user?.id]);

  /** The server says there is time left: nothing was sent or locked, so nothing of the submit may stay behind. */
  const reopenSection = useCallback((section: Section) => {
    for (const timer of submitTimersRef.current) window.clearTimeout(timer);
    submitTimersRef.current.clear();
    submittingRef.current = false;
    owedSubmitRef.current = null;
    manualRetryRef.current = null;
    blockedSubmitRef.current = null;
    timeUpSubmitRef.current = null;
    timerSubmitTriggeredRef.current = null;
    observedSubmitRef.current.delete(section);
    noteConnectionLost(false);
    setSubmitTrack(null);
    setConnection(null);
  }, [noteConnectionLost]);

  const submitSection = useCallback(async (section: Section, attempt = 0) => {
    if (submittingRef.current && attempt === 0) return;
    // FR-013: only the tab holding the write right submits; the writer submits as usual.
    if (examRoomRef.current && !canWriteRef.current) {
      // Keep it (Codex P1 and HOLD FR-007/FR-013 on #2715): the timer latch
      // will not fire again, so the submit runs when this tab gains the write
      // right. A retry keeps its turn, so the retry limit is not reset, and
      // leaves the in-flight state so the replay and "Try again" are not stuck.
      blockedSubmitRef.current = holdBlockedMockSubmit(blockedSubmitRef.current, section, attempt);
      if (attempt > 0) submittingRef.current = false;
      return;
    }
    if (attempt > 0 && isMockSubmitSettled(stateRef.current, section)) {
      submittingRef.current = false;
      owedSubmitRef.current = null;
      setConnection(null);
      return;
    }
    // The end of the time was read on this device, whose clock may have jumped. Ask the server before anything is
    // locked or sent; a question that fails counts as a failed try and is put again by the next one. When the last
    // read itself said the time is up, that is the server's own number and there is nothing to ask.
    let timeError: unknown = null;
    const known = timerAnchorRef.current;
    const saidTimeUp = known?.state.activeSection === section && known.seconds <= TIME_UP_GRACE_SECONDS;
    if (timeUpSubmitRef.current === section && handInStartedRef.current !== section && !saidTimeUp) {
      if (timeCheckRef.current) return;
      let answer: (state: MockState) => void = () => {};
      const meanwhile = new Promise<MockState>((resolve) => { answer = resolve; });
      const question = { answer };
      timeCheckRef.current = question;
      // "Try again" shows at once that it is working.
      if (examRoomRef.current && manualRetryRef.current === section) setSubmitTrack({ section, retries: attempt, error: null });
      let fresh: MockState | null = null;
      try {
        fresh = await (withDeadline(Promise.race([loadState(), meanwhile]), {
          timeoutMs: TIME_CHECK_DEADLINE_MS, message: 'Request timed out.',
        }) as Promise<MockState>);
      } catch (caught) { timeError = caught ?? new Error('mock-state-unavailable'); }
      if (timeCheckRef.current !== question) return;
      timeCheckRef.current = null;
      if (fresh) {
        const open = mockExamView(fresh) === 'section' && fresh.activeSection === section
          && !(examRoomRef.current && selfPacedView(fresh) === 'gap');
        if (!open || isMockSubmitSettled(stateRef.current, section)) {
          // Closed, handed in, or being collected meanwhile: the collection has its own way.
          submittingRef.current = false;
          owedSubmitRef.current = null;
          setConnection(null);
          return;
        }
        if (fresh.sectionTimeLeftSeconds != null && fresh.sectionTimeLeftSeconds > TIME_UP_GRACE_SECONDS) {
          reopenSection(section);
          return;
        }
      }
      if (examRoomRef.current && !canWriteRef.current) {
        blockedSubmitRef.current = holdBlockedMockSubmit(blockedSubmitRef.current, section, attempt);
        if (attempt > 0) submittingRef.current = false;
        return;
      }
    }
    timeCheckRef.current = null;
    submittingRef.current = true;
    if (attempt === 0) manualRetryRef.current = null;
    const track = examRoomRef.current;
    if (track) {
      observedSubmitRef.current.add(section);
      // A new submit needs a new flush. Writing's submit body carries the exact
      // text of both boxes, so it is its own final save, but only once the
      // server has taken it: doSubmit marks it after the POST succeeds (FR-007).
      if (attempt === 0) flushSecuredRef.current.delete(section);
      setSubmitTrack({ section, retries: attempt, error: null });
    }
    try {
      if (timeError) throw timeError;
      handInStartedRef.current = section;
      await doSubmit(section);
      owedSubmitRef.current = null;
      setConnection(null);
      finalWritingBodyRef.current = null;
      await loadState().catch(() => {});
      submittingRef.current = false;
      if (track) setSubmitTrack({ section, retries: attempt, error: null });
    } catch (caught) {
      noteAuthError(caught);
      const statusCode = statusOf(caught);
      if (statusCode === 403 || statusCode === 404) {
        submittingRef.current = false;
        setFatal(userMessage(caught, 'Unable to submit your answers. Contact your invigilator.'));
        return;
      }
      if (statusCode === 409 || statusCode === 422) {
        try { await loadState(); } catch {}
        if (isMockSubmitSettled(stateRef.current, section)) {
          submittingRef.current = false;
          owedSubmitRef.current = null;
          setConnection(null);
          finalWritingBodyRef.current = null;
          return;
        }
      }
      // FR-007: the exam-room branch retries 3 times (0066 FR-034); the old branch keeps 4.
      const delays = track ? SUBMIT_RETRY_DELAYS.slice(0, MOCK_SUBMIT_AUTO_RETRIES) : SUBMIT_RETRY_DELAYS;
      if (track) setSubmitTrack({ section, retries: attempt, error: { status: statusCode } });
      if (attempt < delays.length) {
        setConnection('submitting');
        const handle = window.setTimeout(() => {
          submitTimersRef.current.delete(handle);
          void submitSection(section, attempt + 1);
        }, delays[attempt]);
        submitTimersRef.current.add(handle);
        return;
      }
      submittingRef.current = false;
      owedSubmitRef.current = section;
      if (track) manualRetryRef.current = section;
      setConnection('submit_failed');
    }
  }, [doSubmit, loadState, noteAuthError, reopenSection]);
  submitRef.current = submitSection;

  useEffect(() => () => {
    for (const timer of submitTimersRef.current) window.clearTimeout(timer);
    submitTimersRef.current.clear();
  }, []);

  useEffect(() => {
    if (!activeSection || state?.sectionTimeLeftSeconds == null) return undefined;
    // A fresh clock for the same retake section opens a new one-shot window.
    // A zero-second poll refresh must not clear the latch and restart a retry
    // ladder that already exhausted itself.
    if (state.sectionTimeLeftSeconds > 0
        && timerSubmitTriggeredRef.current === activeSection) {
      timerSubmitTriggeredRef.current = null;
    }
    const tick = () => {
      const anchor = timerAnchorRef.current;
      if (!anchor) return;
      const next = Math.max(0, anchor.seconds - Math.floor((Date.now() - anchor.at) / 1_000));
      setTicked({ state: anchor.state, seconds: next });
      // Never on top of a read still out: a newer read drops the older answer, so slow reads would never set the clock right.
      // The older page's reads have no deadline: one that never comes back is no longer waited for after a while.
      const readOut = stateReadsOpenRef.current > 0 && performance.now() - stateReadSentAtRef.current < REQUEST_DEADLINE_MS;
      if (clockWatch.jumped() && !readOut && performance.now() >= clockRereadAtRef.current) {
        clockRereadAtRef.current = performance.now() + CLOCK_REREAD_MS;
        void loadState().then(() => { clockRereadAtRef.current = 0; }, noteAuthError);
      }
      if (next === 0) {
        const alreadyTriggered = timerSubmitTriggeredRef.current === activeSection;
        timerSubmitTriggeredRef.current = activeSection;
        if (!alreadyTriggered && !submittingRef.current) {
          timeUpSubmitRef.current = activeSection;
          void submitRef.current(activeSection);
        }
      }
    };
    tick();
    const interval = window.setInterval(tick, 500);
    return () => window.clearInterval(interval);
  }, [activeSection, clockWatch, loadState, noteAuthError, state]);

  // Any state read answers the question about the time, not only the one the submit sent: that one may hang, or the
  // connection may be back for one read and gone for the next. Time left opens the paper again.
  useEffect(() => {
    if (!activeSection || timeUpSubmitRef.current !== activeSection || handInStartedRef.current === activeSection) return;
    if (state?.sectionTimeLeftSeconds == null) return;
    if (state.sectionTimeLeftSeconds <= TIME_UP_GRACE_SECONDS) { timeCheckRef.current?.answer(state); return; }
    timeCheckRef.current = null;
    reopenSection(activeSection);
  }, [activeSection, reopenSection, state]);

  // Another section, or none: what was noted about the last one's submit goes.
  useEffect(() => () => { timeUpSubmitRef.current = null; handInStartedRef.current = null; }, [activeSection]);

  // FR-014 gap > 0: a fixed countdown from the server's relative seconds; at
  // zero the state is read again, and the server stamps and opens the section.
  // A failed read is left to the poll, which shows the connection notice.
  const [gapRemaining, setGapRemaining] = useState<number | null>(null);
  const gapSeconds = inGap ? state?.selfPaced?.startsInSeconds ?? 0 : null;
  useEffect(() => {
    if (gapSeconds == null) { setGapRemaining(null); return undefined; }
    const at = Date.now();
    let reread = false;
    const tick = () => {
      const left = Math.max(0, gapSeconds - Math.floor((Date.now() - at) / 1_000));
      setGapRemaining(left);
      if (left === 0 && !reread) {
        reread = true;
        void loadState().catch(() => {});
      }
    };
    tick();
    const interval = window.setInterval(tick, 500);
    return () => window.clearInterval(interval);
  }, [gapSeconds, loadState, state?.selfPaced?.currentSection]);

  // FR-014: the embedded Reading/Listening page reports its questions
  // ({type:'mock-answers'}) so the "Submit section" box can list the blank
  // ones. Only from this frame, this origin and the open section.
  const [frameQuestions, setFrameQuestions] = useState<{ section: Section; list: { q: number; answered: boolean }[] } | null>(null);
  const answersSection = examRoom && state?.selfPaced && renderedSection && renderedSection !== 'writing' ? renderedSection : null;
  useEffect(() => {
    setFrameQuestions(null);
    if (!answersSection) return undefined;
    const message = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.origin !== window.location.origin || event.source !== frame.contentWindow) return;
      const list = mockFrameQuestions(event.data, answersSection);
      if (list) setFrameQuestions({ section: answersSection, list });
    };
    const ask = () => {
      try { frameRef.current?.contentWindow?.postMessage({ type: 'mock-answers-request' }, window.location.origin); } catch { /* the page reports on its own too */ }
    };
    window.addEventListener('message', message);
    const frame = frameRef.current;
    frame?.addEventListener('load', ask);
    ask();
    return () => {
      window.removeEventListener('message', message);
      frame?.removeEventListener('load', ask);
    };
  }, [answersSection]);

  useEffect(() => {
    const settled = isMockSubmitSettled(state, 'writing');
    if (settled || (activeSection === 'writing' && !submittingRef.current)) {
      finalWritingBodyRef.current = null;
    }
  }, [activeSection, state?.activeSection, state?.sitting.status, state?.sitting.writingSubmittedAt]);

  const startRetake = useCallback(async (section: Section) => {
    const sittingId = stateRef.current?.sitting.id;
    if (!sittingId || starting || startLockedRef.current) return;
    setStarting(section);
    setStartError(null);
    try {
      await apiRef.current.post(
        `/api/mock-exams/sittings/${encodeURIComponent(sittingId)}/sections/${section}/start`,
        {},
      );
      await loadState(sittingId);
    } catch (caught) {
      noteAuthError(caught);
      setStartError(userMessage(caught, 'Unable to start this section. Please try again.'));
    } finally { setStarting(null); }
  }, [loadState, noteAuthError, starting]);

  const startSpeaking = useCallback(async () => {
    const current = stateRef.current;
    if (!current || openingSpeaking) return;
    setOpeningSpeaking(true);
    try {
      const response = await apiRef.current.post<any>('/sessions', {
        mode: 'test_full',
        part: 1,
        topic: mockSpeakingTopic(current),
        sitting_id: current.sitting.id,
      });
      const sessionId = String(response?.session_id || response?.id || '').trim();
      if (!sessionId) throw new Error('invalid-speaking-session');
      window.location.assign(mockSpeakingHref(sessionId));
    } catch (caught) {
      if (examRoomRef.current && statusOf(caught) === 401) { noteAuthError(caught); setOpeningSpeaking(false); return; }
      setFatal(userMessage(caught, 'Unable to open Speaking. Try again or contact your invigilator.'));
      setOpeningSpeaking(false);
    }
  }, [noteAuthError, openingSpeaking]);

  // FR-013: run a submit that waited for the write right. The Writing room's
  // layout effect has already reconciled the boxes with the server by now.
  useEffect(() => {
    if (!examRoom || !canWrite) return;
    if (!blockedSubmitRef.current) return;
    const pending = replayBlockedMockSubmit({ held: blockedSubmitRef.current, submitting: submittingRef.current, state: stateRef.current });
    blockedSubmitRef.current = null;
    if (pending) void submitRef.current(pending.section as Section, pending.attempt);
  }, [canWrite, examRoom]);
  const writingLosesWork = useCallback(
    () => activeSectionRef.current === 'writing' && Boolean(writingBridgeRef.current?.hasUnsavedText?.()),
    [],
  );

  const registerWriting = useCallback((bridge: WritingBridge | null) => {
    writingBridgeRef.current = bridge;
  }, []);
  const frameSrc = useMemo(() => {
    if (!state || !renderedSection || renderedSection === 'writing') return null;
    try { return mockPlayerHref(state, renderedSection); } catch { return null; }
  }, [renderedSection, state?.exam.listeningTestId, state?.exam.readingTestCode, state?.sitting.id]);

  // EXAMMOCK-0071 FR-008: "Leave test" flushes the open section first and
  // reports what is still unsaved; never while the invigilator collects (FR-009).
  const awaitingCollectionRef = useRef(false);
  awaitingCollectionRef.current = awaitingCollectionFlush;
  const flushForExit = useCallback(async (): Promise<{ unsaved: number }> => {
    if (awaitingCollectionRef.current) throw new Error('mock-collection-in-progress');
    const section = activeSectionRef.current;
    if (!section) return { unsaved: 0 };
    let result: { unsaved: number };
    if (section === 'writing') {
      const bridge = writingBridgeRef.current;
      if (!bridge) return { unsaved: 1 };
      try { await bridge.flush(); result = { unsaved: 0 }; } catch { result = { unsaved: 1 }; }
    } else {
      result = { unsaved: await requestEmbedFlush(section, true) };
    }
    // FR-009 (HOLD on #2714): a collection that began while this flush was
    // waiting still refuses the exit, even when the flush itself succeeded.
    if (awaitingCollectionRef.current) throw new Error('mock-collection-in-progress');
    return result;
  }, [requestEmbedFlush]);
  const submitOutcome = useMemo(() => {
    if (!submitTrack) return null;
    const result = {
      section: submitTrack.section,
      ...mockSubmitOutcome({
        state,
        section: submitTrack.section,
        observed: observedSubmitRef.current.has(submitTrack.section),
        finalFlushSecured: flushSecuredRef.current.has(submitTrack.section),
        retries: submitTrack.retries,
        error: submitTrack.error,
      }),
    };
    // Out of retries while the connection is lost: the page sends once more by
    // itself when it returns, so there is nothing for the learner to press yet.
    return connectionLost && result.outcome === 'unconfirmed_manual'
      ? { ...result, outcome: 'unconfirmed' as const, retry: true, waitingForConnection: true }
      : result;
  }, [connectionLost, state, submitTrack]);
  // The submit sends the text read when it started, so the boxes stay locked
  // until the server has it: words typed after that would be lost without a word.
  const writingSubmitPending = submitOutcome?.section === 'writing'
    && ['submitting', 'unconfirmed', 'unconfirmed_manual'].includes(submitOutcome.outcome);
  // FR-006: the Writing save request stays here; the room keeps the rhythm.
  const saveWriting = useCallback((body: { task1_text: string; task2_text: string }, opts: { keepalive?: boolean; signal?: AbortSignal }) => {
    const sittingId = currentSittingRef.current;
    if (!sittingId) return Promise.reject(new Error('missing-mock-sitting'));
    return apiRef.current.postWith(`/api/mock-exams/sittings/${encodeURIComponent(sittingId)}/writing`, body, opts)
      .catch((caught: unknown) => { noteAuthError(caught); throw caught; });
  }, [noteAuthError]);
  // FR-010/FR-012: before the sign-in box, keep the Writing boxes on this device.
  // Reading/Listening answers live in the embedded child, which keeps its own copy.
  const saveLocalCopy = useCallback(() => {
    const bridge = writingBridgeRef.current as Partial<MockWritingBridge> | null;
    if (activeSectionRef.current !== 'writing') return true;
    return typeof bridge?.saveLocalCopy === 'function' ? bridge.saveLocalCopy() : false;
  }, []);
  const reloadFromServer = useCallback(() => loadState(), [loadState]);
  const retrySubmit = useCallback(() => {
    const section = submitTrack?.section;
    if (section && !submittingRef.current) void submitSection(section);
  }, [submitSection, submitTrack?.section]);

  if (status === 'signed-in' && !params.error && params.value && !params.value.sittingId && !state && phoneGate.decision !== 'allowed') {
    if (phoneGate.decision === 'measuring' || !narrowEntry) return <MockExamRunnerLoading />;
    return (
      <main className="me-test-shell">
        <FullTestPhoneBlock
          minWidth={phoneGate.minViewportPx}
          alreadyRunning={narrowEntry.running}
          startKnown={narrowEntry.read}
          onRetry={() => { setNarrowEntry(null); setNarrowEntryNonce((value) => value + 1); }}
          backHref="/tests"
          backLabel="Back to Mock tests"
          practiceHref="/practice"
          surface="/mock-exam"
          viewportWidth={phoneGate.width}
        />
      </main>
    );
  }

  // FR-001: the one branch, after every hook. Flag off: the code below is unchanged.
  if (examRoom) {
    return (
      <Suspense fallback={<MockExamRunnerLoading />}>
      <MockExamRoom
        loading={status === 'initial-loading' || (!state && !fatal)}
        fatal={fatal}
        openBlock={openBlock}
        linkError={Boolean(params.error)}
        onReload={() => setReloadNonce((value) => value + 1)}
        state={state}
        view={view}
        code={params.value?.code || null}
        ownerKey={user?.id || ''}
        connection={connection}
        rereading={rereading}
        collecting={awaitingCollectionFlush}
        section={renderedSection}
        remaining={remaining}
        timerLive={Boolean(activeSection) && state?.sectionTimeLeftSeconds != null}
        frameSrc={frameSrc}
        frameRef={frameRef}
        renderWriting={(onSaveStatus, MockWritingRoom) => (state && renderedSection === 'writing' ? (
          <MockWritingRoom
            key={`${state.sitting.id}:${user?.id || ''}`}
            state={state}
            ownerKey={user?.id || ''}
            locked={awaitingCollectionFlush || writingSubmitPending || (Boolean(activeSection) && state.sectionTimeLeftSeconds != null && remaining <= 0)}
            readOnly={!canWrite}
            register={registerWriting}
            saveWriting={saveWriting}
            onSaveStatus={onSaveStatus}
            refreshImage={refreshImage}
          />
        ) : null)}
        session={session}
        saveLocalCopy={saveLocalCopy}
        canWrite={canWrite}
        onWriteRightChange={setCanWrite}
        guardState={guardState}
        onGuardStateChange={setGuardState}
        reloadFromServer={reloadFromServer}
        capture={pendingCapture ? (
          <MockPostTestCapture
            skill={pendingCapture.section}
            envelope={pendingCapture.envelope}
            context="mock"
            completionLabel="Save confidence ratings and submit section"
            onComplete={completePostTestCapture}
          />
        ) : null}
        starting={starting}
        startError={startError}
        startLocked={startLocked}
        onStart={startRetake}
        onSpeaking={startSpeaking}
        openingSpeaking={openingSpeaking}
        outcome={submitOutcome}
        onRetrySubmit={retrySubmit}
        flushForExit={flushForExit}
        onSubmitSection={submitSection}
        gapRemaining={gapRemaining}
        frameQuestions={frameQuestions && frameQuestions.section === renderedSection ? frameQuestions.list : null}
        losesWork={writingLosesWork}
      />
      </Suspense>
    );
  }

  if (status === 'initial-loading' || (!state && !fatal)) return <MockExamRunnerLoading />;
  if (fatal && openBlock) return <OpenBlockCard block={openBlock} retry={() => setReloadNonce((value) => value + 1)} />;
  if (fatal) {
    return params.error
      ? <ErrorCard message={fatal} back={{ href: '/tests', label: 'Back to Mock Tests' }} />
      : <ErrorCard message={fatal} retry={() => setReloadNonce((value) => value + 1)} />;
  }
  if (!state) return <MockExamRunnerLoading />;
  if (view === 'void') return <ErrorCard message="This test has been cancelled. Contact your examiner for a new attempt." />;
  if ((view === 'waiting' || view === 'retake-menu') && !awaitingCollectionFlush) {
    return (
      <>
        {connection ? <div className="me-conn-banner" role="status" aria-live="polite">{CONNECTION_MESSAGES[connection]}</div> : null}
        <WaitingRoom state={state} code={params.value?.code || null} onStart={startRetake} starting={starting} startError={startError} startLocked={startLocked} />
      </>
    );
  }
  if (view === 'submitted') return <SubmittedCard state={state} onSpeaking={startSpeaking} openingSpeaking={openingSpeaking} />;
  if (view === 'released') return <MockExamRunnerLoading />;
  if (pendingCapture) return <MockPostTestCapture
    skill={pendingCapture.section}
    envelope={pendingCapture.envelope}
    context="mock"
    completionLabel="Save confidence ratings and submit section"
    onComplete={completePostTestCapture}
  />;

  return (
    <main className="me-test-shell">
      {phoneGate.narrowDuringAttempt ? <FullTestNarrowNotice open minWidth={phoneGate.minViewportPx} /> : null}
      {connection ? <div className="me-conn-banner" role="status" aria-live="polite">{CONNECTION_MESSAGES[connection]}</div> : null}
      {awaitingCollectionFlush ? <div className="me-conn-banner" role="status" aria-live="polite">Saving your final answers…</div> : null}
      <header className="me-bar">
        <span className={`me-timer${remaining <= WARN_SECONDS ? ' warn' : ''}`} role="timer">{formatMockTime(remaining)}</span>
        <div className="me-section-label">{renderedSection ? MOCK_SECTION_LABELS[renderedSection] : ''}</div>
        <span className="me-save-note">Answers saved automatically</span>
      </header>
      {remaining <= WARN_SECONDS ? <div className="me-warn-banner" role="status">Time is running out. This section will be submitted automatically.</div> : null}
      <section className="me-panels" aria-label={renderedSection ? `Test section ${renderedSection}` : 'Test section'}>
        {renderedSection === 'writing'
          ? <WritingWorkspace key={state.sitting.id} state={state} register={registerWriting} remaining={remaining} locked={awaitingCollectionFlush} refreshImage={refreshImage} />
          : frameSrc
            ? <iframe inert={awaitingCollectionFlush} ref={frameRef} src={frameSrc} title={`${renderedSection} test`} />
            : <ErrorCard message="Content for this section is unavailable. Contact your invigilator." />}
      </section>
    </main>
  );
}
