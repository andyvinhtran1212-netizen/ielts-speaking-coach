'use client';

// EXAMMOCK-0071 T002 (G08-T16): the exam-room branch of the mock runner. It only
// draws: every request, the clock, collection and submit stay in
// mock-exam-runner.tsx and arrive here as state and callbacks (FR-002).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';

import { MicCheck, type MicCheckCopy } from '@/components/learner/mic-check';
import { useRoomInFrame } from '@/components/exam-room/embedded-room-signal';
import { ExamRoomShell } from '@/components/exam-room/exam-room-shell';
import type { ExamRoomSaveStatus, ExamRoomSubmitOutcome } from '@/components/exam-room/types';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { removeAckedFromCopy } from '@/lib/exam-room/local-copy.mjs';
import { clockTime } from '@/lib/exam-room/submit-guard.mjs';
import {
  MOCK_OPEN_BLOCK_COPY, MOCK_START_NEEDS_WIDE, configuredMockSections, formatMockTime, mockWordCount, mockWritingTasks, selfPacedEntry, selfPacedPrevious, selfPacedView, submittedAtFor,
} from '@/lib/mock-exam-model.mjs';

import styles from './mock-exam-room.module.css';
import type { ConnectionState, MockOpenBlock, MockState, Section } from './mock-exam-runner';
import { MockWritingRoom } from './mock-writing-room';
// Tokens, base.css and fonts come from LegacyRoomRoot (lazyLegacyRoom in the runner).

export interface MockSubmitTrack {
  section: Section;
  /** Automatic retries already made for this submit. */
  retries: number;
  error: { status: number | null } | null;
}

export type MockRoomOutcome = {
  section: Section;
  outcome: 'idle' | 'submitting' | 'confirmed' | 'unconfirmed' | 'unconfirmed_manual' | 'closed_unconfirmed' | 'denied';
  retry: boolean;
  closedAt: string | null;
  savedUpTo: string | null;
  sectionSubmitted: boolean;
  /** Out of retries with the connection lost: sent once more when it returns. */
  waitingForConnection?: boolean;
};

export interface MockExamRoomProps {
  loading: boolean;
  fatal: string | null;
  /** The server did not seat the learner; `fatal` holds the same main sentence. */
  openBlock?: MockOpenBlock | null;
  /** The link has no code or sitting: the runner is already leaving for Full Test. */
  linkError: boolean;
  onReload(): void;
  state: MockState | null;
  view: string;
  code: string | null;
  ownerKey: string;
  connection: ConnectionState;
  /** The browser lost its connection, and no state read has finished since it came back. */
  rereading?: boolean;
  /** Invigilator collection: waiting for the last save of this section (FR-009). */
  collecting: boolean;
  section: Section | null;
  remaining: number;
  timerLive: boolean;
  frameSrc: string | null;
  frameRef: RefObject<HTMLIFrameElement | null>;
  /**
   * The Writing room; it reports its save state for the frame's status line (FR-006).
   * The component is handed over so that it loads with this lazy file, not with the runner.
   */
  renderWriting(onSaveStatus: (status: ExamRoomSaveStatus) => void, WritingRoom: typeof MockWritingRoom): ReactNode;
  capture: ReactNode;
  /** FR-012: `expired` after a 401 seen with `noRedirect`. */
  session: 'active' | 'expired';
  /** FR-010: writes the Writing boxes and reads them back; true when held. */
  saveLocalCopy(): boolean;
  /** FR-013: this tab holds the write right of the sitting. */
  canWrite: boolean;
  onWriteRightChange(canWrite: boolean): void;
  /**
   * The tab guard's own state. While it is `pending` or `acquiring` the tab has not
   * lost the right to anyone, so the room says it is opening rather than "another
   * tab". Omitted: treated as settled (a read-only tab shows the other-tab notice).
   */
  guardState?: 'pending' | 'writer' | 'read-only' | 'releasing' | 'acquiring' | 'stuck' | 'load-failed' | 'unsupported';
  onGuardStateChange?(state: 'pending' | 'writer' | 'read-only' | 'releasing' | 'acquiring' | 'stuck' | 'load-failed' | 'unsupported'): void;
  reloadFromServer(): Promise<unknown>;
  starting: Section | null;
  startError: string | null;
  /** FR-050: a narrow screen, and no section taken yet: starting one starts its clock. */
  startLocked: boolean;
  onStart(section: Section): void;
  onSpeaking(): void;
  openingSpeaking: boolean;
  outcome: MockRoomOutcome | null;
  onRetrySubmit(): void;
  flushForExit(): Promise<{ unsaved: number }>;
  /** FR-014 self-paced only: "Submit section" early; the next section starts at once. */
  onSubmitSection?(section: Section): Promise<void>;
  /** FR-014 gap > 0: seconds until the next section opens, counted by the runner. */
  gapRemaining?: number | null;
  /** FR-014: the embedded Reading/Listening page's questions, for the submit box. */
  frameQuestions?: ReadonlyArray<{ q: number; answered: boolean }> | null;
  /** Writing text typed but not yet acked, debounce included (FR-012 loss guard). */
  losesWork?(): boolean;
}

/** Section names on the strip and in the subtitle: words only, no emoji (FR-005). */
export const MOCK_ROOM_SECTION_NAMES: Record<Section, string> = {
  listening: 'Listening',
  reading: 'Reading',
  writing: 'Writing',
};

export const MOCK_ROOM_COPY = {
  titlePrefix: 'Mock test',
  autoSubmit: 'This section will be submitted automatically.',
  collecting: 'Saving your final answers…',
  submitted: '✓ Submitted',
  current: 'In progress',
  upcoming: 'Not started',
  strip: 'Test sections',
  exitHref: '/home',
  resultsHref: '/tests',
  /** FR-007: HH:MM only from the server's own marks, never this device's clock. */
  closed: (closedAt: string | null, savedUpTo: string | null) =>
    (closedAt ? `This section was closed by our server at ${closedAt}.` : 'This section was closed by our server.')
    + (savedUpTo ? ` Your answers were saved up to ${savedUpTo}.` : ''),
  // FR-007: the outcome of a section that has already given way to the next one.
  closedPrevious: (name: string, closedAt: string | null, savedUpTo: string | null) =>
    (closedAt ? `${name} was closed by our server at ${closedAt}.` : `${name} was closed by our server.`)
    + ' We could not confirm that its last answers were saved.'
    + (savedUpTo ? ` They were saved up to ${savedUpTo}.` : ''),
  connection: {
    offline: 'Connection lost. Keep this tab open without reloading; saving and submitting will retry automatically.',
    submitting: 'Submitting your answers. The connection is unstable; retrying…',
    submit_failed: 'Your answers have not been submitted yet. Keep this tab open. The invigilator can collect your saved answers.',
  } as Record<Exclude<ConnectionState, null>, string>,
  /** A submit is owed and the connection is lost: the page sends it by itself. */
  offlineOwed: 'Connection lost. Your answers are still on this page. Keep this tab open: they will be submitted when the connection returns.',
  waitingStart: { en: 'Waiting for the invigilator to start the test…', vi: 'Đang chờ giám thị bắt đầu bài thi…' },
  waitingNext: { en: 'Section submitted. Waiting for the invigilator to open the next section…', vi: 'Đã nộp phần thi. Đang chờ giám thị mở phần tiếp theo…' },
  /** FR-007: the section was closed without a confirmed last save, so nothing here says "submitted". */
  waitingNextUnconfirmed: { en: 'Waiting for the invigilator to open the next section…', vi: 'Đang chờ giám thị mở phần tiếp theo…' },
  retake: { en: 'Select a section to start. Each section has its own timer and is submitted automatically when time runs out.', vi: 'Chọn một phần để bắt đầu. Mỗi phần có đồng hồ riêng và tự nộp khi hết giờ.' },
  collected: { en: 'Test collected', vi: 'Bài thi đã được thu' },
  collectedBody: (days: number) => ({
    en: `Your answers have been received. Results are expected in ${days} days and will appear on the Mock Tests page.`,
    vi: `Bài của bạn đã tới máy chủ. Kết quả dự kiến có sau ${days} ngày và sẽ hiện ở trang Thi thử.`,
  }),
  collectedBodyUnconfirmed: (days: number) => ({
    en: `Results are expected in ${days} days and will appear on the Mock Tests page.`,
    vi: `Kết quả dự kiến có sau ${days} ngày và sẽ hiện ở trang Thi thử.`,
  }),
  speaking: { en: 'Complete the three-part Speaking section to finish the test.', vi: 'Hãy làm phần Speaking ba phần để hoàn thành bài thi.' },
  micCheck: {
    idleButton: { en: '🎙 Test microphone (5s)', vi: 'Thử micro 5 giây' },
    stopButton: { en: 'Stop test', vi: 'Dừng thử' },
    retryButton: { en: 'Test again', vi: 'Thử lại' },
    doneButton: { en: 'Done', vi: 'Xong' },
    recordingStatus: (secondsLeft: number) => ({
      en: `Recording microphone check… ${secondsLeft}s left`,
      vi: `Đang ghi thử micro… còn ${secondsLeft}s`,
    }),
    meterLabel: 'Microphone input level',
    playbackLabel: 'Play back microphone check',
    audibleResult: { en: 'Sound clear? Ready to start.', vi: 'Nghe rõ? Nếu rõ thì bắt đầu.' },
    silentResult: {
      en: 'No sound detected. Check your microphone or select another device in browser settings.',
      vi: 'Không nghe thấy tiếng. Kiểm tra micro hoặc chọn micro khác trong cài đặt trình duyệt.',
    },
    unmeasuredResult: {
      en: 'Could not measure input level — play back the clip to check your audio before starting.',
      vi: 'Không đo được mức âm — hãy bấm phát lại để tự nghe kiểm tra trước khi vào bài.',
    },
    iosNote: {
      en: 'On iPhone, Safari may ask for microphone permission again when the test opens.',
      vi: 'Trên iPhone có thể được hỏi quyền micro thêm một lần khi vào bài.',
    },
  } satisfies MicCheckCopy,
  awaitingReview: { en: 'Your results are awaiting examiner review.', vi: 'Kết quả đang chờ giám khảo chấm.' },
  cancelled: { en: 'This test has been cancelled. Contact your examiner for a new attempt.', vi: 'Lượt thi này đã bị huỷ. Hãy liên hệ giám khảo để được cấp lượt mới.' },
  error: { en: 'Unable to open the test', vi: 'Không mở được bài thi.' },
  unavailable: { en: 'Content for this section is unavailable. Contact your invigilator.', vi: 'Chưa mở được nội dung phần này. Hãy báo giám thị.' },
  opening: { en: 'Opening the test…', vi: 'Đang mở bài thi…' },
  otherTab: { en: 'This test is open in another tab. Continue there, or take over from the notice above.', vi: 'Bài thi đang mở ở một tab khác. Bạn làm tiếp ở tab đó, hoặc giành quyền ở dòng thông báo phía trên.' },
  signIn: { en: 'Your session has expired. Sign in again to continue the test.', vi: 'Phiên đăng nhập đã hết. Bạn đăng nhập lại để làm tiếp.' },
  writingDone: 'Time is up. Your test has been submitted.',
  /** FR-014: back-to-back self-paced sittings (MOCKORG-0086 plan 5.5). */
  selfPaced: {
    total: (minutes: number) => ({ en: `This test takes ${minutes} minutes.`, vi: `Bài thi kéo dài ${minutes} phút.` }),
    notice: {
      en: 'Once you start, the sections run back to back. You cannot pause between sections.',
      vi: 'Khi đã bắt đầu, các phần chạy liền nhau. Bạn không thể dừng giữa các phần.',
    },
    closes: (at: string) => ({
      en: `This test closes at ${at}. If you start now, the last section may still be running then; it carries on until its own time is up.`,
      vi: `Kỳ thi đóng lúc ${at}. Nếu bắt đầu bây giờ, phần cuối có thể vẫn đang chạy lúc đó; phần ấy vẫn chạy tới hết giờ của nó.`,
    }),
    start: 'Start test',
    next: (section: string) => `Section submitted. Next: ${section}`,
    nextUnconfirmed: (section: string) => `Next: ${section}`,
    between: { en: 'Section submitted. Opening the next section…', vi: 'Đã nộp phần thi. Đang mở phần tiếp theo…' },
    betweenUnconfirmed: { en: 'Opening the next section…', vi: 'Đang mở phần tiếp theo…' },
    gap: (section: string, clock: string) => ({
      en: `Section submitted. Next: ${section} starts in ${clock}.`,
      vi: `Đã nộp phần thi. Phần ${section} bắt đầu sau ${clock}.`,
    }),
    gapUnconfirmed: (section: string, clock: string) => ({
      en: `Next: ${section} starts in ${clock}.`,
      vi: `Phần ${section} bắt đầu sau ${clock}.`,
    }),
    closing: { en: 'Time is up. Your last section is being submitted…', vi: 'Hết giờ. Phần cuối đang được nộp…' },
    missed: { en: 'The window for this test has closed. Contact your teacher if you need a make-up test.', vi: 'Kỳ thi đã đóng. Bạn liên hệ giáo viên nếu cần thi bù.' },
    submitted: { en: 'Test submitted', vi: 'Đã nộp bài thi' },
  },
  writingCounts: (rows: { label: string; words: number }[]) => rows.map((row) => `${row.label}: ${row.words} words`).join(' · '),
} as const;

function Vi({ children }: { children: string }) {
  return <span lang="vi" className={styles.vi}>{children}</span>;
}

/** FR-005: text strip from the sitting's own sections; not a navigation control. */
export function MockSectionStrip({ state, current }: { state: MockState; current: Section | null }) {
  const sections = configuredMockSections(state) as Section[];
  return (
    <ol className={styles.strip} aria-label={MOCK_ROOM_COPY.strip} data-mock-section-strip="">
      {sections.map((s) => {
        const done = Boolean(submittedAtFor(state, s));
        const word = done ? MOCK_ROOM_COPY.submitted : s === current ? MOCK_ROOM_COPY.current : MOCK_ROOM_COPY.upcoming;
        return (
          <li
            key={s}
            aria-current={!done && s === current ? 'step' : undefined}
            data-section={s}
          >
            {MOCK_ROOM_SECTION_NAMES[s]} · {word}
          </li>
        );
      })}
    </ol>
  );
}

function Screen({ children }: { children: ReactNode }) {
  return <main className={styles.screen} data-mock-exam-room="" lang="en">{children}</main>;
}

/** HH:MM of a server timestamp (ISO), or null. */
function serverClock(at: string | null | undefined): string | null {
  if (!at) return null;
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? clockTime(ms) : null;
}

function ClosedNotice({ outcome }: { outcome: MockRoomOutcome | null }) {
  if (!outcome || outcome.outcome !== 'closed_unconfirmed') return null;
  return (
    <Notice kind="warning" lang="en">
      {MOCK_ROOM_COPY.closed(serverClock(outcome.closedAt), outcome.savedUpTo)}
    </Notice>
  );
}

/** FR-007: a closed, unconfirmed earlier section stays named on the next one, without locking it. */
function PreviousClosedNotice({ outcome, section }: { outcome: MockRoomOutcome | null; section: Section | null }) {
  if (!outcome || outcome.outcome !== 'closed_unconfirmed' || outcome.section === section) return null;
  const name = MOCK_ROOM_SECTION_NAMES[outcome.section as Section] ?? 'The previous section';
  return (
    <Notice kind="warning" lang="en">
      {MOCK_ROOM_COPY.closedPrevious(name, serverClock(outcome.closedAt), outcome.savedUpTo)}
    </Notice>
  );
}

function shellOutcome(outcome: MockRoomOutcome | null, section: Section | null): ExamRoomSubmitOutcome {
  if (!outcome || outcome.section !== section) return 'idle';
  if (outcome.outcome === 'denied') return 'idle'; // the runner shows its error screen (403/404)
  return outcome.outcome;
}

/** The embedded player; `onRoom` hears whether an exam room is on screen in it. */
function PlayerFrame({ frameRef, src, title, className, inert, onRoom }: {
  frameRef: RefObject<HTMLIFrameElement | null>; src: string; title: string; className: string; inert: boolean; onRoom(shown: boolean): void;
}) {
  const { inFrame, onLoad } = useRoomInFrame(frameRef, src);
  useEffect(() => { onRoom(inFrame); return () => onRoom(false); }, [inFrame, onRoom]);
  return <iframe className={className} inert={inert} ref={frameRef} onLoad={onLoad} src={src} title={title} />;
}

function returnHere() {
  return typeof window === 'undefined' ? '/mock-exam' : `${window.location.pathname}${window.location.search}`;
}

function SignInNotice() {
  return (
    <Notice kind="warning" lang="en" live="alert" action={<Button href={`/login?next=${encodeURIComponent(returnHere())}`}>Sign in again</Button>}>
      {MOCK_ROOM_COPY.signIn.en}<Vi>{MOCK_ROOM_COPY.signIn.vi}</Vi>
    </Notice>
  );
}

/** FR-006: only after the server confirmed the Writing submit, with each task's word count. */
function WritingConfirmed({ state, outcome }: { state: MockState; outcome: MockRoomOutcome | null }) {
  if (!outcome || outcome.section !== 'writing' || outcome.outcome !== 'confirmed') return null;
  const w = state.sitting.writingSubmission;
  return (
    <Notice kind="success" lang="en">
      {MOCK_ROOM_COPY.writingDone} {MOCK_ROOM_COPY.writingCounts(mockWritingTasks(state).map(({ slot, label }) => ({ label, words: mockWordCount(w[slot].text || '') })))}
    </Notice>
  );
}

function subscribeOnline(listener: () => void) {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
}

export function MockExamRoom(props: MockExamRoomProps) {
  const { state, view, outcome } = props;
  const [writingSave, setWritingSave] = useState<ExamRoomSaveStatus>({ state: 'idle' });
  // While the browser itself is offline the strip above the bottom bar says it all (FR-011).
  const browserOffline = useSyncExternalStore(subscribeOnline, () => navigator.onLine === false, () => false);
  const micCancelRef = useRef<(() => void) | null>(null);
  const [micCancelSignal, setMicCancelSignal] = useState(0);
  useEffect(() => {
    if (!props.openingSpeaking) return;
    micCancelRef.current?.();
    setMicCancelSignal((n) => n + 1);
  }, [props.openingSpeaking]);
  const [roomInFrame, setRoomInFrame] = useState(false);
  const onWritingSave = useCallback((status: ExamRoomSaveStatus) => setWritingSave(status), []);
  // FR-014: "Section submitted. Next: <section>" when a self-paced section
  // follows a submitted one; a status line for a few seconds, never a stop.
  const [nextBanner, setNextBanner] = useState<Section | null>(null);
  const bannerSection = state?.selfPaced && view === 'section' && props.section
    && selfPacedPrevious(state, props.section) ? props.section : null;
  useEffect(() => {
    if (!bannerSection) return undefined;
    setNextBanner(bannerSection);
    const timer = window.setTimeout(() => setNextBanner(null), 10_000);
    return () => window.clearTimeout(timer);
  }, [bannerSection]);
  // FR-010: once the server holds the Writing submit, a copy entry goes only
  // when the server holds exactly that text. A closed section whose last save
  // was not confirmed (closed_unconfirmed) keeps a different device text
  // (HOLD on #2715); expiry and sign-out still clear it.
  const sittingId = state?.sitting.id;
  const writingSubmittedAt = state?.sitting.writingSubmittedAt;
  const serverTask1 = state?.sitting.writingSubmission?.task1?.text ?? '';
  const serverTask2 = state?.sitting.writingSubmission?.task2?.text ?? '';
  useEffect(() => {
    if (!sittingId || !writingSubmittedAt || !props.ownerKey) return;
    let storage: Storage | null = null;
    try { storage = window.localStorage; } catch { storage = null; }
    removeAckedFromCopy(storage, {
      surface: 'mock', ownerKey: props.ownerKey, attemptKey: sittingId,
      entries: [{ q: 'task1', value: serverTask1 }, { q: 'task2', value: serverTask2 }],
    });
  }, [props.ownerKey, sittingId, writingSubmittedAt, serverTask1, serverTask2]);

  if (props.loading) return <Screen><PageState kind="loading" label="Loading" title="Loading the test" /></Screen>;
  if (props.fatal && props.openBlock) {
    const block = props.openBlock;
    const other = block.kind === 'other-test';
    return (
      <Screen>
        <PageState
          kind="error"
          headingLevel={1}
          label={other ? 'Not opened' : 'Error'}
          title={other ? MOCK_OPEN_BLOCK_COPY.otherTitle : MOCK_ROOM_COPY.error.en}
          body={<>{props.fatal}<Vi>{other ? MOCK_OPEN_BLOCK_COPY.otherVi : block.note || MOCK_ROOM_COPY.error.vi}</Vi></>}
          action={(
            <div className={styles.actions}>
              {other
                ? <Button href={`/mock-exam?sitting=${encodeURIComponent(block.sittingId)}`}>{MOCK_OPEN_BLOCK_COPY.otherAction}</Button>
                : <Button onClick={props.onReload}>Retry</Button>}
              <Button variant="secondary" href={MOCK_OPEN_BLOCK_COPY.backHref}>{MOCK_OPEN_BLOCK_COPY.back}</Button>
            </div>
          )}
        />
      </Screen>
    );
  }
  if (props.fatal) {
    return (
      <Screen>
        <PageState
          kind="error"
          headingLevel={1}
          label="Error"
          title={MOCK_ROOM_COPY.error.en}
          body={<>{props.fatal}<Vi>{MOCK_ROOM_COPY.error.vi}</Vi></>}
          action={props.linkError
            ? <Button href="/tests">Back to Mock Tests</Button>
            : <Button onClick={props.onReload}>Retry</Button>}
        />
      </Screen>
    );
  }
  if (!state || view === 'released') return <Screen><PageState kind="loading" label="Loading" title="Loading the test" /></Screen>;
  if (view === 'void') {
    return (
      <Screen>
        <PageState kind="error" headingLevel={1} label="Cancelled" title={MOCK_ROOM_COPY.error.en} body={<>{MOCK_ROOM_COPY.cancelled.en}<Vi>{MOCK_ROOM_COPY.cancelled.vi}</Vi></>} />
      </Screen>
    );
  }
  const examName = state.exam.examTitle || state.exam.readingTitle || props.code || 'IELTS';
  const sp = selfPacedView(state);
  const closedUnconfirmed = outcome?.outcome === 'closed_unconfirmed';

  if ((sp === 'entry' || sp === 'missed' || sp === 'between' || sp === 'gap' || sp === 'closing') && !props.collecting) {
    const entry = selfPacedEntry(state);
    const copy = MOCK_ROOM_COPY.selfPaced;
    const between = closedUnconfirmed ? copy.betweenUnconfirmed : copy.between;
    const closes = entry?.closesAt ? copy.closes(serverClock(entry.closesAt) || entry.closesAt) : null;
    return (
      <Screen>
        <section className={styles.card} data-mock-self-paced={sp}>
          <h1 className={styles.title}>{`${MOCK_ROOM_COPY.titlePrefix} · ${examName}`}</h1>
          {props.connection ? <Notice kind="warning" lang="en">{MOCK_ROOM_COPY.connection[props.connection]}</Notice> : null}
          {props.session === 'expired' ? <SignInNotice /> : null}
          <ClosedNotice outcome={outcome} />
          {props.startError ? <Notice kind="error" lang="en" live="alert">{props.startError}</Notice> : null}
          {sp === 'missed' ? <p className={styles.text} role="status">{copy.missed.en}<Vi>{copy.missed.vi}</Vi></p> : null}
          {sp === 'between' ? <p className={styles.text} role="status">{between.en}<Vi>{between.vi}</Vi></p> : null}
          {sp === 'closing' ? <p className={styles.text} role="status">{copy.closing.en}<Vi>{copy.closing.vi}</Vi></p> : null}
          {sp === 'gap' && state.selfPaced?.currentSection ? (() => {
            const line = (closedUnconfirmed ? copy.gapUnconfirmed : copy.gap)(
              MOCK_ROOM_SECTION_NAMES[state.selfPaced.currentSection],
              formatMockTime(props.gapRemaining ?? state.selfPaced.startsInSeconds),
            );
            // role="timer": read on demand, not announced every second.
            return <p className={styles.text} role="timer" data-mock-gap="">{line.en}<Vi>{line.vi}</Vi></p>;
          })() : null}
          {sp === 'entry' && entry ? (
            <>
              <p className={styles.text}>{copy.total(entry.totalMinutes).en}<Vi>{copy.total(entry.totalMinutes).vi}</Vi></p>
              <Notice kind="info" lang="en">{copy.notice.en}<Vi>{copy.notice.vi}</Vi></Notice>
              {closes ? <Notice kind="warning" lang="en">{closes.en}<Vi>{closes.vi}</Vi></Notice> : null}
            </>
          ) : null}
          <MockSectionStrip state={state} current={null} />
          {sp === 'entry' && props.startLocked ? <Notice kind="warning" lang="en">{MOCK_START_NEEDS_WIDE}</Notice> : null}
          {sp === 'entry' && entry?.firstSection ? (
            <Button
              disabled={props.startLocked || Boolean(props.starting)}
              loading={Boolean(props.starting)}
              loadingLabel="Opening…"
              onClick={() => props.onStart(entry.firstSection as Section)}
            >
              {copy.start}
            </Button>
          ) : null}
          {sp === 'missed' ? <Button variant="secondary" href={MOCK_ROOM_COPY.exitHref}>Back to home</Button> : null}
        </section>
      </Screen>
    );
  }

  if ((view === 'waiting' || view === 'retake-menu') && !props.collecting) {
    const retake = state.examMode === 'retake';
    const message = retake ? MOCK_ROOM_COPY.retake : state.activeSection === 'not_started' ? MOCK_ROOM_COPY.waitingStart
      : closedUnconfirmed ? MOCK_ROOM_COPY.waitingNextUnconfirmed : MOCK_ROOM_COPY.waitingNext;
    const sections = configuredMockSections(state) as Section[];
    return (
      <Screen>
        <section className={styles.card}>
          <h1 className={styles.title}>{`${retake ? 'Retake' : MOCK_ROOM_COPY.titlePrefix} · ${examName}`}</h1>
          {props.connection ? <Notice kind="warning" lang="en">{MOCK_ROOM_COPY.connection[props.connection]}</Notice> : null}
          {props.session === 'expired' ? <SignInNotice /> : null}
          <ClosedNotice outcome={outcome} />
          <WritingConfirmed state={state} outcome={outcome} />
          {props.startError ? <Notice kind="error" lang="en" live="alert">{props.startError}</Notice> : null}
          <p className={styles.text} role="status">{message.en}<Vi>{message.vi}</Vi></p>
          <MockSectionStrip state={state} current={null} />
          {retake && props.startLocked ? <Notice kind="warning" lang="en">{MOCK_START_NEEDS_WIDE}</Notice> : null}
          {retake ? (
            <div className={styles.actions}>
              {sections.filter((s) => !submittedAtFor(state, s)).map((s) => (
                <Button
                  key={s}
                  disabled={props.startLocked || Boolean(props.starting)}
                  loading={props.starting === s}
                  loadingLabel="Opening…"
                  onClick={() => props.onStart(s)}
                >
                  {`Start ${MOCK_ROOM_SECTION_NAMES[s]}`}
                </Button>
              ))}
            </div>
          ) : null}
        </section>
      </Screen>
    );
  }
  if (view === 'submitted') {
    const speakingPending = state.sitting.status === 'speaking_pending';
    const body = (closedUnconfirmed ? MOCK_ROOM_COPY.collectedBodyUnconfirmed : MOCK_ROOM_COPY.collectedBody)(state.exam.reviewSlaDays ?? 3);
    return (
      <Screen>
        <section className={styles.card}>
          {state.selfPaced && !closedUnconfirmed
            ? <h1 className={styles.title}>{MOCK_ROOM_COPY.selfPaced.submitted.en}<Vi>{MOCK_ROOM_COPY.selfPaced.submitted.vi}</Vi></h1>
            : <h1 className={styles.title}>{MOCK_ROOM_COPY.collected.en}<Vi>{MOCK_ROOM_COPY.collected.vi}</Vi></h1>}
          {props.session === 'expired' ? <SignInNotice /> : null}
          <ClosedNotice outcome={outcome} />
          <WritingConfirmed state={state} outcome={outcome} />
          <p className={styles.text}>{body.en}<Vi>{body.vi}</Vi></p>
          {speakingPending ? (
            <>
              <p className={styles.text}>
                {state.speakingResume?.expiredRestart
                  ? <>Your previous Speaking attempt expired after 24 hours. Starting again will begin a new attempt.<Vi>Phần Speaking trước đã hết hạn sau 24 giờ. Bấm lại sẽ bắt đầu lượt mới từ đầu.</Vi></>
                  : <>{MOCK_ROOM_COPY.speaking.en}<Vi>{MOCK_ROOM_COPY.speaking.vi}</Vi></>}
              </p>
              <MicCheck copy={MOCK_ROOM_COPY.micCheck} cancelRef={micCancelRef} cancelSignal={micCancelSignal} />
              <Button
                disabled={props.openingSpeaking}
                loading={props.openingSpeaking}
                loadingLabel="Opening…"
                onClick={() => {
                  micCancelRef.current?.();
                  setMicCancelSignal((n) => n + 1);
                  props.onSpeaking();
                }}
              >
                {state.speakingResume?.hasInProgress ? 'Continue Speaking →' : 'Start Speaking →'}
              </Button>
            </>
          ) : <p className={styles.text}>{MOCK_ROOM_COPY.awaitingReview.en}<Vi>{MOCK_ROOM_COPY.awaitingReview.vi}</Vi></p>}
          <Button variant="secondary" href={MOCK_ROOM_COPY.resultsHref}>Back to Mock Tests</Button>
        </section>
      </Screen>
    );
  }
  if (props.capture) return <>{props.capture}</>;

  const section = props.section;
  const sections = configuredMockSections(state) as Section[];
  const index = section ? sections.indexOf(section) : -1;
  const shellResult = shellOutcome(outcome, section);
  const subtitle = section && index >= 0 ? `Section ${index + 1} of ${sections.length}: ${MOCK_ROOM_SECTION_NAMES[section]}` : undefined;
  // Nothing above the paper either while the page looks at what the server has: only a read that fails is news.
  const stripSaysIt = props.connection === 'offline' && (browserOffline || Boolean(props.rereading));
  const waiting = !props.canWrite && (props.guardState === 'pending' || props.guardState === 'acquiring');
  const body = (
    <div className={styles.section} data-mock-section={section || ''}>
      <h1 className={styles.srOnly}>{`${MOCK_ROOM_COPY.titlePrefix}: ${section ? MOCK_ROOM_SECTION_NAMES[section] : examName}`}</h1>
      <div className={styles.top}>
        <MockSectionStrip state={state} current={section} />
        {nextBanner && nextBanner === section
          ? <Notice kind={closedUnconfirmed ? 'info' : 'success'} lang="en" live="status">{(closedUnconfirmed ? MOCK_ROOM_COPY.selfPaced.nextUnconfirmed : MOCK_ROOM_COPY.selfPaced.next)(MOCK_ROOM_SECTION_NAMES[nextBanner])}</Notice>
          : null}
        <PreviousClosedNotice outcome={outcome} section={section} />
        {props.collecting ? <Notice kind="info" lang="en" live="status">{MOCK_ROOM_COPY.collecting}</Notice> : null}
        {outcome?.waitingForConnection
          ? <Notice kind="warning" lang="en">{MOCK_ROOM_COPY.offlineOwed}</Notice>
          : props.connection && !stripSaysIt ? <Notice kind="warning" lang="en">{MOCK_ROOM_COPY.connection[props.connection]}</Notice> : null}
        {props.timerLive && props.remaining > 0 && props.remaining <= 5 * 60
          ? <p className={styles.text} role="note">{MOCK_ROOM_COPY.autoSubmit}</p>
          : null}
      </div>
      <div className={styles.work} inert={props.collecting || undefined} aria-busy={props.collecting || undefined}>
        {section === 'writing'
          ? props.renderWriting(onWritingSave, MockWritingRoom)
          : waiting
            // FR-013: the guard has not decided yet: this tab has not lost the right to
            // anyone, so no "other tab" claim and no child yet.
            ? <p className={`${styles.text} ${styles.message}`} role="status" aria-busy="true">{MOCK_ROOM_COPY.opening.en}<Vi>{MOCK_ROOM_COPY.opening.vi}</Vi></p>
            : !props.canWrite
              // FR-013: a read-only tab does not load the child (it keeps its own lock).
              ? <div className={styles.message}><Notice kind="info" lang="en">{MOCK_ROOM_COPY.otherTab.en}<Vi>{MOCK_ROOM_COPY.otherTab.vi}</Vi></Notice></div>
              : props.frameSrc
                // Embedded child players run their own exam room in `embedded` mode (FR-003).
                ? <PlayerFrame onRoom={setRoomInFrame} className={shellResult === 'idle' ? styles.frame : `${styles.frame} ${styles.frameBelowResult}`} inert={props.collecting} frameRef={props.frameRef} src={props.frameSrc} title={`${section} test`} />
                : <div className={styles.message}><Notice kind="error" lang="en">{MOCK_ROOM_COPY.unavailable.en}<Vi>{MOCK_ROOM_COPY.unavailable.vi}</Vi></Notice></div>}
      </div>
    </div>
  );
  return (
    <ExamRoomShell
      key={section || 'none'}
      mode="test"
      surface="mock"
      connectionShownInFrame={roomInFrame}
      isFullTest
      attemptKey={state.sitting.id}
      title={`${MOCK_ROOM_COPY.titlePrefix} · ${examName}`}
      subtitle={subtitle}
      // The runner owns the clock and the timed submit; the frame only shows it (FR-003).
      timer={props.timerLive ? { kind: 'countdown', remainingSeconds: props.remaining, onExpire: () => {} } : null}
      saveStatus={section === 'writing' ? writingSave : { state: 'idle' }}
      layout={{ kind: 'single', body, fill: true }}
      // FR-014: the box lists blank questions of the embedded Reading/Listening
      // page (reported by the page itself); no navigator, since no sections.
      questions={state.selfPaced && section && section !== 'writing' && props.frameQuestions
        ? props.frameQuestions.map((item) => ({ q: item.q, sectionId: section, answered: item.answered, flagged: false }))
        : undefined}
      // FR-004: no manual submit in sequential, live and retake; the shell gets
      // `submit` only to show the runner's outcome (FR-007). FR-014: a
      // self-paced sitting has "Submit section" through the frame's box.
      submit={state.selfPaced && section && props.onSubmitSection ? {
        label: 'Submit section',
        onSubmit: () => props.onSubmitSection!(section),
        outcome: shellResult,
        closedAt: serverClock(outcome?.closedAt) ?? undefined,
        savedUpTo: outcome?.savedUpTo ?? undefined,
        onRetry: props.onRetrySubmit,
      } : shellResult !== 'idle' ? {
        label: 'Submit section',
        onSubmit: () => Promise.resolve(),
        outcome: shellResult,
        closedAt: serverClock(outcome?.closedAt) ?? undefined,
        savedUpTo: outcome?.savedUpTo ?? undefined,
        onRetry: props.onRetrySubmit,
      } : undefined}
      // FR-009: no leaving while the invigilator collects; the shell closes an open box.
      exit={{ href: MOCK_ROOM_COPY.exitHref, flush: props.flushForExit, losesWork: () => Boolean(props.losesWork?.()), locked: props.collecting }}
      ownerKey={props.ownerKey}
      session={props.session}
      onSessionExpired={{ saveLocalCopy: props.saveLocalCopy, returnUrl: returnHere() }}
      tabGuard={{ reloadFromServer: props.reloadFromServer, onWriteRightChange: props.onWriteRightChange, onGuardStateChange: props.onGuardStateChange }}
    />
  );
}
