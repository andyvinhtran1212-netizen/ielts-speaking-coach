import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  delete (window as any).PracticeApp;
});

function renderShell(state: string, opts: { examRoomMode?: boolean; sessionMode?: string } = {}) {
  const controller = new SpeakingPlayerController({ document });
  controller.currentState = state;
  if (opts.examRoomMode) {
    controller.updateView('frame', {
      examRoomMode: true,
      examRoomSessionMode: opts.sessionMode ?? 'practice',
    });
  }
  const view = render(<PracticePageShell player={controller as any} />);
  return { controller, ...view };
}

describe('SPK-P2-TIMER-CONTRAST-1 / D-232 — Part 2 timer data-urgent & prep aria-live', () => {
  it.each([
    { label: 'practice (flag off)', examRoomMode: false, sessionMode: 'practice' },
    { label: 'practice (exam room)', examRoomMode: true, sessionMode: 'practice' },
    { label: 'Full Test (exam room)', examRoomMode: true, sessionMode: 'test_full' },
  ])('toggles data-urgent without inline style.color and keeps p2c free of aria-live for $label', ({ examRoomMode, sessionMode }) => {
    const { controller, container } = renderShell('p2b', { examRoomMode, sessionMode });
    const prepTimer = container.querySelector('#p2b-timer') as HTMLElement;
    const speakTimer = container.querySelector('#p2c-timer') as HTMLElement;

    expect(prepTimer.dataset.urgent).toBe('false');
    expect(prepTimer.style.color).toBe('');
    expect(speakTimer.dataset.urgent).toBe('false');
    expect(speakTimer.style.color).toBe('');

    act(() => {
      controller.updateView('part2', { prepTimer: '0:10', prepUrgent: true });
    });
    expect(prepTimer.dataset.urgent).toBe('true');
    expect(prepTimer.style.color).toBe('');

    act(() => {
      controller.showState('p2c');
      controller.updateView('part2', {
        speakTimer: '0:29',
        speakUrgent: true,
        speakMinHint: 'Còn 10 giây nữa là đủ.',
      });
    });
    expect(speakTimer.dataset.urgent).toBe('true');
    expect(speakTimer.style.color).toBe('');
    expect(container.querySelectorAll('#state-p2c [aria-live], #state-p2c [role="status"]')).toHaveLength(0);
  });

  it('announces entry, 30s, 10s, resets on notesRevision, clears synchronously before early start, and stays silent in p2c', async () => {
    let textInsideCallback: string | null = null;
    const startP2SpeakingEarly = vi.fn(() => {
      textInsideCallback = document.querySelector('[data-p2b-live]')?.textContent ?? null;
    });
    (window as any).PracticeApp = { startP2SpeakingEarly };

    const { controller, container } = renderShell('p2a');
    const liveRegion = container.querySelector('[data-p2b-live]') as HTMLElement;
    expect(liveRegion).not.toBeNull();
    expect(liveRegion.className).toContain('sr-only');
    expect(liveRegion.getAttribute('aria-live')).toBe('polite');
    expect(liveRegion.getAttribute('aria-atomic')).toBe('true');
    expect(liveRegion.textContent).toBe('');

    // Enter p2b -> initial 1-minute prep announcement.
    act(() => {
      controller.updateView('part2', { prepTimer: '1:00', prepUrgent: false, notesRevision: 1 });
      controller.showState('p2b');
    });
    expect(liveRegion.textContent).toBe('Bắt đầu 1 phút chuẩn bị. Hết giờ máy sẽ tự ghi âm.');

    // Resetting/re-entering prep while staying inside p2b mutates DOM text to force re-announcement.
    const seenTransitions: string[] = [];
    const observer = new MutationObserver(() => {
      seenTransitions.push(liveRegion.textContent ?? '');
    });
    observer.observe(liveRegion, { childList: true, characterData: true, subtree: true });

    act(() => {
      controller.updateView('part2', { prepTimer: '1:00', prepUrgent: false, notesRevision: 2 });
    });
    // Ordinary tick committing before the reset timeout fires must NOT cancel the announcement.
    act(() => {
      controller.updateView('part2', { prepTimer: '0:59', prepUrgent: false });
    });
    await waitFor(() => {
      expect(seenTransitions).toContain('');
      expect(liveRegion.textContent).toBe('Bắt đầu 1 phút chuẩn bị. Hết giờ máy sẽ tự ghi âm.');
    });
    observer.disconnect();

    // Non-milestone tick keeps entry announcement steady.
    act(() => {
      controller.updateView('part2', { prepTimer: '0:45', prepUrgent: false });
    });
    expect(liveRegion.textContent).toBe('Bắt đầu 1 phút chuẩn bị. Hết giờ máy sẽ tự ghi âm.');

    // 30s milestone.
    act(() => {
      controller.updateView('part2', { prepTimer: '0:30', prepUrgent: false });
    });
    expect(liveRegion.textContent).toBe('Còn 30 giây.');

    // 10s milestone.
    act(() => {
      controller.updateView('part2', { prepTimer: '0:10', prepUrgent: true });
    });
    expect(liveRegion.textContent).toBe('Còn 10 giây. Sau đó máy tự bắt đầu ghi âm.');

    // Early start flushes [data-p2b-live] empty synchronously before PracticeApp.startP2SpeakingEarly fires.
    fireEvent.click(screen.getByRole('button', { name: 'Bỏ qua → Bắt đầu nói ngay' }));
    expect(startP2SpeakingEarly).toHaveBeenCalledTimes(1);
    expect(textInsideCallback).toBe('');
    expect(liveRegion.textContent).toBe('');

    // Transition to p2c keeps live region empty across speaking countdown ticks.
    act(() => {
      controller.showState('p2c');
      controller.updateView('part2', { speakTimer: '0:30', speakUrgent: false });
      controller.updateView('part2', { speakTimer: '0:10', speakUrgent: true });
    });
    expect(liveRegion.textContent).toBe('');
  });
});
