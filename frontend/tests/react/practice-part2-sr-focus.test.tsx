import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));

beforeAll(async () => {
  // Resolve lazy exam-room frame once so room tests update synchronously.
  const controller = new SpeakingPlayerController({ document });
  controller.currentState = 'prep';
  controller.updateView('frame', { examRoomMode: true, examRoomSessionMode: 'practice' });
  render(<PracticePageShell player={controller as any} />);
  await screen.findByRole('timer');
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
});
