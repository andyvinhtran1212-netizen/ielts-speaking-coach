// EXAMLISTENT-0070 T002 (G08-T14): the Listening test drawn in the exam room.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  ListeningTestRoom, listeningAudioStatus, listeningRoomSaveStatus, type ListeningTestRoomProps,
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
    const status = screen.getByText(msg403).closest('[role="status"]') as HTMLElement;
    fireEvent.click(within(status).getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    cleanup();
    const onRetry404 = vi.fn();
    const msg404 = 'Không tìm thấy lượt làm này trên máy chủ (mã 404). Hãy mở lại bài từ danh sách.';
    render(<ListeningTestRoom {...props({ submit: { outcome: 'unconfirmed_manual', message: msg404, onSubmit: vi.fn(), onRetry: onRetry404 } })} />);
    const status404 = screen.getByText(msg404).closest('[role="status"]') as HTMLElement;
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
    fireEvent.click(screen.getByRole('button', { name: /1[.,]25/ }));
    expect(audio.onSpeed).toHaveBeenCalledWith(1.25);
    fireEvent.click(screen.getByRole('button', { name: 'Set A' }));
    expect(audio.onSetA).toHaveBeenCalledTimes(1);
    rerender(<ListeningTestRoom {...props({ practice: true, isFullTest: false, audio: { ...audio, loop: { a: 10 } } })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Set B' }));
    expect(audio.onSetB).toHaveBeenCalledTimes(1);
    rerender(<ListeningTestRoom {...props({ practice: true, isFullTest: false, audio: { ...audio, loop: { a: 10, b: 20 } } })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear loop' }));
    expect(audio.onClearLoop).toHaveBeenCalledTimes(1);
    rerender(<ListeningTestRoom {...props()} />);
    expect(screen.queryByRole('button', { name: /1[.,]25|Set A|Set B/ })).toBeNull();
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
