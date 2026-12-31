// EXAMROOM-0066 T002 (G08-T03): ExamRoomShell and its parts on G03 components.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExamRoomShell, formatClock, unsavedCount } from '@/components/exam-room/exam-room-shell';
import { loginHref } from '@/components/exam-room/session-expired-dialog';
import type { ExamRoomQuestion, ExamRoomSection, ExamRoomShellProps } from '@/components/exam-room/types';
import { fakeBrowser } from '../fixtures/exam-room-fakes.mjs';
import { localCopyKey, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import { splitStorageKey, writeSplitRatio } from '@/lib/exam-room/split-ratio.mjs';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => { try { window.localStorage.clear(); } catch { /* ignore */ } });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const VIETNAMESE = /[À-ÿĂăĐđĨĩŨũƠơƯưẠ-ỹ]/;

const SECTIONS: ExamRoomSection[] = [
  { id: 'p1', kind: 'passage', index: 1, firstQ: 1, lastQ: 3 },
  { id: 'p2', kind: 'passage', index: 2, firstQ: 4, lastQ: 6 },
];
function qs(overrides: Partial<Record<number, Partial<ExamRoomQuestion>>> = {}): ExamRoomQuestion[] {
  return [1, 2, 3, 4, 5, 6].map((q) => ({ q, sectionId: q <= 3 ? 'p1' : 'p2', answered: q <= 2, flagged: false, ...overrides[q] }));
}

function base(overrides: Partial<ExamRoomShellProps> = {}): ExamRoomShellProps {
  return {
    mode: 'test',
    surface: 'reading',
    attemptKey: 'att-1',
    title: 'Reading · Academic Test 1',
    subtitle: 'Passage 1 of 3',
    timer: { kind: 'countdown', remainingSeconds: 1200, onExpire: vi.fn() },
    saveStatus: { state: 'saved', lastSavedAt: new Date(2026, 10, 23, 10, 42) },
    sections: SECTIONS,
    questions: qs(),
    currentQ: 2,
    onJump: vi.fn(),
    layout: { kind: 'split', left: <p>Passage text</p>, right: <input aria-label="Answer 1" />, leftLabel: 'Passage', rightLabel: 'Questions' },
    submit: { label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()) },
    exit: { href: '/tests', flush: vi.fn(() => Promise.resolve({ unsaved: 0 })), losesWork: () => false },
    ownerKey: 'user-1',
    track: vi.fn(),
    viewportWidth: 1280,
    ...overrides,
  };
}

/** The box on screen; the live region says the same sentence. */
const panel = () => within(document.querySelector('[data-outcome]') as HTMLElement);

function stubAssign() {
  const assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, assign });
  return assign;
}

describe('EXAM-ROOM-SPLIT-SCROLL-1: one screen, each column scrolls on its own', () => {
  const held = (over: Partial<ExamRoomShellProps> = {}) => {
    const { container, unmount } = render(<ExamRoomShell {...base(over)} />);
    const fit = container.querySelector('[data-exam-room]')!.hasAttribute('data-fit');
    unmount();
    return fit;
  };

  it('holds the page while the two columns are the whole room, also embedded and on a phone', () => {
    expect(held()).toBe(true);
    expect(held({ viewportWidth: 390 })).toBe(true);
    expect(held({ embedded: true })).toBe(true);
  });

  it('lets the page scroll when a result or a time-up choice sits above the columns', () => {
    const submit = { label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()) };
    for (const outcome of ['submitting', 'unconfirmed', 'confirmed'] as const) expect(held({ submit: { ...submit, outcome } })).toBe(false);
    const over = { kind: 'countdown' as const, remainingSeconds: 0, onExpire: vi.fn() };
    expect(held({ timer: over })).toBe(false);
    expect(held({ timer: over, timeUpChoice: { onSend: vi.fn(() => Promise.resolve()), onDiscard: vi.fn(() => Promise.resolve()) } })).toBe(false);
  });

  it('leaves rooms with one column and rooms inside another page as they were', () => {
    expect(held({ layout: { kind: 'single', body: <p>Quiz</p> } })).toBe(false);
    expect(held({ bare: true })).toBe(false);
  });

  it('one column with `fill` is held too, until a result sits above it', () => {
    const layout = { kind: 'single' as const, body: <p>Embedded paper</p>, fill: true };
    expect(held({ layout })).toBe(true);
    expect(held({ layout, submit: { label: 'Submit section', onSubmit: vi.fn(() => Promise.resolve()), outcome: 'submitting' } })).toBe(false);
  });

  it.each([1280, 390])('both columns take focus, and a new passage starts at its top (%ipx)', (viewportWidth) => {
    const layout = (leftKey: string) => ({ kind: 'split' as const, left: <p>Passage text</p>, right: <p>Questions here</p>, leftLabel: 'Passage', rightLabel: 'Questions', leftKey });
    const view = render(<ExamRoomShell {...base({ viewportWidth, layout: layout('one') })} />);
    const pane = (text: string) => screen.getByText(text).closest('section')!;
    expect([pane('Passage text').tabIndex, pane('Questions here').tabIndex]).toEqual([0, 0]);
    pane('Passage text').scrollTop = 300;
    pane('Questions here').scrollTop = 200;
    view.rerender(<ExamRoomShell {...base({ viewportWidth, currentQ: 3, layout: layout('one') })} />);
    expect(pane('Passage text').scrollTop).toBe(300);
    view.rerender(<ExamRoomShell {...base({ viewportWidth, layout: layout('two') })} />);
    expect(pane('Passage text').scrollTop).toBe(0);
    expect(pane('Questions here').scrollTop).toBe(200);
  });
});

describe('a pinned part above the body (Listening player)', () => {
  const layout = { kind: 'single' as const, body: <input aria-label="answer" />, pinned: <button type="button">Play</button>, bodyKey: 1 };
  const room = () => document.querySelector('[data-exam-room]') as HTMLElement;

  it('stands outside the scroll area, holds the room to one screen and locks with the body', () => {
    const { rerender } = render(<ExamRoomShell {...base({ layout })} />);
    const play = screen.getByRole('button', { name: 'Play' }) as HTMLButtonElement;
    const scroller = screen.getByLabelText('answer').closest('[tabindex="0"]') as HTMLElement;
    expect(scroller.contains(play)).toBe(false);
    expect(room().hasAttribute('data-fit')).toBe(true);
    expect(play.matches(':disabled')).toBe(false);
    // Sent: both are locked, the player is the same element, and the room still holds the screen.
    rerender(<ExamRoomShell {...base({ layout, submit: { label: 'Submit', onSubmit: vi.fn(), outcome: 'submitting' } })} />);
    expect(screen.getByRole('button', { name: 'Play' })).toBe(play);
    expect(play.matches(':disabled')).toBe(true);
    expect(screen.getByLabelText('answer').matches(':disabled')).toBe(true);
    expect(room().hasAttribute('data-fit')).toBe(true);
  });

  it('another text in the body starts at its top', () => {
    const { rerender } = render(<ExamRoomShell {...base({ layout })} />);
    const scroller = screen.getByLabelText('answer').closest('[tabindex="0"]') as HTMLElement;
    scroller.scrollTop = 400;
    rerender(<ExamRoomShell {...base({ layout, currentQ: 2 })} />);
    expect(scroller.scrollTop).toBe(400);
    rerender(<ExamRoomShell {...base({ layout: { ...layout, bodyKey: 2 } })} />);
    expect(scroller.scrollTop).toBe(0);
  });

  it('embedded: the tools of the page stand at the start of the question strip', () => {
    const { container } = render(<ExamRoomShell {...base({ layout, embedded: true, embeddedNavigator: true, toolbar: <button type="button">Options</button> })} />);
    const strip = container.querySelector('[data-embedded-navigator]') as HTMLElement;
    expect(within(strip).getAllByRole('button')[0].textContent).toBe('Options');
    expect(room().contains(strip)).toBe(true);
  });
});

describe('helpers', () => {
  it('formats the clock and never shows a negative time', () => {
    expect(formatClock(1200)).toBe('20:00');
    expect(formatClock(65)).toBe('01:05');
    expect(formatClock(3725)).toBe('1:02:05');
    expect(formatClock(-3)).toBe('00:00');
  });
  it('counts unsaved answers from the status and the cells', () => {
    expect(unsavedCount({ state: 'saved', lastSavedAt: new Date() }, qs())).toBe(0);
    expect(unsavedCount({ state: 'retrying', unsaved: 2 }, qs())).toBe(2);
    expect(unsavedCount({ state: 'saving' }, qs({ 3: { saveState: 'pending' }, 4: { saveState: 'failed' } }))).toBe(2);
  });
  it('sends the learner to /login with the room URL', () => {
    expect(loginHref('/reading/test?attempt=1&x=2')).toBe('/login?next=%2Freading%2Ftest%3Fattempt%3D1%26x%3D2');
  });
});

describe('top bar (FR-002, FR-013, FR-018)', () => {
  it('test mode is English only, with the timer and save status', () => {
    const { container } = render(<ExamRoomShell {...base()} />);
    expect((screen.getByRole('timer', { name: 'Time remaining' }))?.textContent).toContain('20:00');
    expect(screen.getAllByText('Saved at 10:42').length).toBeGreaterThan(0);
    expect((container.querySelector('[data-exam-room]')).getAttribute('lang')).toBe('en');
    expect(container.textContent).not.toMatch(VIETNAMESE);
  });

  it('practice mode is Vietnamese', () => {
    render(<ExamRoomShell {...base({ mode: 'practice', submit: { label: 'Nộp bài', onSubmit: vi.fn(() => Promise.resolve()) } })} />);
    expect(screen.getByRole('timer', { name: 'Còn lại' })).toBeTruthy();
    expect(screen.getAllByText('Đã lưu lúc 10:42').length).toBeGreaterThan(0);
  });

  it('shows "Under 5 minutes" in words and announces it once', () => {
    const { rerender } = render(<ExamRoomShell {...base({ timer: { kind: 'countdown', remainingSeconds: 301, onExpire: vi.fn() } })} />);
    expect(screen.queryByText('Under 5 minutes')).toBeNull();
    rerender(<ExamRoomShell {...base({ timer: { kind: 'countdown', remainingSeconds: 300, onExpire: vi.fn() } })} />);
    const live = document.querySelector('[aria-live="assertive"]');
    expect((live)?.textContent).toContain('Under 5 minutes');
    rerender(<ExamRoomShell {...base({ timer: { kind: 'countdown', remainingSeconds: 299, onExpire: vi.fn() } })} />);
    expect(screen.getAllByText('Under 5 minutes')).toHaveLength(2);
  });

  describe('time up and submitting are said by the live region', () => {
    const timer = (remainingSeconds: number) => ({ kind: 'countdown' as const, remainingSeconds, onExpire: vi.fn() });
    const submit = (outcome: 'idle' | 'submitting' | 'confirmed' | 'unconfirmed_manual') => ({ label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()), outcome });

    it('one sentence each, written once, into a region that was already there', async () => {
      const { rerender } = render(<ExamRoomShell {...base({ timer: timer(301) })} />);
      const live = document.querySelector('span[aria-live="assertive"]') as HTMLElement;
      expect(live.textContent).toBe('');
      const said: string[] = [];
      const watch = new MutationObserver(() => said.push(live.textContent ?? ''));
      watch.observe(live, { childList: true, characterData: true, subtree: true });
      const show = async (over: Partial<ExamRoomShellProps>) => { rerender(<ExamRoomShell {...base({ ...over })} />); await act(async () => {}); };
      await show({ timer: timer(300) });
      await show({ timer: timer(0) });
      await show({ timer: timer(-1) });
      await show({ timer: timer(-1), submit: submit('submitting') });
      await show({ timer: timer(-2), submit: submit('submitting') });
      await show({ timer: timer(-2), submit: submit('confirmed') });
      expect(said).toEqual(['Under 5 minutes', 'Time is up', 'Submitting your answers…', 'Your answers have been saved and submitted.']);
      expect(document.querySelector('span[aria-live="assertive"]')).toBe(live);
      watch.disconnect();
      // The box on screen says the same words, so it must not be a live region too.
      expect((document.querySelector('[data-outcome]') as HTMLElement).closest('[role="status"], [aria-live]')).toBeNull();
    });

    it('embedded, the room stays silent: the mock room around it owns the clock and says it', () => {
      render(<ExamRoomShell {...base({ embedded: true, timer: timer(0) })} />);
      expect(document.querySelector('span[aria-live]')).toBeNull();
      cleanup();
      render(<ExamRoomShell {...base({ surface: 'mock', timer: timer(0), layout: { kind: 'single', body: <iframe title="paper" /> } })} />);
      expect(document.querySelector('span[aria-live="assertive"]')?.textContent).toBe('Time is up');
    });
  });

  it('the choice at time up is said once, and the focus stays on "Send for marking"', () => {
    const choice = { onSend: vi.fn(() => Promise.resolve()), onDiscard: vi.fn(() => Promise.resolve()), costNote: 'Uses 1 credit.' };
    render(<ExamRoomShell {...base({ timer: { kind: 'countdown', remainingSeconds: 0, onExpire: vi.fn() }, timeUpChoice: choice })} />);
    expect(document.querySelector('span[aria-live="assertive"]')?.textContent).toBe('Time is up. Uses 1 credit.');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Send for marking' }));
  });

  it('waits for the submit dialog to close: nothing behind it is read', async () => {
    let done = () => {};
    const onSubmit = vi.fn(() => new Promise<void>((resolve) => { done = resolve; }));
    const { rerender } = render(<ExamRoomShell {...base({ submit: { label: 'Submit test', onSubmit } })} />);
    const live = document.querySelector('span[aria-live="assertive"]') as HTMLElement;
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    const buttons = within(await screen.findByRole('alertdialog')).getAllByRole('button');
    fireEvent.click(buttons.find((button) => /submit/i.test(button.textContent ?? ''))!);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    rerender(<ExamRoomShell {...base({ submit: { label: 'Submit test', onSubmit, outcome: 'confirmed' } })} />);
    expect(live.textContent).toBe('');
    await act(async () => { done(); });
    expect(live.textContent).toBe('Your answers have been saved and submitted.');
  });

  it('calls onExpire once at zero and locks the inputs', () => {
    const onExpire = vi.fn();
    const { rerender } = render(<ExamRoomShell {...base({ timer: { kind: 'countdown', remainingSeconds: 1, onExpire } })} />);
    expect(screen.getByLabelText('Answer 1').matches(':disabled')).toBe(false);
    rerender(<ExamRoomShell {...base({ timer: { kind: 'countdown', remainingSeconds: 0, onExpire } })} />);
    rerender(<ExamRoomShell {...base({ timer: { kind: 'countdown', remainingSeconds: -1, onExpire } })} />);
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Answer 1').matches(':disabled')).toBe(true);
    expect(screen.getAllByText('Time is up').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Submit test' })).toBeNull();
  });

  it.each([
    ['test', 'Submit test', 'Retry', [['Saving…', 'Saving your answers…'], ['Not saved. Retrying…', 'Answers not saved yet'], ['Not saved.', 'Answers not saved. Press Retry.']], 'Saved at 10:50'],
    ['practice', 'Nộp bài', 'Thử lưu lại', [['Đang lưu…', 'Đang lưu bài…'], ['Chưa lưu được, đang thử lại', 'Bài chưa lưu xong'], ['Chưa lưu được.', 'Bài chưa lưu được. Hãy bấm Thử lưu lại.']], 'Đã lưu lúc 10:50'],
  ] as const)('%s: the save line and the submit reason agree from saving to retrying, failed, Retry and saved', (mode, label, again, words, savedLine) => {
    function Room() {
      const [save, setSave] = useState<ExamRoomShellProps['saveStatus']>({ state: 'saving' });
      return (
        <>
          <button type="button" onClick={() => setSave({ state: 'retrying', unsaved: 1 })}>drop</button>
          <button type="button" onClick={() => setSave({ state: 'failed', unsaved: 1, onRetry: () => setSave({ state: 'saving' }) })}>give up</button>
          <button type="button" onClick={() => setSave({ state: 'saved', lastSavedAt: new Date(2026, 10, 23, 10, 50) })}>ack</button>
          <ExamRoomShell {...base({ mode, saveStatus: save, submit: { label, onSubmit: vi.fn(() => Promise.resolve()) } })} />
        </>
      );
    }
    render(<Room />);
    const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    const submit = () => screen.getByRole('button', { name: label }) as HTMLButtonElement;
    const shows = ([line, reason]: readonly [string, string]) => {
      expect(screen.getByText(line)).toBeTruthy();
      expect(submit().disabled || submit().getAttribute('aria-disabled') === 'true').toBe(true);
      expect(document.getElementById(submit().getAttribute('aria-describedby')!)!.textContent).toBe(reason);
    };
    shows(words[0]);
    press('drop');
    shows(words[1]);
    expect(screen.queryByRole('button', { name: again })).toBeNull();
    press('give up');
    shows(words[2]);
    press(again);
    shows(words[0]);
    press('ack');
    expect(screen.getByText(savedLine)).toBeTruthy();
    expect(submit().disabled).toBe(false);
    expect(submit().getAttribute('aria-disabled')).toBeNull();
    expect(submit().getAttribute('aria-describedby')).toBeNull();
  });

  it('a failed save without onRetry: no button on the bar, and the submit reason does not name one', () => {
    render(<ExamRoomShell {...base({ saveStatus: { state: 'failed', unsaved: 1 } })} />);
    expect(screen.getByText('Not saved.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByText('Answers not saved yet')).toBeTruthy();
    expect(screen.queryByText(/Press Retry/)).toBeNull();
  });

  it('a failed save the room is still re-sending says so on both lines, then both point to Retry once it stops', () => {
    const at = (stopped: boolean) => (
      <ExamRoomShell {...base({ saveStatus: { state: 'failed', unsaved: 1, stopped, onRetry: vi.fn() }, submit: { label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()) } })} />
    );
    const reason = () => document.getElementById(screen.getByRole('button', { name: 'Submit test' }).getAttribute('aria-describedby')!)!.textContent;
    const { rerender } = render(at(false));
    expect(screen.getByText('Not saved. Retrying…')).toBeTruthy();
    expect(reason()).toBe('Answers not saved yet');
    rerender(at(true));
    expect(screen.getByText('Not saved.')).toBeTruthy();
    expect(reason()).toBe('Answers not saved. Press Retry.');
  });

  it('save failure shows Retry', () => {
    const onRetry = vi.fn();
    render(<ExamRoomShell {...base({ saveStatus: { state: 'failed', unsaved: 1, onRetry } })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
    expect(screen.getByText('Not saved.')).toBeTruthy();
    expect(screen.queryByText(/Retrying/)).toBeNull();
    expect(screen.getByText('Answers not saved. Press Retry.')).toBeTruthy();
  });
});

describe('submit (FR-010, FR-014, FR-034)', () => {
  it('warns about blank questions, focuses the safe button and submits', async () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    const track = vi.fn();
    render(<ExamRoomShell {...base({ submit: { label: 'Submit test', onSubmit }, track })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Submit with 4 unanswered questions?')).toBeTruthy();
    expect(within(dialog).getByText(/Questions Q3, Q4, Q5 and Q6 are blank/)).toBeTruthy();
    expect(within(dialog).getByText('Warning')).toBeTruthy();
    expect(track).toHaveBeenCalledWith('exam_room_submit_dialog_opened', { surface: 'reading', unanswered: 4 });
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Return to test' })));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit test' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledWith('exam_room_submit_confirmed', { surface: 'reading' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('plain box when every question is answered', async () => {
    render(<ExamRoomShell {...base({ questions: qs({ 3: { answered: true }, 4: { answered: true }, 5: { answered: true }, 6: { answered: true } }) })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Submit test?')).toBeTruthy();
    expect(within(dialog).queryByText('Warning')).toBeNull();
  });

  it('submit.title and submit.cancelLabel replace the plain title and the stay button; the blank title stays', async () => {
    const all = qs({ 3: { answered: true }, 4: { answered: true }, 5: { answered: true }, 6: { answered: true } });
    const submit = { label: 'Finish', title: 'Finish this set?', cancelLabel: 'Keep working', onSubmit: vi.fn(() => Promise.resolve()) };
    const { unmount } = render(<ExamRoomShell {...base({ questions: all, submit })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
    let dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Finish this set?')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Keep working' })).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Return to test' })).toBeNull();
    unmount();
    render(<ExamRoomShell {...base({ submit })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
    dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Submit with 4 unanswered questions?')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Keep working' })).toBeTruthy();
  });

  it('a failed submit keeps the box open with the reason in words', async () => {
    const onSubmit = vi.fn(() => Promise.reject(new Error('net')));
    render(<ExamRoomShell {...base({ submit: { label: 'Submit test', onSubmit } })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit test' }));
    expect(await within(dialog).findByText(/We could not submit your answers/)).toBeTruthy();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  });

  it('shows the cost note only when the surface passes one', async () => {
    const { unmount } = render(<ExamRoomShell {...base({ submit: { label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()), costNote: 'This uses 1 marking credit.' } })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    expect(await screen.findByText(/This uses 1 marking credit\./)).toBeTruthy();
    unmount();
    render(<ExamRoomShell {...base()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).queryByText(/credit/)).toBeNull();
  });

  it('offline: the manual submit waits for the connection; back online after the queue drains', async () => {
    const track = vi.fn();
    const props = base({ track });
    const { rerender } = render(<ExamRoomShell {...props} />);
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(screen.getByText(/Connection lost\. Your work was saved up to 10:42/)).toBeTruthy();
    const wait = screen.getByRole('button', { name: 'Waiting for connection' });
    expect((wait) as HTMLButtonElement).toHaveProperty('disabled', true);
    // Still offline in a sense: a save is pending when the network returns.
    rerender(<ExamRoomShell {...props} saveStatus={{ state: 'retrying', unsaved: 1 }} />);
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(screen.getByText(/Connection lost/)).toBeTruthy();
    expect(track).toHaveBeenCalledWith('exam_room_offline', expect.objectContaining({ duration_s: expect.any(Number) }));
    rerender(<ExamRoomShell {...props} saveStatus={{ state: 'saved', lastSavedAt: new Date(2026, 10, 23, 10, 50) }} />);
    expect(await screen.findByText('Back online. Your work has been saved.')).toBeTruthy();
  });

  it('a save still on its way when the network returns is not called saved until it has landed', async () => {
    const props = base();
    const { rerender } = render(<ExamRoomShell {...props} saveStatus={{ state: 'saving' }} />);
    act(() => { window.dispatchEvent(new Event('offline')); });
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(screen.queryByText('Back online. Your work has been saved.')).toBeNull();
    expect(screen.getByText(/Connection lost/)).toBeTruthy();
    rerender(<ExamRoomShell {...props} saveStatus={{ state: 'failed', unsaved: 1 }} />);
    expect(screen.queryByText('Back online. Your work has been saved.')).toBeNull();
    rerender(<ExamRoomShell {...props} saveStatus={{ state: 'saved', lastSavedAt: new Date(2026, 10, 23, 10, 50) }} />);
    expect(await screen.findByText('Back online. Your work has been saved.')).toBeTruthy();
  });

  it('the bar says "Offline" next to the clock while disconnected, without a second announcement', () => {
    render(<ExamRoomShell {...base({ saveStatus: { state: 'idle' } })} />);
    const bar = screen.getByRole('timer').closest('header') as HTMLElement;
    expect(within(bar).queryByText('Offline')).toBeNull();
    act(() => { window.dispatchEvent(new Event('offline')); });
    const label = within(bar).getByText('Offline');
    expect(label.closest('[aria-live], [role="status"], [role="alert"]')).toBeNull();
    expect(label.compareDocumentPosition(screen.getByRole('timer')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(within(bar).queryByText('Offline')).toBeNull();
  });

  it('a practice room says it in Vietnamese; an embedded or bare room has no bar to say it in', () => {
    render(<ExamRoomShell {...base({ mode: 'practice' })} />);
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(screen.getByText('Mất mạng')).toBeTruthy();
    cleanup();
    for (const over of [{ embedded: true }, { bare: true }]) {
      render(<ExamRoomShell {...base(over)} />);
      act(() => { window.dispatchEvent(new Event('offline')); });
      expect(screen.getByText(/Connection lost/)).toBeTruthy();
      expect(screen.queryByText('Offline')).toBeNull();
      cleanup();
    }
  });

  it.each([['full', {}], ['bare', { bare: true }]])('the connection strip follows the work and comes right before the bottom bar (%s)', (_frame, over) => {
    const { container } = render(<ExamRoomShell {...base(over)} />);
    act(() => { window.dispatchEvent(new Event('offline')); });
    const strips = container.querySelectorAll('[data-connection-banner]');
    expect(strips).toHaveLength(1);
    expect(container.querySelector('[data-exam-room]:not([data-exam-room-bare])')?.contains(strips[0])).toBe(false);
    expect(strips[0].compareDocumentPosition(screen.getByRole('button', { name: 'Waiting for connection' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Said once: one live region holds the sentence.
    expect(screen.getAllByText(/Connection lost/)).toHaveLength(1);
  });

  it('unsaved answers lock the manual submit with a reason', () => {
    render(<ExamRoomShell {...base({ saveStatus: { state: 'retrying', unsaved: 2 } })} />);
    expect((screen.getByRole('button', { name: 'Submit test' })) as HTMLButtonElement).toHaveProperty('disabled', true);
    expect(screen.getByText('Answers not saved yet')).toBeTruthy();
  });

  it('says "saved and submitted" only when the surface reports confirmed', () => {
    const { rerender } = render(<ExamRoomShell {...base({ timer: { kind: 'countdown', remainingSeconds: 0, onExpire: vi.fn() }, submit: { label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()), outcome: 'submitting' } })} />);
    expect(panel().getByText('Submitting your answers…')).toBeTruthy();
    expect(screen.queryByText(/saved and submitted/)).toBeNull();
    const onRetry = vi.fn();
    rerender(<ExamRoomShell {...base({ timer: { kind: 'countdown', remainingSeconds: 0, onExpire: vi.fn() }, submit: { label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()), outcome: 'unconfirmed_manual', savedUpTo: '10:58', onRetry } })} />);
    expect(panel().getByText('We could not confirm your submission. Your answers were saved on our server up to 10:58.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalled();
    rerender(<ExamRoomShell {...base({ timer: { kind: 'countdown', remainingSeconds: 0, onExpire: vi.fn() }, submit: { label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()), outcome: 'confirmed' } })} />);
    expect(panel().getByText('Your answers have been saved and submitted.')).toBeTruthy();
  });

  it('unconfirmed says "Time is up" only after time ran out; an untimed room says it plainly (0070 FR-010)', () => {
    const submit = { label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()), outcome: 'unconfirmed' as const };
    const { rerender } = render(<ExamRoomShell {...base({ timer: null, submit })} />);
    expect(panel().getByText('We have not confirmed your submission yet. Keep this page open while we try again.')).toBeTruthy();
    expect(screen.queryByText(/Time is up/)).toBeNull();
    rerender(<ExamRoomShell {...base({ timer: { kind: 'countdown', remainingSeconds: 0, onExpire: vi.fn() }, submit })} />);
    expect(panel().getByText('Time is up. We have not confirmed your submission yet. Keep this page open while we try again.')).toBeTruthy();
  });

  it('expired_unsubmitted: no retry, never "submitted", back to exit, and the device copy goes (amendment 1 (a))', () => {
    const scope = { surface: 'listening-practice', ownerKey: 'user-1', attemptKey: 'att-1' };
    const other = { ...scope, attemptKey: 'att-2' };
    const expiresAt = Date.now() + 60_000;
    writeLocalCopy(window.localStorage, { ...scope, answers: { 1: { value: 'A', baseValue: null } }, expiresAt });
    writeLocalCopy(window.localStorage, { ...other, answers: { 1: { value: 'B', baseValue: null } }, expiresAt });
    const props = base({ surface: 'listening-practice', timer: { kind: 'countdown', remainingSeconds: 0, onExpire: vi.fn() } });
    const { rerender } = render(<ExamRoomShell {...props} submit={{ label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()), outcome: 'submitting' }} />);
    expect(window.localStorage.getItem(localCopyKey(scope))).not.toBeNull();
    rerender(<ExamRoomShell {...props} submit={{ label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()), outcome: 'expired_unsubmitted', savedUpTo: '10:58' }} />);
    expect(panel().getByText('Time ran out before your answers reached our server. This attempt was not submitted and has no score. Your answers were saved on our server up to 10:58.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Back' }).getAttribute('href')).toBe('/tests');
    expect(screen.getByRole('textbox', { name: 'Answer 1' }).matches(':disabled')).toBe(true);
    expect(window.localStorage.getItem(localCopyKey(scope))).toBeNull();
    expect(window.localStorage.getItem(localCopyKey(other))).not.toBeNull();
    window.localStorage.clear();
  });

  it('closed_unconfirmed also drops the device copy; unconfirmed_manual keeps it', () => {
    const scope = { surface: 'reading', ownerKey: 'user-1', attemptKey: 'att-1' };
    writeLocalCopy(window.localStorage, { ...scope, answers: { 1: { value: 'A', baseValue: null } }, expiresAt: Date.now() + 60_000 });
    const props = base({ timer: { kind: 'countdown', remainingSeconds: 0, onExpire: vi.fn() } });
    const { rerender } = render(<ExamRoomShell {...props} submit={{ label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()), outcome: 'unconfirmed_manual', savedUpTo: '10:58', onRetry: vi.fn() }} />);
    expect(window.localStorage.getItem(localCopyKey(scope))).not.toBeNull();
    rerender(<ExamRoomShell {...props} submit={{ label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()), outcome: 'closed_unconfirmed', closedAt: '11:00', savedUpTo: '10:58' }} />);
    expect(window.localStorage.getItem(localCopyKey(scope))).toBeNull();
  });

  it('time-up choice: two buttons, no "saved and submitted" line', async () => {
    const onSend = vi.fn(() => Promise.resolve());
    render(<ExamRoomShell {...base({ surface: 'writing', timer: { kind: 'countdown', remainingSeconds: 0, onExpire: vi.fn() }, timeUpChoice: { onSend, onDiscard: vi.fn(() => Promise.resolve()) } })} />);
    expect(screen.getByRole('button', { name: 'Discard this attempt' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Send for marking' }));
    expect(onSend).toHaveBeenCalled();
    expect(screen.queryByText(/saved and submitted/)).toBeNull();
  });

  it('closes an open box when an answer stops saving, and never submits then (CR P2-2)', async () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    const props = base({ submit: { label: 'Submit test', onSubmit } });
    const { rerender } = render(<ExamRoomShell {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    await screen.findByRole('alertdialog');
    rerender(<ExamRoomShell {...props} saveStatus={{ state: 'retrying', unsaved: 1 }} />);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText('Answers not saved yet')).toBeTruthy();
  });

  it('closes an open box when the session expires', async () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    const props = base({ submit: { label: 'Submit test', onSubmit }, onSessionExpired: { saveLocalCopy: () => true, returnUrl: '/r' } });
    const { rerender } = render(<ExamRoomShell {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    await screen.findByText('Submit with 4 unanswered questions?');
    rerender(<ExamRoomShell {...props} session="expired" />);
    await waitFor(() => expect(screen.queryByText('Submit with 4 unanswered questions?')).toBeNull());
    expect(screen.getByText('Your session has expired')).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('time running out with the box open closes it; only the auto-submit runs (Codex)', async () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    const onExpire = vi.fn();
    const props = base({ submit: { label: 'Submit test', onSubmit } });
    const { rerender } = render(<ExamRoomShell {...props} timer={{ kind: 'countdown', remainingSeconds: 2, onExpire }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    await screen.findByRole('alertdialog');
    rerender(<ExamRoomShell {...props} timer={{ kind: 'countdown', remainingSeconds: 0, onExpire }} />);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('a save in flight without per-question state locks the submit (Codex)', async () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    const props = base({ submit: { label: 'Submit test', onSubmit } });
    const { rerender } = render(<ExamRoomShell {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    await screen.findByRole('alertdialog');
    rerender(<ExamRoomShell {...props} saveStatus={{ state: 'saving', lastSavedAt: new Date(2026, 10, 23, 10, 42) }} />);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
    rerender(<ExamRoomShell {...props} />);
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('a surface reason that appears while the box is open closes it (Codex)', async () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    const { rerender } = render(<ExamRoomShell {...base({ submit: { label: 'Submit test', onSubmit } })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    const dialog = await screen.findByRole('alertdialog');
    const confirm = within(dialog).getByRole('button', { name: 'Submit test' });
    rerender(<ExamRoomShell {...base({ submit: { label: 'Submit test', onSubmit, disabledReason: 'Write at least 150 words first.' } })} />);
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText('Write at least 150 words first.')).toBeTruthy();
  });

  it('no submit prop: no submit button', () => {
    render(<ExamRoomShell {...base({ submit: undefined })} />);
    expect(screen.queryByRole('button', { name: 'Submit test' })).toBeNull();
  });
});

describe('leave and abandon (FR-011, FR-012)', () => {
  it('test mode always asks; flushes on open and leaves after the flush', async () => {
    const assign = stubAssign();
    const flush = vi.fn(() => Promise.resolve({ unsaved: 0 }));
    const track = vi.fn();
    render(<ExamRoomShell {...base({ exit: { href: '/tests', flush, losesWork: () => false }, track })} />);
    fireEvent.click(screen.getByRole('button', { name: /Leave test/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(flush).toHaveBeenCalledTimes(1);
    expect(await within(dialog).findByText('Your answers so far are saved.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Leave test' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/tests'));
    expect(track).toHaveBeenCalledWith('exam_room_exit_confirmed', { unsaved: 0 });
  });

  it('exit.note adds one line to the leave box (Listening test FR-011)', async () => {
    stubAssign();
    const flush = vi.fn(() => Promise.resolve({ unsaved: 0 }));
    render(<ExamRoomShell {...base({ exit: { href: '/tests', flush, losesWork: () => false, note: 'Your attempt stays open until the deadline.' } })} />);
    fireEvent.click(screen.getByRole('button', { name: /Leave test/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Your attempt stays open until the deadline.')).toBeTruthy();
    expect(await within(dialog).findByText('Your answers so far are saved.')).toBeTruthy();
  });

  it('exit.locked closes an open leave box and keeps it closed (proctor collecting, 0071)', async () => {
    const assign = stubAssign();
    const flush = vi.fn(() => Promise.resolve({ unsaved: 0 }));
    const exit = { href: '/tests', flush, losesWork: () => false };
    const { rerender } = render(<ExamRoomShell {...base({ exit })} />);
    fireEvent.click(screen.getByRole('button', { name: /Leave test/ }));
    await screen.findByRole('alertdialog');
    rerender(<ExamRoomShell {...base({ exit: { ...exit, locked: true } })} />);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: /Leave test/ }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(assign).not.toHaveBeenCalled();
    rerender(<ExamRoomShell {...base({ exit })} />);
    fireEvent.click(screen.getByRole('button', { name: /Leave test/ }));
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
  });

  it('exit.locked set while the leave flush is still running does not navigate (HOLD #2518)', async () => {
    const assign = stubAssign();
    let finish: (v: { unsaved: number }) => void = () => {};
    const flush = vi.fn(() => new Promise<{ unsaved: number }>((resolve) => { finish = resolve; }));
    const exit = { href: '/tests', flush, losesWork: () => false };
    const { rerender } = render(<ExamRoomShell {...base({ exit })} />);
    fireEvent.click(screen.getByRole('button', { name: /Leave test/ }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Leave test' }));
    await waitFor(() => expect(flush).toHaveBeenCalled());
    rerender(<ExamRoomShell {...base({ exit: { ...exit, locked: true } })} />);
    await act(async () => { finish({ unsaved: 0 }); await Promise.resolve(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(assign).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('names the unsaved count and never says the answers are saved', async () => {
    stubAssign();
    const flush = vi.fn(() => Promise.resolve({ unsaved: 2 }));
    render(<ExamRoomShell {...base({ saveStatus: { state: 'retrying', unsaved: 2 }, exit: { href: '/tests', flush, losesWork: () => false } })} />);
    fireEvent.click(screen.getByRole('button', { name: /Leave test/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText(/2 answers have not been saved yet/)).toBeTruthy();
    expect(within(dialog).queryByText('Your answers so far are saved.')).toBeNull();
  });

  it('does not leave quietly when the last flush finds answers the box did not mention', async () => {
    const assign = stubAssign();
    const flush = vi.fn()
      .mockResolvedValueOnce({ unsaved: 0 })
      .mockResolvedValueOnce({ unsaved: 1 });
    render(<ExamRoomShell {...base({ exit: { href: '/tests', flush, losesWork: () => false } })} />);
    fireEvent.click(screen.getByRole('button', { name: /Leave test/ }));
    const dialog = await screen.findByRole('alertdialog');
    await within(dialog).findByText('Your answers so far are saved.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Leave test' }));
    expect(await within(dialog).findByText(/1 answer has not been saved yet/)).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  it('practice: a refused leave opens the box with the unsaved count (CR P2-1)', async () => {
    const assign = stubAssign();
    const flush = vi.fn(() => Promise.resolve({ unsaved: 1 }));
    render(<ExamRoomShell {...base({ mode: 'practice', submit: undefined, exit: { href: '/tests', flush, losesWork: () => false } })} />);
    fireEvent.click(screen.getByRole('button', { name: /Thoát/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Còn 1 câu chưa lưu. Nếu thoát bây giờ, các câu này có thể mất.')).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  it('a failed last flush drops the "saved" line', async () => {
    const assign = stubAssign();
    const flush = vi.fn()
      .mockResolvedValueOnce({ unsaved: 0 })
      .mockRejectedValueOnce(new Error('net'));
    render(<ExamRoomShell {...base({ exit: { href: '/tests', flush, losesWork: () => false } })} />);
    fireEvent.click(screen.getByRole('button', { name: /Leave test/ }));
    const dialog = await screen.findByRole('alertdialog');
    await within(dialog).findByText('Your answers so far are saved.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Leave test' }));
    expect(await within(dialog).findByText(/1 answer has not been saved yet/)).toBeTruthy();
    expect(within(dialog).queryByText('Your answers so far are saved.')).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it('practice mode leaves at once when everything is saved', async () => {
    const assign = stubAssign();
    render(<ExamRoomShell {...base({ mode: 'practice', submit: undefined })} />);
    fireEvent.click(screen.getByRole('button', { name: /Thoát/ }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/tests'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('abandon only when the surface passes it, and asks again', async () => {
    const onAbandon = vi.fn(() => Promise.resolve());
    const { unmount } = render(<ExamRoomShell {...base({ exit: { href: '/tests', flush: vi.fn(() => Promise.resolve({ unsaved: 0 })), losesWork: () => false, abandon: { onAbandon } } })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Abandon test' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Abandon this test?')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abandon test' }));
    expect(onAbandon).toHaveBeenCalled();
    unmount();
    render(<ExamRoomShell {...base()} />);
    expect(screen.queryByRole('button', { name: 'Abandon test' })).toBeNull();
  });

  it('exit.locked hides Abandon test and closes an open abandon box (proctor collecting)', async () => {
    const onAbandon = vi.fn(() => Promise.resolve());
    const exit = { href: '/tests', flush: vi.fn(() => Promise.resolve({ unsaved: 0 })), losesWork: () => false, abandon: { onAbandon } };
    const { rerender } = render(<ExamRoomShell {...base({ exit })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Abandon test' }));
    await screen.findByRole('alertdialog');
    rerender(<ExamRoomShell {...base({ exit: { ...exit, locked: true } })} />);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Abandon test' })).toBeNull();
    expect(onAbandon).not.toHaveBeenCalled();
  });
});

describe('navigator (FR-006–FR-009)', () => {
  it('opens the current section, shows the others as chips, jumps to the first blank', () => {
    const onJump = vi.fn();
    render(<ExamRoomShell {...base({ onJump, questions: qs({ 5: { flagged: true } }) })} />);
    const cell = screen.getByRole('button', { name: 'Question 2, answered, current question' });
    expect((cell).getAttribute('aria-current')).toBe('true');
    expect(screen.getByText('Answered 2 of 6')).toBeTruthy();
    const chip = screen.getByRole('button', { name: /Passage 2: 0 of 3 answered, 1 flagged/ });
    expect((chip).hasAttribute('data-flag-rule')).toBe(true);
    fireEvent.click(chip);
    expect(onJump).toHaveBeenCalledWith(4);
  });

  it('compact bar below 1024px with previous, position, next and Review', async () => {
    const onJump = vi.fn();
    render(<ExamRoomShell {...base({ viewportWidth: 800, onJump })} />);
    expect(screen.getByText('Q2 of 6 · Passage 1 · 2/3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next question' }));
    expect(onJump).toHaveBeenCalledWith(3);
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    const sheet = await screen.findByRole('dialog');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Question 6, not answered' }));
    expect(onJump).toHaveBeenCalledWith(6);
  });

  it('one flag control for the current question', () => {
    const onToggleFlag = vi.fn();
    render(<ExamRoomShell {...base({ onToggleFlag })} />);
    const flag = screen.getByRole('button', { name: 'Flag for review' });
    expect((flag).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(flag);
    expect(onToggleFlag).toHaveBeenCalledWith(2);
  });
});

describe('narrow room: question navigation shows the questions tab (H100)', () => {
  const selected = (name: string) => screen.getByRole('tab', { name }).getAttribute('aria-selected');

  it('Next and Previous bring the Questions tab to the front', () => {
    const onJump = vi.fn();
    render(<ExamRoomShell {...base({ viewportWidth: 800, onJump })} />);
    expect(selected('Passage')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Next question' }));
    expect(onJump).toHaveBeenCalledWith(3);
    expect(selected('Questions')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'Passage' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous question' }));
    expect(onJump).toHaveBeenLastCalledWith(1);
    expect(selected('Questions')).toBe('true');
  });

  it('a question picked in the Review sheet shows the Questions tab and its panel', async () => {
    const onJump = vi.fn();
    render(<ExamRoomShell {...base({ viewportWidth: 800, onJump })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    const sheet = await screen.findByRole('dialog');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Question 6, not answered' }));
    expect(onJump).toHaveBeenCalledWith(6);
    expect(selected('Questions')).toBe('true');
    expect(document.getElementById('exam-room-panel-right')?.hasAttribute('hidden')).toBe(false);
    expect(document.getElementById('exam-room-panel-left')?.hasAttribute('hidden')).toBe(true);
  });

  it('negative: choosing the Passage tab by hand after a jump is not undone by a later render', () => {
    const onJump = vi.fn();
    const { rerender } = render(<ExamRoomShell {...base({ viewportWidth: 800, onJump })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Next question' }));
    expect(selected('Questions')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'Passage' }));
    expect(selected('Passage')).toBe('true');
    rerender(<ExamRoomShell {...base({ viewportWidth: 800, onJump, currentQ: 3 })} />);
    expect(selected('Passage')).toBe('true');
  });

  it('negative: without an onJump handler the navigator does not move the tab', () => {
    render(<ExamRoomShell {...base({ viewportWidth: 800, onJump: undefined })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Next question' }));
    expect(selected('Passage')).toBe('true');
  });

  it('900px and wider keep the side-by-side split: no tabs, jumps still reach the host', () => {
    const onJump = vi.fn();
    render(<ExamRoomShell {...base({ viewportWidth: 900, onJump })} />);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByRole('separator')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next question' }));
    expect(onJump).toHaveBeenCalledWith(3);
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('negative: a jump made side by side does not pre-select Questions when the window narrows later', () => {
    const { rerender } = render(<ExamRoomShell {...base({ viewportWidth: 900 })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Next question' }));
    rerender(<ExamRoomShell {...base({ viewportWidth: 800 })} />);
    expect(selected('Passage')).toBe('true');
  });
});

describe('split (FR-003–FR-005)', () => {
  it('separator moves 5% with the arrow keys and remembers the ratio for the attempt', () => {
    const { unmount } = render(<ExamRoomShell {...base()} />);
    const sep = screen.getByRole('separator');
    expect((sep).getAttribute('aria-valuenow')).toBe('50');
    fireEvent.keyDown(sep, { key: 'ArrowRight' });
    expect((sep).getAttribute('aria-valuenow')).toBe('55');
    fireEvent.keyDown(sep, { key: 'End' });
    expect((sep).getAttribute('aria-valuenow')).toBe('70');
    unmount();
    render(<ExamRoomShell {...base()} />);
    expect((screen.getByRole('separator')).getAttribute('aria-valuenow')).toBe('70');
    cleanup();
    render(<ExamRoomShell {...base({ attemptKey: 'att-2' })} />);
    expect((screen.getByRole('separator')).getAttribute('aria-valuenow')).toBe('50');
  });

  it('two tabs below 900px; both panels stay mounted', () => {
    render(<ExamRoomShell {...base({ viewportWidth: 800 })} />);
    expect(screen.queryByRole('separator')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Questions' }));
    expect((screen.getByRole('tab', { name: 'Questions' })).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Passage text')).toBeTruthy();
  });
});

describe('bare (host keeps its top bar, 0069 FR-011)', () => {
  it('no FocusShell bar or leave button; save status, navigator, submit box and session box stay', async () => {
    render(<ExamRoomShell {...base({ bare: true })} />);
    expect(screen.queryByRole('button', { name: /Leave test/ })).toBeNull();
    expect(screen.queryByRole('banner')).toBeNull();
    expect(screen.getByText('Passage text')).toBeTruthy();
    expect(screen.getByText(/Saved at 10:42/)).toBeTruthy();
    expect(screen.getByRole('timer')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Submit test' }));
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
  });

  it('warns on page close only while work is unsaved', () => {
    const { rerender } = render(<ExamRoomShell {...base({ bare: true })} />);
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);
    rerender(<ExamRoomShell {...base({ bare: true, saveStatus: { state: 'retrying', unsaved: 1 } })} />);
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
  });

  it('shows the session box with Sign in again when the copy is kept', async () => {
    render(<ExamRoomShell {...base({ bare: true, session: 'expired', onSessionExpired: { saveLocalCopy: () => true, returnUrl: '/r' } })} />);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('link', { name: 'Sign in again' })).toBeTruthy();
  });
});

describe('session (FR-015, FR-016)', () => {
  it('expired: saves the local copy first, then a blocking box with Sign in again', async () => {
    const saveLocalCopy = vi.fn(() => true);
    const track = vi.fn();
    render(<ExamRoomShell {...base({ session: 'expired', onSessionExpired: { saveLocalCopy, returnUrl: '/reading/test?a=1' }, track })} />);
    expect(saveLocalCopy).toHaveBeenCalledTimes(1);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/Your work was saved up to 10:42/)).toBeTruthy();
    expect((within(dialog).getByRole('link', { name: 'Sign in again' })).getAttribute('href')).toBe('/login?next=%2Freading%2Ftest%3Fa%3D1');
    expect(within(dialog).queryByRole('button', { name: 'Close' })).toBeNull();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(track).toHaveBeenCalledWith('exam_room_session_expired', { surface: 'reading' });
  });

  it('says answers may be lost when the browser could not keep a copy', async () => {
    render(<ExamRoomShell {...base({ session: 'expired', onSessionExpired: { saveLocalCopy: () => false, returnUrl: '/r' } })} />);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/could not keep a copy of your answers/)).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: 'Sign in again' })).toBeTruthy();
  });

  it('401 + refused storage with unsaved answers: only Stay, never navigates (amendment 2)', async () => {
    const assign = stubAssign();
    const props = base({
      session: 'expired',
      saveStatus: { state: 'retrying', unsaved: 2, lastSavedAt: new Date(2026, 10, 23, 10, 42) },
      onSessionExpired: { saveLocalCopy: () => false, returnUrl: '/r' },
    });
    const { rerender } = render(<ExamRoomShell {...props} />);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/could not keep a copy of your answers/)).toBeTruthy();
    expect(within(dialog).queryByRole('link', { name: 'Sign in again' })).toBeNull();
    expect(within(dialog).queryByText(/Sign in again to continue/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(assign).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Sign in again' })).toBeNull();
    // Everything reached the server after all: signing in is safe again.
    rerender(<ExamRoomShell {...{ ...props, saveStatus: { state: 'saved', lastSavedAt: new Date(2026, 10, 23, 10, 50) } }} />);
    expect(await screen.findByRole('link', { name: 'Sign in again' })).toBeTruthy();
  });

  it('R150-2: an answer still in the surface debounce (losesWork, nothing in saveStatus) also gets only Stay', async () => {
    const assign = stubAssign();
    let loses = true;
    const exit = { href: '/tests', flush: vi.fn(() => Promise.resolve({ unsaved: 0 })), losesWork: () => loses };
    const props = base({ session: 'expired', exit, onSessionExpired: { saveLocalCopy: () => false, returnUrl: '/r' } });
    const { rerender } = render(<ExamRoomShell {...props} />);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).queryByRole('link', { name: 'Sign in again' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(assign).not.toHaveBeenCalled();
    // The debounced answer reached the server: signing in is safe again.
    loses = false;
    rerender(<ExamRoomShell {...props} saveStatus={{ state: 'saved', lastSavedAt: new Date(2026, 10, 23, 10, 51) }} />);
    expect(await screen.findByRole('link', { name: 'Sign in again' })).toBeTruthy();
  });

  it('not current: in-page notice with Back, no work area', () => {
    const onSessionConflict = vi.fn();
    render(<ExamRoomShell {...base({ session: 'not_current', onSessionConflict })} />);
    expect(screen.getByText('This test is open on another device.')).toBeTruthy();
    expect((screen.getByRole('link', { name: 'Back' })).getAttribute('href')).toBe('/tests');
    expect(screen.queryByLabelText('Answer 1')).toBeNull();
    expect(onSessionConflict).toHaveBeenCalledWith('not_current');
  });
});

describe('other tab (FR-017)', () => {
  it('read-only with "Use this tab" when another tab holds the lock', async () => {
    const request = vi.fn((_name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
      if (opts?.ifAvailable) return Promise.resolve(cb(null));
      return new Promise(() => {});
    });
    vi.stubGlobal('navigator', { ...navigator, onLine: true, locks: { request } });
    const onWriteRightChange = vi.fn();
    const track = vi.fn();
    render(<ExamRoomShell {...base({ track, tabGuard: { reloadFromServer: () => Promise.resolve(), onWriteRightChange } })} />);
    // Until the third refusal the button only waits: nobody is said to hold the test yet.
    expect((screen.getByRole('button', { name: 'Submit test' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('This test is open in another tab')).toBeNull();
    expect(await screen.findByText('This test is open in another tab.')).toBeTruthy();
    expect(screen.getByLabelText('Answer 1').matches(':disabled')).toBe(true);
    expect((screen.getByRole('button', { name: 'Submit test' })) as HTMLButtonElement).toHaveProperty('disabled', true);
    expect(screen.getByText('This test is open in another tab')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use this tab' })).toBeTruthy();
    // Next to the submit button too, not only in the notice above the work.
    expect(screen.getByText('This test is open in another tab').id).toBe(screen.getByRole('button', { name: 'Submit test' }).getAttribute('aria-describedby'));
    expect(track).toHaveBeenCalledWith('exam_room_other_tab', { surface: 'reading' });
    expect(onWriteRightChange).toHaveBeenLastCalledWith(false);
  });

  it('one tab, a slow start: locked with no other-tab claim, says it is opening after three seconds, then opens (item 844)', async () => {
    vi.useFakeTimers();
    try {
      const request = vi.fn((_name: string, _opts: unknown, cb: (lock: unknown) => unknown) => { return Promise.resolve(cb({ name: 'x' })); });
      vi.stubGlobal('navigator', { ...navigator, onLine: true, locks: { request } });
      let loaded = () => {};
      const reloadFromServer = () => new Promise<void>((resolve) => { loaded = resolve; });
      render(<ExamRoomShell {...base({ tabGuard: { reloadFromServer } })} />);
      const submit = screen.getByRole('button', { name: 'Submit test' }) as HTMLButtonElement;
      await act(async () => { await vi.advanceTimersByTimeAsync(2900); });
      expect(submit.disabled).toBe(true);
      expect(submit.getAttribute('aria-describedby')).toBeNull();
      expect(screen.queryByText(/open in another tab/)).toBeNull();
      expect(screen.queryByText('Opening your test…')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(screen.getByText('Opening your test…').id).toBe(submit.getAttribute('aria-describedby'));
      expect(submit.disabled).toBe(true);
      expect(screen.queryByText(/open in another tab/)).toBeNull();
      await act(async () => { loaded(); await vi.advanceTimersByTimeAsync(0); });
      expect(submit.disabled).toBe(false);
      expect(screen.queryByText('Opening your test…')).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('writer when the lock is free', async () => {
    const request = vi.fn((_name: string, _opts: unknown, cb: (lock: unknown) => unknown) => {
      return Promise.resolve(cb({ name: 'x' }));
    });
    vi.stubGlobal('navigator', { ...navigator, onLine: true, locks: { request } });
    const onWriteRightChange = vi.fn();
    render(<ExamRoomShell {...base({ tabGuard: { reloadFromServer: () => Promise.resolve(), onWriteRightChange } })} />);
    await waitFor(() => expect(onWriteRightChange).toHaveBeenLastCalledWith(true));
    expect(screen.getByLabelText('Answer 1').matches(':disabled')).toBe(false);
    expect(screen.queryByText('This test is open in another tab.')).toBeNull();
  });
  it('the first grant after opening still reads the server: the page load is not proof the data is fresh (CR #2558)', async () => {
    const request = vi.fn((_name: string, _opts: unknown, cb: (lock: unknown) => unknown) => {
      return Promise.resolve(cb({ name: 'x' }));
    });
    vi.stubGlobal('navigator', { ...navigator, onLine: true, locks: { request } });
    const reloadFromServer = vi.fn(() => Promise.resolve());
    render(<ExamRoomShell {...base({ tabGuard: { reloadFromServer } })} />);
    await waitFor(() => expect(reloadFromServer).toHaveBeenCalledTimes(1));
    expect(reloadFromServer).toHaveBeenCalledWith();
  });

  it('tabGuard off then on again without a remount reads the server again on the new grant (CR #2518 P1)', async () => {
    const request = vi.fn((_name: string, _opts: unknown, cb: (lock: unknown) => unknown) => {
      return Promise.resolve(cb({ name: 'x' }));
    });
    vi.stubGlobal('navigator', { ...navigator, onLine: true, locks: { request } });
    const reloadFromServer = vi.fn(() => Promise.resolve());
    const { rerender } = render(<ExamRoomShell {...base({ tabGuard: { reloadFromServer } })} />);
    await waitFor(() => expect(reloadFromServer).toHaveBeenCalledTimes(1));
    rerender(<ExamRoomShell {...base({ tabGuard: undefined })} />);
    rerender(<ExamRoomShell {...base({ tabGuard: { reloadFromServer } })} />);
    await waitFor(() => expect(reloadFromServer).toHaveBeenCalledTimes(2));
    expect(reloadFromServer).toHaveBeenLastCalledWith();
  });

  it('the next section of a mock test opens in the same tab: writer, never "open in another tab" (item 887)', async () => {
    const browser = fakeBrowser();
    vi.stubGlobal('navigator', { ...navigator, onLine: true, locks: browser.locks });
    vi.stubGlobal('BroadcastChannel', function FakeChannel() { return browser.channelFactory(); });
    const track = vi.fn();
    const states: string[] = [];
    const room = (section: string, onGuardStateChange?: (next: string) => void) => (
      <ExamRoomShell key={section} {...base({ track, surface: 'mock', attemptKey: 'sitting-1', tabGuard: { reloadFromServer: () => Promise.resolve(), onGuardStateChange } })} />
    );
    const { rerender } = render(room('listening'));
    await waitFor(() => expect(screen.getByLabelText('Answer 1').matches(':disabled')).toBe(false));
    // The old room lets go of the lock in the same tick as the new one asks for it.
    rerender(room('reading', (next) => states.push(next)));
    await waitFor(() => expect(states.at(-1)).toBe('writer'));
    expect(states).not.toContain('read-only');
    expect(screen.getByLabelText('Answer 1').matches(':disabled')).toBe(false);
    expect(screen.queryByText('This test is open in another tab.')).toBeNull();
    expect(track).not.toHaveBeenCalledWith('exam_room_other_tab', expect.anything());
  });

  it('read-only below 900px: pane tabs still switch, answers stay disabled (Codex)', async () => {
    const request = vi.fn((_name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
      if (opts?.ifAvailable) return Promise.resolve(cb(null));
      return new Promise(() => {});
    });
    vi.stubGlobal('navigator', { ...navigator, onLine: true, locks: { request } });
    render(<ExamRoomShell {...base({ viewportWidth: 800, tabGuard: { reloadFromServer: () => Promise.resolve() } })} />);
    await screen.findByText('This test is open in another tab.');
    const tab = screen.getByRole('tab', { name: 'Questions' });
    expect(tab.matches(':disabled')).toBe(false);
    fireEvent.click(tab);
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByLabelText('Answer 1').matches(':disabled')).toBe(true);
  });

  it('token fallback: losing the token to another tab turns this tab read-only (Codex)', async () => {
    vi.stubGlobal('navigator', { ...navigator, onLine: true, locks: undefined });
    class FakeChannel { onmessage = null; postMessage() {} close() {} }
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    const onWriteRightChange = vi.fn();
    render(<ExamRoomShell {...base({ tabGuard: { reloadFromServer: () => Promise.resolve(), onWriteRightChange } })} />);
    await waitFor(() => expect(onWriteRightChange).toHaveBeenLastCalledWith(true));
    window.localStorage.setItem('exam-room:writer:reading:att-1', JSON.stringify({ tabId: 'other', at: Date.now() }));
    await waitFor(() => expect(onWriteRightChange).toHaveBeenLastCalledWith(false), { timeout: 3000 });
    expect(screen.getByLabelText('Answer 1').matches(':disabled')).toBe(true);
    expect((screen.getByRole('button', { name: 'Submit test' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('embedded (FR-023)', () => {
  it('tells the page around it when it comes on screen, when asked, and when it goes (FR-014)', () => {
    const post = vi.fn();
    const host = { postMessage: post } as unknown as Window;
    vi.stubGlobal('parent', host);
    const { origin } = window.location;
    const { unmount, rerender } = render(<ExamRoomShell {...base({ embedded: true })} />);
    expect(post.mock.calls).toEqual([[{ type: 'exam-room-shown', shown: true }, origin]]);
    const ask = (source: Window) => window.dispatchEvent(Object.assign(new Event('message'), { data: { type: 'exam-room-shown-request' }, origin, source }));
    ask(window);
    expect(post).toHaveBeenCalledTimes(1);
    ask(host);
    expect(post).toHaveBeenCalledTimes(2);
    // Without the room itself there is no strip in the frame.
    rerender(<ExamRoomShell {...base({ embedded: true, session: 'not_current' })} />);
    expect(post).toHaveBeenLastCalledWith({ type: 'exam-room-shown', shown: false }, origin);
    rerender(<ExamRoomShell {...base({ embedded: true })} />);
    unmount();
    expect(post.mock.calls.slice(-2).map(([m]) => m.shown)).toEqual([true, false]);
  });

  it('no bars, timer, submit or leave box', () => {
    render(<ExamRoomShell {...base({ embedded: true })} />);
    expect(screen.queryByRole('timer')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit test' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Leave test/ })).toBeNull();
    expect(screen.getByLabelText('Answer 1')).toBeTruthy();
  });
});

describe('device storage cleanup (FR-035, FR-032; R150-3)', () => {
  const mine = { surface: 'reading', ownerKey: 'user-1', attemptKey: 'att-1' };
  const expiresAt = () => Date.now() + 60_000;
  const seedMine = () => {
    writeLocalCopy(window.localStorage, { ...mine, answers: { 1: { value: 'A', baseValue: null } }, expiresAt: expiresAt() });
    writeSplitRatio(window.localStorage, 'att-1', 40);
  };

  it('on entry removes copies of another account and stale split ratios, keeps this account', () => {
    const foreign = { ...mine, ownerKey: 'user-2', attemptKey: 'att-9' };
    seedMine();
    writeLocalCopy(window.localStorage, { ...foreign, answers: { 1: { value: 'B', baseValue: null } }, expiresAt: expiresAt() });
    writeSplitRatio(window.localStorage, 'att-old', 55, Date.now() - 8 * 24 * 3600 * 1000);
    render(<ExamRoomShell {...base()} />);
    expect(window.localStorage.getItem(localCopyKey(foreign))).toBeNull();
    expect(window.localStorage.getItem(splitStorageKey('att-old'))).toBeNull();
    expect(window.localStorage.getItem(localCopyKey(mine))).not.toBeNull();
    expect(window.localStorage.getItem(splitStorageKey('att-1'))).not.toBeNull();
  });

  it('a confirmed submit drops this attempt\'s copy and split ratio', () => {
    seedMine();
    const { rerender } = render(<ExamRoomShell {...base()} />);
    expect(window.localStorage.getItem(localCopyKey(mine))).not.toBeNull();
    rerender(<ExamRoomShell {...base({ submit: { label: 'Submit test', onSubmit: vi.fn(() => Promise.resolve()), outcome: 'confirmed' } })} />);
    expect(window.localStorage.getItem(localCopyKey(mine))).toBeNull();
    expect(window.localStorage.getItem(splitStorageKey('att-1'))).toBeNull();
  });

  it('a resolved abandon drops them; a failed abandon keeps them', async () => {
    seedMine();
    let fail = true;
    const onAbandon = vi.fn(() => (fail ? Promise.reject(new Error('503')) : Promise.resolve()));
    render(<ExamRoomShell {...base({ exit: { href: '/tests', flush: vi.fn(() => Promise.resolve({ unsaved: 0 })), losesWork: () => false, abandon: { onAbandon } } })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Abandon test' }));
    let dialog = await screen.findByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Abandon test' })); });
    expect(window.localStorage.getItem(localCopyKey(mine))).not.toBeNull();
    expect(window.localStorage.getItem(splitStorageKey('att-1'))).not.toBeNull();
    fail = false;
    dialog = await screen.findByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Abandon test' })); });
    expect(window.localStorage.getItem(localCopyKey(mine))).toBeNull();
    expect(window.localStorage.getItem(splitStorageKey('att-1'))).toBeNull();
  });
});
