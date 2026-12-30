'use client';

// EXAMLISTENP-0069 T002: the exam-room branch of the Listening practice runner.
// `ProgrammeFormRunner` keeps every request, hook and handler; when
// `examRoomEnabled(LISTENING_PRACTICE_SURFACE)` is on it renders this frame
// instead of its own footer, chips and native <audio controls>:
//   FR-002–FR-004 submit box (shell), FR-005 save status with a time,
//   FR-006 navigator from the question groups, FR-007/FR-008 AudioPlayer over
//   the runner's own <audio>, FR-009 account-bound local copy and the legacy
//   draft choice, FR-010 offline and 401, FR-011 only the active runner holds
//   the box, banner and write lock, FR-012 one writing tab per attempt.
import { useEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode, type RefObject } from 'react';

import { ExamRoomAudioPlayer } from '@/components/exam-room/audio-player';
import { ExamRoomShell } from '@/components/exam-room/exam-room-shell';
import type { ExamRoomQuestion, ExamRoomSaveStatus, ExamRoomSection, ExamRoomSession } from '@/components/exam-room/types';
import type { AudioLoop, AudioPlayerState } from '@/components/ui/audio-player';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { pauseOtherListeningAudio } from '@/components/listening-question-audio';
import { LISTENING_PRACTICE_SURFACE } from '@/lib/listening-programme-answer-queue.mjs';
import { applyListeningSpeed, readListeningSpeed, rememberListeningSpeed } from '@/lib/listening-speed-preference.mjs';

import styles from './programme-form-room.module.css';

/** A question whose on-device value differs from the saved one and was never sent on its own. */
export interface ProgrammeAskItem { qNum: number; label: string; local: string; saved: string }

/**
 * Media element → AudioPlayer state; the runner keeps the element and its src.
 * `speedOwner` is the account whose remembered speed applies (522); null plays at 1×.
 */
function useMediaState(audioRef: RefObject<HTMLAudioElement | null>, version: string, speedOwner: string | null) {
  const [snapshot, setSnapshot] = useState({ current: 0, duration: 0, playing: false, waiting: false, error: false, speed: 1 });
  const [loop, setLoop] = useState<AudioLoop>({});
  const loopRef = useRef(loop);
  loopRef.current = loop;
  const speedRef = useRef(1);
  useEffect(() => {
    const element = audioRef.current;
    speedRef.current = readListeningSpeed(speedOwner);
    setSnapshot({ current: 0, duration: 0, playing: false, waiting: false, error: false, speed: 1 });
    setLoop({});
    if (!element) return undefined;
    const read = (patch: Partial<typeof snapshot> = {}) => setSnapshot((prev) => ({
      ...prev,
      current: element.currentTime || 0,
      duration: Number.isFinite(element.duration) ? element.duration : 0,
      playing: !element.paused,
      speed: element.playbackRate || 1,
      ...patch,
    }));
    const onTime = () => {
      const { a, b } = loopRef.current;
      if (a != null && b != null && element.currentTime >= b) element.currentTime = a;
      read();
    };
    const handlers: Array<[string, () => void]> = [
      ['timeupdate', onTime],
      ['durationchange', () => read()],
      ['loadedmetadata', () => { applyListeningSpeed(element, speedRef.current); read({ error: false }); }],
      ['play', () => read({ waiting: false })],
      ['playing', () => read({ waiting: false })],
      ['pause', () => read()],
      ['waiting', () => read({ waiting: true })],
      ['ratechange', () => read()],
      ['ended', () => read({ playing: false })],
      ['error', () => read({ error: true, playing: false })],
    ];
    for (const [name, fn] of handlers) element.addEventListener(name, fn);
    // Before any clip works out when to stop, and also when the metadata is already in.
    applyListeningSpeed(element, speedRef.current);
    // A cached file can have its metadata, and a refused one its error, before this effect runs: the event is already gone.
    if (element.error) read({ error: true, playing: false });
    else if (element.readyState >= 1) read();
    return () => { for (const [name, fn] of handlers) element.removeEventListener(name, fn); };
  }, [audioRef, version, speedOwner]);
  const chooseSpeed = (speed: number) => {
    speedRef.current = speed;
    applyListeningSpeed(audioRef.current, speed);
    rememberListeningSpeed(speedOwner, speed);
  };
  return { snapshot, loop, setLoop, chooseSpeed };
}

/**
 * While the player sits on top of the questions, the window keeps its height clear: Tab or a jump to a
 * question must not land under it. Side by side, the frame's own scroll padding is enough.
 */
function usePlayerScrollPadding(playerRef: RefObject<HTMLElement | null>, active: boolean) {
  useEffect(() => {
    const player = playerRef.current;
    const page = player?.parentElement;
    if (!active || !player || !page || typeof ResizeObserver === 'undefined') return undefined;
    const root = document.documentElement;
    const measure = () => {
      const stacked = player.offsetWidth >= page.clientWidth;
      if (!stacked || !player.offsetHeight) { root.style.removeProperty('scroll-padding-top'); return; }
      const top = Number.parseFloat(getComputedStyle(player).top) || 0;
      root.style.setProperty('scroll-padding-top', `${Math.ceil(top + player.offsetHeight)}px`);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(player);
    observer.observe(page);
    return () => { observer.disconnect(); root.style.removeProperty('scroll-padding-top'); };
  }, [playerRef, active]);
}

/**
 * WebKit leaves a choice alone once part of it shows, even with its edge under a bar: bring the whole row clear.
 * It scrolls only after the event, so look one frame later. A tap or a click moves nothing.
 */
function showWholeField(event: FocusEvent<HTMLElement>) {
  const field = event.target;
  requestAnimationFrame(() => {
    if (document.activeElement !== field || !field.matches(':focus-visible')) return;
    (field.closest('label') ?? field).scrollIntoView?.({ block: 'nearest' });
  });
}

export type ProgrammeOnceState = 'ready' | 'starting' | 'playing' | 'paused' | 'unconfirmed' | 'done';

export interface ProgrammeFormRoomProps {
  active: boolean;
  embedded: boolean;
  title: string;
  attemptId: string;
  ownerKey: string;
  exitHref: string;
  saveState: 'idle' | 'saving' | 'saved' | 'error';
  /** 545: a re-save of the failed answers is due by itself. */
  resaveWaiting: boolean;
  lastSavedAt: Date | null;
  onRetrySave(): void;
  sections: ExamRoomSection[];
  questions: ExamRoomQuestion[];
  currentQ?: number;
  onJump(q: number): void;
  /** FR-003: a check-answer request is running. */
  revealing: boolean;
  onSubmit(): Promise<void>;
  /** The attempt is closed on the server: why, and the way to its result when it was submitted. */
  closed?: { text: string; onOpenResult?(): void };
  flush(): Promise<{ unsaved: number }>;
  losesWork(): boolean;
  /** Writes every current answer into the local copy and reads it back. */
  secureCopy(): boolean;
  session: ExamRoomSession;
  reloadFromServer(): Promise<unknown>;
  onWriteRightChange(canWrite: boolean): void;
  ask: ProgrammeAskItem[];
  onAskChoice(item: ProgrammeAskItem, choice: 'use-local' | 'keep-saved'): void;
  audio: {
    audioRef: RefObject<HTMLAudioElement | null>;
    version: string;
    policy: 'practice' | 'once';
    title: string;
    available: boolean;
    onceState: ProgrammeOnceState;
    onceMessage: string;
    /** `once`: start, resume after a drop, or confirm an unconfirmed start. */
    onOncePlay(): void;
    onRetry?(): void;
  };
  /** Variant select, retry button, alerts and the hidden <audio>, as the runner draws them. */
  audioExtras: ReactNode;
  progress: { tried: string; /** Labels of the questions already compared with the answer, in order. */ compared: string[] };
  body: ReactNode;
}

function RoomAudio({ audio, active, ownerKey }: { audio: ProgrammeFormRoomProps['audio']; active: boolean; ownerKey: string }) {
  const { snapshot, loop, setLoop, chooseSpeed } = useMediaState(audio.audioRef, audio.version, audio.policy === 'practice' ? ownerKey : null);
  const element = () => audio.audioRef.current;
  const playOnce = () => { applyListeningSpeed(element(), 1); audio.onOncePlay(); };
  if (!audio.available) return null;
  if (audio.policy === 'once') {
    const state: AudioPlayerState = audio.onceState === 'done' ? 'locked'
      : snapshot.error ? 'error'
        : audio.onceState === 'starting' || (audio.onceState === 'playing' && snapshot.waiting) ? 'loading'
          : audio.onceState === 'playing' && snapshot.playing ? 'playing'
            : audio.onceState === 'ready' ? 'ready' : 'paused';
    // Nothing to reach while answering: before the one listen starts, and after it is used. On a low
    // screen these tall boxes scroll away with the page instead of covering the questions.
    const resting = state === 'locked' || state === 'ready' || audio.onceState === 'starting';
    return (
      <div
        className={styles.audio}
        data-resting={resting ? '' : undefined}
        data-confirming={audio.onceState === 'unconfirmed' ? '' : undefined}
      >
        <ExamRoomAudioPlayer
          key={audio.version}
          policy="once"
          lang="vi"
          title={audio.title}
          state={state}
          current={snapshot.current}
          duration={snapshot.duration}
          stoppedAt={snapshot.current}
          resumeAt={audio.onceState !== 'ready' && audio.onceState !== 'done' && snapshot.current > 0 ? snapshot.current : undefined}
          lockedNote="Đã nghe · đã khoá"
          onPlay={playOnce}
          onRetry={() => {
            // A once-only recording resumes where it stopped: `load()` rewinds
            // to 0, so put the position back once the metadata is in (Codex P2 on #2592).
            const media = element();
            const at = media?.currentTime || 0;
            media?.load();
            if (media && at > 0) media.addEventListener('loadedmetadata', () => { media.currentTime = at; }, { once: true });
            audio.onRetry?.();
          }}
        />
        {audio.onceState === 'unconfirmed' ? <Button variant="secondary" size="sm" onClick={playOnce}>Xác nhận lượt nghe</Button> : null}
        {audio.onceMessage ? <p role="status">{audio.onceMessage}</p> : null}
      </div>
    );
  }
  const state: AudioPlayerState = snapshot.error ? 'error' : snapshot.waiting ? 'loading' : snapshot.playing ? 'playing' : snapshot.duration ? 'paused' : 'ready';
  return (
    <div className={styles.audio}>
      <ExamRoomAudioPlayer
        key={audio.version}
        policy="practice"
        layout="phone"
        className={styles.player}
        lang="vi"
        ownsSpaceKey={active}
        title={audio.title}
        state={state}
        current={snapshot.current}
        duration={snapshot.duration}
        speed={snapshot.speed}
        loop={loop}
        stoppedAt={snapshot.current}
        onPlay={() => {
          const media = element();
          if (!media) return;
          pauseOtherListeningAudio(media);
          void media.play().catch(() => undefined);
        }}
        onPause={() => element()?.pause()}
        onSeek={(seconds) => { const media = element(); if (media) media.currentTime = Math.max(0, seconds); }}
        onSpeed={chooseSpeed}
        onSetA={() => setLoop({ a: element()?.currentTime ?? 0 })}
        onSetB={() => setLoop((prev) => ({ ...prev, b: element()?.currentTime ?? undefined }))}
        onClearLoop={() => setLoop({})}
        onRetry={() => { element()?.load(); audio.onRetry?.(); }}
      />
    </div>
  );
}

function AskPanel({ ask, onAskChoice }: Pick<ProgrammeFormRoomProps, 'ask' | 'onAskChoice'>) {
  if (!ask.length) return null;
  return (
    <Notice kind="warning" title="Có câu trả lời trên máy này khác bản đã lưu">
      <ul>
        {ask.map((item) => (
          <li key={`${item.qNum}:${item.local}`}>
            Câu {item.label}: trên máy này là “{item.local || '(trống)'}”, đã lưu là “{item.saved || '(trống)'}”.{' '}
            <Button size="sm" onClick={() => onAskChoice(item, 'use-local')}>Dùng câu trên máy này</Button>{' '}
            <Button size="sm" variant="secondary" onClick={() => onAskChoice(item, 'keep-saved')}>Giữ câu đã lưu</Button>
          </li>
        ))}
      </ul>
    </Notice>
  );
}

/** Every answer has just locked and this sits below the last one: bring it into view, its action focused. */
function ClosedNotice({ closed, active, lessonHref }: { closed: NonNullable<ProgrammeFormRoomProps['closed']>; active: boolean; lessonHref: string }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(active);
  useEffect(() => {
    const action = activeRef.current ? boxRef.current?.querySelector<HTMLElement>('button, a') : null;
    if (!action) return;
    action.scrollIntoView?.({ block: 'center' });
    action.focus({ preventScroll: true });
  }, []);
  return (
    <div ref={boxRef} className={styles.closed}>
      {closed.onOpenResult
        ? <Notice live="alert" action={<Button onClick={closed.onOpenResult}>Xem kết quả</Button>}>{closed.text}</Notice>
        : <Notice kind="warning" action={<Button variant="secondary" href={lessonHref}>Về bài học</Button>}>{closed.text}</Notice>}
    </div>
  );
}

export function ProgrammeFormRoom(props: ProgrammeFormRoomProps) {
  const {
    active, embedded, title, attemptId, ownerKey, exitHref, saveState, resaveWaiting, lastSavedAt, onRetrySave, sections, questions,
    currentQ, onJump, revealing, onSubmit, closed, flush, losesWork, secureCopy, session, reloadFromServer, onWriteRightChange,
    ask, onAskChoice, audio, audioExtras, progress, body,
  } = props;

  // FR-011: a runner that stops being active saves its queue first, then lets go of the write lock.
  const [holdsLock, setHoldsLock] = useState(active);
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => {
    if (active) { setHoldsLock(true); return undefined; }
    let live = true;
    flushRef.current().catch(() => undefined).finally(() => { if (live) setHoldsLock(false); });
    return () => { live = false; };
  }, [active]);

  const saveStatus = useMemo<ExamRoomSaveStatus>(() => {
    if (saveState === 'saving') return { state: 'saving', lastSavedAt: lastSavedAt ?? undefined };
    if (saveState === 'error') return { state: 'failed', lastSavedAt: lastSavedAt ?? undefined, unsaved: 1, stopped: !resaveWaiting, onRetry: onRetrySave };
    if (saveState === 'saved' && lastSavedAt) return { state: 'saved', lastSavedAt };
    return { state: 'idle', lastSavedAt: lastSavedAt ?? undefined };
  }, [saveState, resaveWaiting, lastSavedAt, onRetrySave]);

  // FR-011/FR-012: a runner without the lock may not write, even if nothing shows its inputs.
  const writeRightRef = useRef(onWriteRightChange);
  writeRightRef.current = onWriteRightChange;
  useEffect(() => { if (!holdsLock) writeRightRef.current(false); }, [holdsLock]);

  const tabGuard = useMemo(() => holdsLock ? {
    // FR-012: hand over only when every answer is acked or read back from the local copy.
    flush: async () => {
      let unsaved = 0;
      try { unsaved = (await flushRef.current()).unsaved; } catch { unsaved = 1; }
      return { secured: unsaved === 0 || secureCopy(), unsaved };
    },
    reloadFromServer,
    onWriteRightChange,
  } : undefined, [holdsLock, secureCopy, reloadFromServer, onWriteRightChange]);

  const playerRef = useRef<HTMLElement>(null);
  usePlayerScrollPadding(playerRef, active);

  const room = (
    <div className={styles.workspace}>
      <div className={styles.columns} data-embedded={embedded ? '' : undefined}>
        <aside ref={playerRef} className={styles.side} aria-label="Trình phát bài nghe">
          <RoomAudio audio={audio} active={active} ownerKey={ownerKey} />
        </aside>
        <div className={styles.main} onFocus={showWholeField}>
          {/* The title already shows in the top bar and the player; the 80-day page has its own h1. */}
          {embedded ? null : <h1 className={styles.srOnly}>{title}</h1>}
          <AskPanel ask={ask} onAskChoice={onAskChoice} />
          <div className={styles.notes}>
            <p>Nghe, thử trả lời và sửa lại. Đây không phải bài tính band IELTS.</p>
            {audioExtras}
            <p>
              {progress.tried}
              {progress.compared.length ? ` · Đã đối chiếu: câu ${progress.compared.join(', ')} · Lượt học có hỗ trợ` : null}
            </p>
          </div>
          {body}
          {closed ? <ClosedNotice closed={closed} active={active} lessonHref={exitHref} /> : null}
        </div>
      </div>
    </div>
  );

  return (
    <div className={`programme-runner programme-runner--exam-room ${styles.room}`} data-exam-room-surface={LISTENING_PRACTICE_SURFACE}>
      <ExamRoomShell
        mode="practice"
        surface={LISTENING_PRACTICE_SURFACE}
        // FR-011: the 80-day page keeps its own header; `bare` drops the shell's top bar and
        // leave box but keeps the bottom bar, submit box, session box and tab lock.
        bare={embedded}
        attemptKey={attemptId}
        title={title}
        saveStatus={saveStatus}
        sections={sections}
        questions={questions}
        currentQ={currentQ}
        onJump={onJump}
        layout={{ kind: 'single', body: room }}
        submit={active ? {
          // FR-002 (copy follows EXAMROOM-0066, approved 23/11 11:06Z): the shell's "Nộp bài?" /
          // "Nộp bài khi còn N câu chưa trả lời?" and "Quay lại làm tiếp"; only the confirm label
          // is this surface's. Esc or the stay button closes the box, focus back on the button.
          label: 'Hoàn thành và xem lại',
          onSubmit,
          disabledReason: closed ? 'Lượt làm đã đóng.' : undefined,
          // FR-003: the box stays usable; the confirm waits for the check to finish.
          extraWarning: revealing ? <span role="status">Đang đối chiếu, chờ một chút.</span> : undefined,
        } : undefined}
        exit={{ href: exitHref, flush, losesWork }}
        ownerKey={ownerKey}
        onSessionExpired={{ saveLocalCopy: secureCopy, returnUrl: typeof window === 'undefined' ? '/' : `${window.location.pathname}${window.location.search}` }}
        session={active ? session : 'active'}
        tabGuard={tabGuard}
      />
    </div>
  );
}
