import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as any).PracticeApp;
});

function renderShell(state: string) {
  const controller = new SpeakingPlayerController({ document });
  controller.currentState = state;
  const view = render(<PracticePageShell player={controller as any} />);
  return { controller, ...view };
}

describe('SPK-P2-NOTES-KEEP-1 — Part 2 read-only cue card and notes during speaking', () => {
  it('displays read-only cue card and typed notes in #state-p2c without sending notes over network', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const callPractice = vi.fn();
    (window as any).PracticeApp = {
      startP2SpeakingEarly: callPractice,
      stopP2SpeakingEarly: callPractice,
    };

    const { controller, container } = renderShell('p2b');
    act(() => {
      controller.updateView('part2', {
        question: 'Describe a place you visited.',
        bullets: ['where it is', 'when you went'],
        reflection: 'and explain why you liked it.',
        prepQuestion: 'Describe a place you visited.',
        notesRevision: 1,
      });
    });

    const textarea = container.querySelector('#p2b-notes') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Đà Lạt 2023\nHồ Xuân Hương' } });
    expect(textarea.value).toBe('Đà Lạt 2023\nHồ Xuân Hương');

    act(() => {
      controller.updateView('part2', { speakNotes: textarea.value });
      controller.showState('p2c');
    });

    const p2c = container.querySelector('#state-p2c.active') as HTMLElement;
    const refDetails = p2c.querySelector('[data-p2c-reference]') as HTMLDetailsElement;
    expect(refDetails).not.toBeNull();
    expect(refDetails.open).toBe(true);
    expect(p2c.querySelector('[data-p2c-cue]')?.textContent).toContain('Describe a place you visited.');
    expect(p2c.querySelector('[data-p2c-cue]')?.textContent).toContain('where it is');
    expect(p2c.querySelector('[data-p2c-cue]')?.textContent).toContain('and explain why you liked it.');

    const notesBox = p2c.querySelector('[data-p2c-notes]') as HTMLElement;
    expect(notesBox).not.toBeNull();
    expect(notesBox.textContent).toContain('Đà Lạt 2023');
    expect(notesBox.textContent).toContain('Hồ Xuân Hương');
    expect(notesBox.querySelector('textarea, input')).toBeNull();
    expect(p2c.querySelectorAll('button')).toHaveLength(1);
    expect(p2c.querySelector('button')?.textContent).toContain('Dừng sớm');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('hides the notes frame when speakNotes is empty or whitespace-only while keeping the cue card', () => {
    const { controller, container } = renderShell('p2c');
    act(() => {
      controller.updateView('part2', {
        question: 'Describe a memorable trip.',
        bullets: ['who you went with'],
        speakNotes: '   \n  ',
      });
    });

    const p2c = container.querySelector('#state-p2c.active') as HTMLElement;
    expect(p2c.querySelector('[data-p2c-cue]')).not.toBeNull();
    expect(p2c.querySelector('[data-p2c-notes]')).toBeNull();
  });

  it('clears previous notes in both p2b textarea (notesRevision) and p2c when starting a new Part 2 question', () => {
    const { controller, container } = renderShell('p2b');
    act(() => {
      controller.updateView('part2', {
        question: 'First cue card',
        notesRevision: 1,
        speakNotes: 'First note',
      });
    });

    const firstInput = container.querySelector('#p2b-notes') as HTMLTextAreaElement;
    fireEvent.change(firstInput, { target: { value: 'Old draft' } });
    expect(firstInput.value).toBe('Old draft');

    act(() => {
      controller.updateView('part2', {
        question: 'Second cue card',
        prepQuestion: 'Second cue card',
        notesRevision: 2,
        speakNotes: '',
      });
    });

    const secondInput = container.querySelector('#p2b-notes') as HTMLTextAreaElement;
    expect(secondInput.value).toBe('');
    expect(container.querySelector('#state-p2c [data-p2c-notes]')).toBeNull();
    expect(screen.queryByText('First note')).toBeNull();
    expect(screen.queryByText('Old draft')).toBeNull();
  });
});
