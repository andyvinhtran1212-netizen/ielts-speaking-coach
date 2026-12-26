import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));

beforeAll(async () => {
  const controller = new SpeakingPlayerController({ document });
  controller.currentState = 'prep';
  controller.updateView('frame', { examRoomMode: true, examRoomSessionMode: 'practice' });
  // Resolve the lazy exam-room frame once so room tests update synchronously. Wait for the module itself, inside act,
  // and not for 1 s of clock (findByRole): on a busy machine compiling and mounting the frame takes longer.
  await act(async () => {
    render(<PracticePageShell player={controller as any} />);
    await import('@/app/(authed-practice)/practice/session/practice-exam-room-frame');
  });
  expect(screen.getByRole('timer')).toBeTruthy();
  cleanup();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderShell(state: string, opts: { examRoomMode?: boolean } = {}) {
  const controller = new SpeakingPlayerController({ document });
  controller.currentState = state;
  if (opts.examRoomMode) {
    controller.updateView('frame', {
      examRoomMode: true,
      examRoomSessionMode: 'practice',
    });
  }
  const view = render(<PracticePageShell player={controller as any} />);
  return { controller, ...view };
}

describe('SPK-P2-SR-FOCUS-1 — Part 2 prep->speaking focus handoff & timer roles', () => {
  it.each([false, true])('(ii) moves focus with preventScroll from #p2b-notes to "Dừng sớm" on p2b -> p2c (examRoomMode=%s)', (examRoomMode) => {
    const { controller, container } = renderShell('p2b', { examRoomMode });
    const notes = container.querySelector('#p2b-notes') as HTMLTextAreaElement;
    const stopBtn = screen.getByRole('button', { name: 'Dừng sớm' }) as HTMLButtonElement;
    const focusSpy = vi.spyOn(stopBtn, 'focus');

    notes.focus();
    expect(document.activeElement).toBe(notes);

    act(() => {
      controller.showState('p2c');
    });

    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(stopBtn);
  });

  it('(ii-b) still moves focus to "Dừng sớm" if #p2b-notes blurs to body (relatedTarget=null) before p2b -> p2c', () => {
    const { controller, container } = renderShell('p2b', { examRoomMode: false });
    const notes = container.querySelector('#p2b-notes') as HTMLTextAreaElement;
    const stopBtn = screen.getByRole('button', { name: 'Dừng sớm' }) as HTMLButtonElement;

    notes.focus();
    notes.blur();
    expect(document.activeElement).toBe(document.body);

    act(() => {
      controller.showState('p2c');
    });

    expect(document.activeElement).toBe(stopBtn);
  });

  it('(iii) does NOT steal focus when user focused an element outside #state-p2b before p2b -> p2c', () => {
    const { controller, container } = renderShell('p2b', { examRoomMode: false });
    const notes = container.querySelector('#p2b-notes') as HTMLTextAreaElement;
    const backLink = container.querySelector('a.practice-back-link') as HTMLAnchorElement;
    const stopBtn = screen.getByRole('button', { name: 'Dừng sớm' }) as HTMLButtonElement;
    const focusSpy = vi.spyOn(stopBtn, 'focus');

    notes.focus();
    fireEvent.blur(notes, { relatedTarget: backLink });
    backLink.focus();
    expect(document.activeElement).toBe(backLink);

    act(() => {
      controller.showState('p2c');
    });

    expect(focusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(backLink);
  });

  it('(iii-b) does NOT move focus from body when focus was never inside #state-p2b', () => {
    const { controller } = renderShell('p2b', { examRoomMode: false });
    const stopBtn = screen.getByRole('button', { name: 'Dừng sớm' }) as HTMLButtonElement;
    const focusSpy = vi.spyOn(stopBtn, 'focus');
    expect(document.activeElement).toBe(document.body);

    act(() => {
      controller.showState('p2c');
    });

    expect(focusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
  });

  it('(iv) exposes role="timer" on active #p2b-timer and #p2c-timer without non-off aria-live', () => {
    const { controller, container } = renderShell('p2b', { examRoomMode: false });
    const p2bTimer = container.querySelector('#p2b-timer') as HTMLElement;
    const p2cTimer = container.querySelector('#p2c-timer') as HTMLElement;

    expect(p2bTimer.getAttribute('role')).toBe('timer');
    expect(['', 'off'].includes(p2bTimer.getAttribute('aria-live') ?? '')).toBe(true);

    act(() => {
      controller.showState('p2c');
    });

    expect(p2cTimer.getAttribute('role')).toBe('timer');
    expect(['', 'off'].includes(p2cTimer.getAttribute('aria-live') ?? '')).toBe(true);
  });

  it('(v) ignores carried-over Enter repeat and Space release across "Bo qua" -> p2c handoff, then allows fresh Enter, Space, and mouse click', () => {
    const { controller } = renderShell('p2b', { examRoomMode: true });
    const skipBtn = screen.getByRole('button', { name: 'Bỏ qua → Bắt đầu nói ngay' }) as HTMLButtonElement;
    const stopBtn = screen.getByRole('button', { name: 'Dừng sớm' }) as HTMLButtonElement;
    const stopEarly = vi.fn();
    const prevApp = (window as any).PracticeApp;
    (window as any).PracticeApp = {
      startP2SpeakingEarly: () => controller.showState('p2c'),
      stopP2SpeakingEarly: stopEarly,
    };

    try {
      skipBtn.focus();
      fireEvent.keyDown(skipBtn, { key: 'Enter', repeat: false });
      act(() => {
        fireEvent.click(skipBtn, { detail: 0 });
      });
      expect(document.activeElement).toBe(stopBtn);

      // Held Enter repeats on "Dừng sớm" right after handoff must be suppressed.
      const repeatEnter = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
      stopBtn.dispatchEvent(repeatEnter);
      expect(repeatEnter.defaultPrevented).toBe(true);
      fireEvent.click(stopBtn, { detail: 0 });
      expect(stopEarly).not.toHaveBeenCalled();

      // Releasing Enter and pressing a fresh Enter activates "Dừng sớm".
      fireEvent.keyUp(stopBtn, { key: 'Enter' });
      const freshEnter = new KeyboardEvent('keydown', { key: 'Enter', repeat: false, bubbles: true, cancelable: true });
      stopBtn.dispatchEvent(freshEnter);
      expect(freshEnter.defaultPrevented).toBe(false);
      fireEvent.click(stopBtn, { detail: 0 });
      expect(stopEarly).toHaveBeenCalledTimes(1);

      // Fresh Space and mouse click also activate "Dừng sớm".
      fireEvent.keyDown(stopBtn, { key: ' ', repeat: false });
      fireEvent.keyUp(stopBtn, { key: ' ' });
      fireEvent.click(stopBtn, { detail: 0 });
      expect(stopEarly).toHaveBeenCalledTimes(2);

      fireEvent.mouseDown(stopBtn);
      fireEvent.click(stopBtn, { detail: 1 });
      expect(stopEarly).toHaveBeenCalledTimes(3);
    } finally {
      (window as any).PracticeApp = prevApp;
    }
  });

  it('(vi) timer expiry from p2b -> p2c keeps focus on "Dừng sớm", blocks Space held across expiry, and does not auto-stop', () => {
    const { controller, container } = renderShell('p2b', { examRoomMode: true });
    const notes = container.querySelector('#p2b-notes') as HTMLTextAreaElement;
    const stopBtn = screen.getByRole('button', { name: 'Dừng sớm' }) as HTMLButtonElement;
    const stopEarly = vi.fn();
    const prevApp = (window as any).PracticeApp;
    (window as any).PracticeApp = {
      stopP2SpeakingEarly: stopEarly,
    };

    try {
      notes.focus();
      fireEvent.keyDown(notes, { key: ' ', repeat: false });
      act(() => {
        controller.showState('p2c');
      });

      expect(document.activeElement).toBe(stopBtn);
      expect(stopEarly).not.toHaveBeenCalled();

      const carriedSpaceUp = new KeyboardEvent('keyup', { key: ' ', bubbles: true, cancelable: true });
      stopBtn.dispatchEvent(carriedSpaceUp);
      expect(carriedSpaceUp.defaultPrevented).toBe(true);
      fireEvent.click(stopBtn, { detail: 0 });
      expect(stopEarly).not.toHaveBeenCalled();

      // Fresh Space after releasing activates normally.
      fireEvent.keyDown(stopBtn, { key: ' ', repeat: false });
      fireEvent.keyUp(stopBtn, { key: ' ' });
      fireEvent.click(stopBtn, { detail: 0 });
      expect(stopEarly).toHaveBeenCalledTimes(1);
    } finally {
      (window as any).PracticeApp = prevApp;
    }
  });

  it('(vii) ignores Cmd/Ctrl/Alt+Enter in p2b so macOS shortcuts never leave Enter stuck on handoff', () => {
    const { controller, container } = renderShell('p2b', { examRoomMode: true });
    const notes = container.querySelector('#p2b-notes') as HTMLTextAreaElement;
    const stopBtn = screen.getByRole('button', { name: 'Dừng sớm' }) as HTMLButtonElement;
    const stopEarly = vi.fn();
    const prevApp = (window as any).PracticeApp;
    (window as any).PracticeApp = {
      stopP2SpeakingEarly: stopEarly,
    };

    try {
      notes.focus();
      fireEvent.keyDown(notes, { key: 'Enter', metaKey: true, repeat: false });
      act(() => {
        controller.showState('p2c');
      });

      expect(document.activeElement).toBe(stopBtn);
      fireEvent.keyDown(stopBtn, { key: 'Enter', repeat: false });
      fireEvent.click(stopBtn, { detail: 0 });
      expect(stopEarly).toHaveBeenCalledTimes(1);
    } finally {
      (window as any).PracticeApp = prevApp;
    }
  });
});
