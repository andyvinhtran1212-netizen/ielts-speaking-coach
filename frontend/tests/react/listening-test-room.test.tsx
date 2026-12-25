// EXAMLISTENT-0070 T002 (G08-T14): the Listening test drawn in the exam room.
import { roomAudioError } from '@/lib/listening-room-audio-error';
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  ListeningTestRoom, listeningAudioStatus, listeningPlayerLayout, listeningRoomSaveStatus, type ListeningTestRoomProps,
} from '@/app/(authed-listening-player)/listening/test/session/listening-test-room';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function props(overrides: Partial<ListeningTestRoomProps> = {}): ListeningTestRoomProps {
  return {
    phase: 'inprogress',
    error: '',
    title: 'Cambridge 18 Test 1',
    practice: false,
    isFullTest: true,
    adminPreview: false,
    embedded: false,
    attemptId: 'att-1',
    ownerKey: 'user-1',
    backHref: '/listening',
    sectionNums: [1, 2, 3, 4],
    activeSection: 2,
    questionsBySection: new Map([[1, [1, 2]], [2, [3, 4]], [3, [5]], [4, [6]]]),
    answers: new Map([[1, 'library']]),
    saveStates: new Map(),
    lastSavedAt: null,
    currentQuestion: 3,
    reviewQuestions: new Set(),
    flagsReady: true,
    resumeAvailable: false,
    admissionRequired: false,
    savedAnswerCount: 0,
    submitBlocked: '',
    session: 'active',
    audio: {
      policy: 'test', playing: true, started: true, ended: false, current: 750, duration: 1800,
      error: '', retrying: false, needsGesture: false, element: <audio data-testid="surface-audio" />,
      onPlay: vi.fn(), onPause: vi.fn(), onSeek: vi.fn(), onRetry: vi.fn(),
    },
    submit: { outcome: 'idle', message: null, onSubmit: vi.fn(() => Promise.resolve()), onRetry: vi.fn() },
    renderSection: (n) => <p>Paper for part {n}</p>,
    onStartFresh: vi.fn(),
    onResume: vi.fn(),
    onReload: vi.fn(),
    onJump: vi.fn(),
    onToggleFlag: vi.fn(),
    onRetrySaves: vi.fn(),
    flush: vi.fn(() => Promise.resolve({ unsaved: 0 })),
    saveLocalCopy: vi.fn(() => true),
    reloadFromServer: vi.fn(() => Promise.resolve()),
    onWriteRightChange: vi.fn(),
    ...overrides,
  };
}

describe('helpers', () => {
  it('FR-009: save status from the coordinator snapshot', () => {
    const at = new Date(2026, 10, 23, 10, 42);
    const retry = vi.fn();
    expect(listeningRoomSaveStatus(new Map(), null, retry)).toEqual({ state: 'idle' });
    expect(listeningRoomSaveStatus(new Map(), at, retry)).toEqual({ state: 'saved', lastSavedAt: at });
    expect(listeningRoomSaveStatus(new Map([[3, 'pending']]), at, retry)).toEqual({ state: 'saving', lastSavedAt: at });
    expect(listeningRoomSaveStatus(new Map([[3, 'retrying'], [4, 'pending']]), at, retry)).toEqual({ state: 'retrying', lastSavedAt: at, unsaved: 2 });
    expect(listeningRoomSaveStatus(new Map([[3, 'failed']]), at, retry)).toEqual({ state: 'failed', lastSavedAt: at, unsaved: 1, onRetry: retry });
  });

  it('FR-004: audio progress in words, no countdown', () => {
    const audio = { policy: 'test' as const, playing: true, started: true, ended: false, current: 750, duration: 1800 };
    expect(listeningAudioStatus(audio)).toBe('Audio 12:30 / 30:00');
    expect(listeningAudioStatus({ ...audio, playing: false, started: false })).toBe('Audio ready');
    expect(listeningAudioStatus({ ...audio, ended: true, playing: false })).toBe('Audio has ended');
    expect(listeningAudioStatus({ ...audio, policy: 'practice' })).toBe('Practice audio playing');
  });

  it('LIS-AUDIO-BUFFERING-1: buffering status keeps timestamps and yields to ended/error/practice', () => {
    const audio = { policy: 'test' as const, playing: true, started: true, ended: false, current: 750, duration: 1800, buffering: true };
    expect(listeningAudioStatus(audio)).toBe('Audio loading (slow connection) · 12:30 / 30:00');
    expect(listeningAudioStatus({ ...audio, error: 'Unable to load audio.' })).toBe('Audio interrupted · Reload audio');
    expect(listeningAudioStatus({ ...audio, ended: true })).toBe('Audio has ended');
    expect(listeningAudioStatus({ ...audio, policy: 'practice' })).toBe('Practice audio playing');
    expect(listeningAudioStatus({ ...audio, policy: 'practice', playing: false })).toBe('Practice audio ready');
  });
});

describe('ListeningTestRoom', () => {
  it('FR-003/FR-004: title, "Part i of n", audio words, no email and no timer', () => {
    render(<ListeningTestRoom {...props()} />);
    expect(screen.getAllByText('Listening · Cambridge 18 Test 1').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Part 2 of 4 · Audio 12:30 \/ 30:00/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/@/)).toBeNull();
    expect(screen.queryByRole('timer')).toBeNull();
    expect(screen.getByText('Paper for part 2')).toBeTruthy();
    expect(screen.getByTestId('surface-audio')).toBeTruthy();
  });

  it('FR-011: a full test says in the leave box that the recording keeps playing while away (CR #2557 F3)', async () => {
    render(<ListeningTestRoom {...props()} />);
    expect(screen.queryByText(/keeps playing on our side/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Leave test/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/keeps playing on our side while you are away/)).toBeTruthy();
    cleanup();
    render(<ListeningTestRoom {...props({ isFullTest: false })} />);
    fireEvent.click(screen.getByRole('button', { name: /Leave test/ }));
    const practiceDialog = await screen.findByRole('alertdialog');
    expect(within(practiceDialog).queryByText(/keeps playing on our side/)).toBeNull();
  });

  it('FR-010: signed out on submit, "Try again" stays on screen (CR #2557 F1)', () => {
    const onRetry = vi.fn();
    render(<ListeningTestRoom {...props({ submit: { outcome: 'unconfirmed_manual', message: null, onSubmit: vi.fn(() => Promise.resolve()), onRetry } })} />);
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('FR-005: "Start a new attempt" asks in the page, never window.confirm', () => {
    const confirm = vi.spyOn(window, 'confirm');
    const onStartFresh = vi.fn();
    render(<ListeningTestRoom {...props({ phase: 'prestart', resumeAvailable: true, savedAnswerCount: 7, onStartFresh })} />);
    expect(screen.getByText(/unfinished attempt with 7 saved answers/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start a new attempt' }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Start a new attempt?')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep current attempt' }));
    expect(onStartFresh).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Start a new attempt' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Start new attempt' }));
    expect(onStartFresh).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('FR-005: no attempt yet starts straight away', () => {
    const onStartFresh = vi.fn();
    render(<ListeningTestRoom {...props({ phase: 'prestart', onStartFresh })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
    expect(onStartFresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText('The recording plays once. You cannot rewind or restart it.')).toBeTruthy();
  });

  it('FR-010: unsaved answers block submit, with Retry', () => {
    const onRetrySaves = vi.fn();
    render(<ListeningTestRoom {...props({ saveStates: new Map([[3, 'failed']]), submitBlocked: 'Some answers have not been saved.', onRetrySaves })} />);
    const alert = screen.getByText('Some answers have not been saved.').closest('[role="alert"]') as HTMLElement;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(onRetrySaves).toHaveBeenCalled();
  });

  it('FR-010: an abandoned attempt shows the message with Back and no submit', () => {
    const abandonedMsg = 'Lượt làm này đã bị huỷ nên không nộp được. Hãy mở lại bài để làm lượt mới.';
    render(<ListeningTestRoom {...props({ submit: { outcome: 'abandoned', message: abandonedMsg, onSubmit: vi.fn(), onRetry: vi.fn() } })} />);
    const alert = screen.getByText(abandonedMsg).closest('[role="alert"]') as HTMLElement;
    expect(within(alert).getByRole('link', { name: 'Back' }).getAttribute('href')).toBe('/listening');
    expect(screen.queryByRole('button', { name: 'Submit answers' })).toBeNull();
  });

  it('FR-010 (D-158): renders fixed Vietnamese 403/404 message on unconfirmed_manual while keeping Retry functional', () => {
    const onRetry = vi.fn();
    const msg403 = 'Bạn không còn quyền nộp bài này, ví dụ lớp đã lưu trữ (mã 403). Hãy hỏi giáo viên.';
    render(<ListeningTestRoom {...props({ submit: { outcome: 'unconfirmed_manual', message: msg403, onSubmit: vi.fn(), onRetry } })} />);
    const status = document.querySelector('[data-outcome]') as HTMLElement;
    expect(within(status).getByText(msg403)).toBeTruthy();
    fireEvent.click(within(status).getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    cleanup();
    const onRetry404 = vi.fn();
    const msg404 = 'Không tìm thấy lượt làm này trên máy chủ (mã 404). Hãy mở lại bài từ danh sách.';
    render(<ListeningTestRoom {...props({ submit: { outcome: 'unconfirmed_manual', message: msg404, onSubmit: vi.fn(), onRetry: onRetry404 } })} />);
    const status404 = document.querySelector('[data-outcome]') as HTMLElement;
    expect(within(status404).getByText(msg404)).toBeTruthy();
    fireEvent.click(within(status404).getByRole('button', { name: 'Try again' }));
    expect(onRetry404).toHaveBeenCalledTimes(1);
  });

  it('FR-016: embedded has no submit button', () => {
    render(<ListeningTestRoom {...props({ embedded: true })} />);
    expect(screen.queryByRole('button', { name: 'Submit answers' })).toBeNull();
    expect(screen.getByText('Paper for part 2')).toBeTruthy();
  });

  it('FR-016: embedded in a mock test, a learner can open every Part and flag a question', () => {
    const onJump = vi.fn();
    const onToggleFlag = vi.fn();
    render(<ListeningTestRoom {...props({ embedded: true, onJump, onToggleFlag })} />);
    fireEvent.click(screen.getByRole('button', { name: /^Part 3/ }));
    expect(onJump).toHaveBeenCalledWith(5);
    fireEvent.click(screen.getByRole('button', { name: /^Part 4/ }));
    expect(onJump).toHaveBeenLastCalledWith(6);
    fireEvent.click(screen.getByRole('button', { name: 'Flag for review' }));
    expect(onToggleFlag).toHaveBeenCalledWith(3);
  });

  it('a room that is not embedded keeps one question strip, the one of the frame', () => {
    const { container } = render(<ListeningTestRoom {...props()} />);
    expect(container.querySelector('[data-embedded-navigator]')).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Part 3/ })).toHaveLength(1);
  });

  it('FR-017: admin preview is labelled and cannot submit', () => {
    render(<ListeningTestRoom {...props({ adminPreview: true, attemptId: null })} />);
    expect(screen.getAllByText(/Admin preview/).length).toBeGreaterThan(0);
    expect(screen.getByText('Preview only. Answers stay in this tab and no test attempt or result is saved.')).toBeTruthy();
  });

  it('FR-006: practice audio shows its own words', () => {
    render(<ListeningTestRoom {...props({ practice: true, isFullTest: false, audio: { ...props().audio, policy: 'practice', playing: false } })} />);
    expect(screen.getAllByText(/Practice audio ready/).length).toBeGreaterThan(0);
  });

  it('practice audio: speed and A–B buttons work and are in English; a test recording has none', () => {
    const audio = { ...props().audio, policy: 'practice' as const, speed: 1, loop: {}, onSpeed: vi.fn(), onSetA: vi.fn(), onSetB: vi.fn(), onClearLoop: vi.fn() };
    const { rerender } = render(<ListeningTestRoom {...props({ practice: true, isFullTest: false, audio })} />);
    fireEvent.click(screen.getByRole('button', { name: /^Speed 1×\. Press to change to 1[.,]25/ }));
    expect(audio.onSpeed).toHaveBeenCalledWith(1.25);
    fireEvent.click(screen.getByRole('button', { name: 'Loop: press to set A' }));
    expect(audio.onSetA).toHaveBeenCalledTimes(1);
    rerender(<ListeningTestRoom {...props({ practice: true, isFullTest: false, audio: { ...audio, loop: { a: 10 } } })} />);
    fireEvent.click(screen.getByRole('button', { name: /Press to set B/ }));
    expect(audio.onSetB).toHaveBeenCalledTimes(1);
    rerender(<ListeningTestRoom {...props({ practice: true, isFullTest: false, audio: { ...audio, loop: { a: 10, b: 20 } } })} />);
    fireEvent.click(screen.getByRole('button', { name: /Press to clear/ }));
    expect(audio.onClearLoop).toHaveBeenCalledTimes(1);
    rerender(<ListeningTestRoom {...props()} />);
    expect(screen.queryByRole('button', { name: /Speed|Loop|set B|5 seconds/ })).toBeNull();
  });

  describe('a low window (LISTENING-ROOM: the player never scrolls away)', () => {
    const resize = (width: number, height: number) => act(() => {
      Object.assign(window, { innerWidth: width, innerHeight: height });
      window.dispatchEvent(new Event('resize'));
    });
    afterEach(() => resize(1024, 768));

    it.each([
      [1280, 720, 'phone'], [768, 480, 'phone'], [844, 390, 'compact'], [390, 844, 'phone'], [390, 739, 'compact'], [360, 640, 'compact'],
    ])('practice at %i×%i uses the %s player; a test always the compact one', (width, height, layout) => {
      expect(listeningPlayerLayout(true, width, height)).toBe(layout);
      expect(listeningPlayerLayout(false, width, height)).toBe('compact');
    });

    it('the compact practice player gets skip buttons, held inside the recording; a test never does', () => {
      const audio = { ...props().audio, policy: 'practice' as const, current: 3, duration: 100, onSeek: vi.fn() };
      const { rerender } = render(<ListeningTestRoom {...props({ practice: true, isFullTest: false, audio, onTextSize: vi.fn() })} />);
      resize(360, 640);
      fireEvent.click(screen.getByRole('button', { name: 'Back 5 seconds' }));
      fireEvent.click(screen.getByRole('button', { name: 'Forward 5 seconds' }));
      expect(audio.onSeek.mock.calls).toEqual([[0], [8]]);
      // There the text size moves to the top of the paper; it is still there once.
      expect(screen.getAllByRole('combobox', { name: 'Text size' })).toHaveLength(1);
      rerender(<ListeningTestRoom {...props({ onTextSize: vi.fn() })} />);
      expect(screen.queryByRole('button', { name: /5 seconds/ })).toBeNull();
    });

    it('the same <audio> element stays through a Part change, a turn of the phone, warnings and an audio error', () => {
      const element = <audio data-testid="recording" />;
      const audio = { ...props().audio, element };
      const { rerender } = render(<ListeningTestRoom {...props({ audio })} />);
      const recording = screen.getByTestId('recording');
      const same = () => { expect(screen.getAllByTestId('recording')).toEqual([recording]); expect(recording.isConnected).toBe(true); };
      rerender(<ListeningTestRoom {...props({ audio, activeSection: 3 })} />); same();
      resize(844, 390); same();
      resize(390, 844); same();
      rerender(<ListeningTestRoom {...props({ audio, activeSection: 3, submitBlocked: 'Not saved yet.', nothingSavedAlarm: { visible: true, onResendAll: vi.fn() }, lease: { lost: true, taking: false, divergences: [{ q: 1, stored: 'a', pending: 'b' }], onTakeOver: vi.fn(), onResolve: vi.fn() } })} />); same();
      rerender(<ListeningTestRoom {...props({ audio: { ...audio, error: 'Unable to load audio.' } })} />); same();
      rerender(<ListeningTestRoom {...props({ audio, submit: { ...props().submit, outcome: 'submitting' } })} />); same();
    });

    it('the three warnings about unsaved or refused work stand outside the scrolling paper', () => {
      render(<ListeningTestRoom {...props({ submitBlocked: 'Questions 1 are not saved.', nothingSavedAlarm: { visible: true, onResendAll: vi.fn() }, lease: { lost: true, taking: false, divergences: [], onTakeOver: vi.fn(), onResolve: vi.fn() } })} />);
      const paper = document.getElementById('listening-paper') as HTMLElement;
      const scroller = paper.closest('[tabindex="0"]') as HTMLElement;
      expect(scroller).not.toBeNull();
      for (const text of [/MÁY CHỦ CHƯA NHẬN ĐƯỢC CÂU TRẢ LỜI NÀO/, /Questions 1 are not saved\./, /open for editing in another tab/]) {
        expect(scroller.contains(screen.getByText(text))).toBe(false);
      }
      expect(scroller.contains(screen.getByRole('slider', { name: 'Volume' }))).toBe(false);
    });
  });

  describe('the recording fails (item 897)', () => {
    const failed = 'Audio stopped.';

    it('keeps the player in its place, out of reach, and hands the keyboard to "Reload audio"', async () => {
      const audio = { ...props().audio, policy: 'practice' as const, playing: false, started: true };
      const onPlay = vi.fn();
      const { container, rerender } = render(<ListeningTestRoom {...props({ practice: true, audio: { ...audio, onPlay } })} />);
      const play = container.querySelector<HTMLElement>('section[aria-label="Audio controls"] button')!;
      await waitFor(() => expect(play.matches(':disabled')).toBe(false));
      play.focus();
      expect(document.activeElement).toBe(play);
      rerender(<ListeningTestRoom {...props({ practice: true, audio: { ...audio, onPlay, error: failed } })} />);
      expect(play.isConnected).toBe(true);
      expect(play.closest('[inert]')).toBeTruthy();
      expect(screen.getByRole('alert').textContent).toContain(failed);
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reload audio' }));
      fireEvent.keyDown(document.body, { key: ' ', code: 'Space' });
      expect(onPlay).not.toHaveBeenCalled();
    });

    it('leaves a learner who is typing where they are', async () => {
      const { rerender } = render(<ListeningTestRoom {...props({ renderSection: () => <input aria-label="Answer 1" /> })} />);
      await waitFor(() => expect(screen.getByLabelText('Answer 1').matches(':disabled')).toBe(false));
      screen.getByLabelText('Answer 1').focus();
      rerender(<ListeningTestRoom {...props({ renderSection: () => <input aria-label="Answer 1" />, audio: { ...props().audio, error: failed } })} />);
      expect(document.activeElement).toBe(screen.getByLabelText('Answer 1'));
    });

    it('practice on a phone: the skip buttons and the text size stay, the skip buttons locked', () => {
      Object.assign(window, { innerWidth: 390, innerHeight: 664 });
      const audio = { ...props().audio, policy: 'practice' as const };
      const over = { practice: true, onTextSize: vi.fn() };
      const { rerender } = render(<ListeningTestRoom {...props({ ...over, audio })} />);
      const size = screen.getByRole('combobox', { name: 'Text size' });
      rerender(<ListeningTestRoom {...props({ ...over, audio: { ...audio, error: failed } })} />);
      expect(screen.getByRole('combobox', { name: 'Text size' })).toBe(size);
      expect(size.closest('#listening-paper, [data-exam-room-listening]')).toBeTruthy();
      const skips = screen.getAllByRole('button', { name: /5 seconds/ }) as HTMLButtonElement[];
      expect(skips.map((button) => button.disabled)).toEqual([true, true]);
      Object.assign(window, { innerWidth: 1024, innerHeight: 768 });
    });

    it.each([
      ['load', true, true, false, 'Audio stopped.'],
      ['load', true, false, false, 'Audio could not start.'],
      ['play', true, true, true, 'Audio could not start. The test timer continues.'],
      ['load', true, true, true, 'Audio stopped. The test timer continues.'],
      ['reload', true, true, true, 'Audio could not reload. The test timer continues.'],
      ['load', false, true, true, 'Audio stopped. It will reload when you are back online.'],
      ['play', false, false, false, 'Audio could not start. It will reload when you are back online.'],
    ] as const)('%s, online %s, started %s, mock %s: %s', (kind, online, started, timedByMock, text) => {
      expect(roomAudioError(kind, { online, started, timedByMock })).toBe(text);
    });
  });

  it('shows the load error with Retry', () => {
    const onReload = vi.fn();
    render(<ListeningTestRoom {...props({ phase: 'error', error: 'Không tải được bài Listening.', onReload })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('LIS-AUDIO-BUFFERING-1: renders sr-only polite live region without aria-live on subtitle and keeps playerState out of loading', () => {
    const { container, rerender } = render(<ListeningTestRoom {...props({ audio: { ...props().audio, buffering: false } })} />);
    const live = container.querySelector('.listening-next-player .sr-only[aria-live="polite"]') as HTMLElement;
    expect(live).not.toBeNull();
    expect(live.textContent).toBe('');

    rerender(<ListeningTestRoom {...props({ audio: { ...props().audio, buffering: true, playing: true } })} />);
    expect(live.textContent).toBe('Audio loading, slow connection');
    const subtitle = screen.getAllByText(/Part 2 of 4 · Audio loading \(slow connection\) · 12:30 \/ 30:00/)[0];
    expect(subtitle.closest('[aria-live]')).toBeNull();
    // playerState stays in playing rather than switching ExamRoomAudioPlayer into loading skeleton.
    expect(container.querySelector('[data-audio-state]')?.getAttribute('data-audio-state')).not.toBe('loading');

    rerender(<ListeningTestRoom {...props({ audio: { ...props().audio, buffering: true, error: 'Unable to load audio.' } })} />);
    expect(live.textContent).toBe('');
    expect(screen.getAllByText(/Part 2 of 4 · Audio interrupted · Reload audio/).length).toBeGreaterThan(0);

    rerender(<ListeningTestRoom {...props({ audio: { ...props().audio, buffering: true, ended: true } })} />);
    expect(live.textContent).toBe('');
  });
});

describe('screens before the room (EXAM-ROOM-STATE-CONTRAST-1)', () => {
  it('loading is the shared page state, announced as busy', () => {
    render(<ListeningTestRoom {...props({ phase: 'loading' })} />);
    const state = screen.getByRole('status');
    expect(state.getAttribute('aria-busy')).toBe('true');
    expect(within(state).getByText('Đang tải bài Listening…')).toBeTruthy();
  });

  it('a failed load is the shared page state: the message as a heading, "Thử lại" reloads, the list is one link away', () => {
    const onReload = vi.fn();
    render(<ListeningTestRoom {...props({ phase: 'error', error: 'Không tải được bài.', onReload })} />);
    const alert = screen.getByRole('alert');
    expect(within(alert).getByRole('heading', { name: 'Không tải được bài.' })).toBeTruthy();
    expect(within(alert).getByRole('link', { name: '← Về danh sách đề' }).getAttribute('href')).toBe('/listening');
    fireEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });
});
