// Item 1028 PR 2 (D-1330): Submit pressed while the last answer is being saved.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExamRoomShell } from '@/components/exam-room/exam-room-shell';
import type { ExamRoomShellProps } from '@/components/exam-room/types';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const SAVED: ExamRoomShellProps['saveStatus'] = { state: 'saved', lastSavedAt: new Date(2026, 10, 23, 10, 42) };
const SAVING: ExamRoomShellProps['saveStatus'] = { state: 'saving' };

function room() {
  const onSubmit = vi.fn(() => Promise.resolve());
  const track = vi.fn();
  const props = (over: Partial<ExamRoomShellProps>): ExamRoomShellProps => ({
    mode: 'test',
    surface: 'reading',
    attemptKey: 'att-1',
    title: 'Made-up test',
    timer: { kind: 'countdown', remainingSeconds: 1200, onExpire: vi.fn() },
    saveStatus: SAVING,
    sections: [{ id: 'p1', kind: 'passage', index: 1, firstQ: 1, lastQ: 2 }],
    questions: [1, 2].map((q) => ({ q, sectionId: 'p1', answered: true, flagged: false })),
    currentQ: 1,
    onJump: vi.fn(),
    layout: { kind: 'single', body: <input aria-label="Answer 1" /> },
    submit: { label: 'Submit test', onSubmit },
    exit: { href: '/tests', flush: vi.fn(() => Promise.resolve({ unsaved: 0 })), losesWork: () => false },
    ownerKey: 'user-1',
    track,
    viewportWidth: 1280,
    ...over,
  });
  const view = render(<ExamRoomShell {...props({})} />);
  return { onSubmit, track, show: (over: Partial<ExamRoomShellProps>) => view.rerender(<ExamRoomShell {...props(over)} />) };
}
const submit = () => screen.getByRole('button', { name: 'Submit test' }) as HTMLButtonElement;
const box = () => screen.queryByRole('dialog') ?? screen.queryByRole('alertdialog');

describe('Submit pressed while the last answer is being saved', () => {
  it('opens the confirm box once the save is done, and sends nothing by itself', () => {
    const { onSubmit, track, show } = room();
    expect(submit().disabled).toBe(false);
    expect(submit().getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(submit());
    expect(box()).toBeNull();
    expect(screen.getByText('Saving your answers…')).toBeTruthy();
    show({ saveStatus: SAVED });
    expect(box()).toBeTruthy();
    expect(track.mock.calls.filter(([name]) => name === 'exam_room_submit_dialog_opened')).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(20_000); });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('opens nothing when Submit was not pressed', () => {
    const { show } = room();
    show({ saveStatus: SAVED });
    expect(box()).toBeNull();
    expect(submit().getAttribute('aria-disabled')).toBeNull();
  });

  it.each<[string, () => void]>([
    ['a key', () => fireEvent.keyDown(screen.getByLabelText('Answer 1'), { key: 'a' })],
    ['a press elsewhere', () => fireEvent.pointerDown(screen.getByLabelText('Answer 1'))],
    ['focus elsewhere', () => fireEvent.focusIn(screen.getByLabelText('Answer 1'))],
    ['five seconds', () => act(() => { vi.advanceTimersByTime(5000); })],
    ['a hidden tab', () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      fireEvent(document, new Event('visibilitychange'));
    }],
  ])('forgets the press after %s', (_what, happens) => {
    const { show } = room();
    fireEvent.click(submit());
    happens();
    show({ saveStatus: SAVED });
    expect(box()).toBeNull();
    // The button works as usual again.
    fireEvent.click(submit());
    expect(box()).toBeTruthy();
  });

  it.each<[string, Partial<ExamRoomShellProps>]>([
    ['another question', { currentQ: 2 }],
    ['another attempt', { attemptKey: 'att-2' }],
    ['a failed save', { saveStatus: { state: 'failed', unsaved: 1, onRetry: vi.fn() } }],
    ['a save that is being sent again', { saveStatus: { state: 'retrying', unsaved: 1 } }],
  ])('forgets the press after %s', (_what, over) => {
    const { show } = room();
    fireEvent.click(submit());
    show(over);
    show({ ...over, saveStatus: SAVED });
    expect(box()).toBeNull();
  });

  it.each<[string, Partial<ExamRoomShellProps>]>([
    ['the time is up', { timer: { kind: 'countdown', remainingSeconds: 0, onExpire: vi.fn() } }],
    ['the session is over', { session: 'expired' }],
    ['the room has its own reason', { submit: { label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()), disabledReason: 'Play the audio first' } }],
  ])('keeps the submit box closed when the save is done but %s', (_what, over) => {
    const { show, track } = room();
    fireEvent.click(submit());
    show({ ...over, saveStatus: SAVED });
    show({ saveStatus: SAVED });
    expect(track.mock.calls.filter(([name]) => name === 'exam_room_submit_dialog_opened')).toHaveLength(0);
  });

  it('keeps the box closed when the connection drops before the save is done', () => {
    const { show, track } = room();
    fireEvent.click(submit());
    act(() => { window.dispatchEvent(new Event('offline')); });
    show({ saveStatus: SAVED });
    expect(track.mock.calls.filter(([name]) => name === 'exam_room_submit_dialog_opened')).toHaveLength(0);
  });

  it('a second press waits again instead of opening early', () => {
    const { show } = room();
    fireEvent.click(submit());
    fireEvent.pointerDown(submit());
    fireEvent.click(submit());
    expect(box()).toBeNull();
    show({ saveStatus: SAVED });
    expect(box()).toBeTruthy();
  });

  it('a failed save still locks the button for real', () => {
    const { show } = room();
    show({ saveStatus: { state: 'failed', unsaved: 1, onRetry: vi.fn() } });
    expect(submit().disabled).toBe(true);
  });
});
