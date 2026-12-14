import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));

let scrollIntoViewSpy: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  // Resolve lazy exam-room frame once so room tests update synchronously.
  const controller = new SpeakingPlayerController({ document });
  controller.currentState = 'prep';
  controller.updateView('frame', { examRoomMode: true, examRoomSessionMode: 'practice' });
  render(<PracticePageShell player={controller as any} />);
  await screen.findByRole('timer');
  cleanup();
});

beforeEach(() => {
  scrollIntoViewSpy = vi.fn();
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: scrollIntoViewSpy,
  });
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

function assertUniqueIds(container: HTMLElement) {
  const counts = new Map<string, number>();
  for (const el of Array.from(container.querySelectorAll('[id]'))) {
    const id = el.getAttribute('id') || '';
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const duplicates = Array.from(counts.entries()).filter(([, count]) => count > 1);
  expect(duplicates).toEqual([]);
}

describe('SPK-P2-PREP-CUE-1 — Part 2 preparation cue card & mobile focus behavior', () => {
  it.each([
    { label: 'practice (flag off)', examRoomMode: false, sessionMode: 'practice' },
    { label: 'practice (exam room)', examRoomMode: true, sessionMode: 'practice' },
    { label: 'Full Test (exam room)', examRoomMode: true, sessionMode: 'test_full' },
  ])('renders full cue card bullets and reflection in #state-p2b for $label with unique IDs', ({ examRoomMode, sessionMode }) => {
    const { controller, container } = renderShell('p2b', { examRoomMode, sessionMode });
    act(() => {
      controller.updateView('part2', {
        question: 'Describe a skill you learned recently.',
        prepQuestion: 'Describe a skill you learned recently.',
        bullets: ['what the skill is', 'how you learned it', 'who helped you'],
        reflection: 'and explain how you feel about having learned this skill.',
        notesRevision: 1,
      });
    });

    const p2b = container.querySelector('#state-p2b.active') as HTMLElement;
    expect(p2b).not.toBeNull();
    const qEl = p2b.querySelector('#p2b-question') as HTMLElement;
    expect(qEl).not.toBeNull();
    expect(qEl.textContent).toBe('Describe a skill you learned recently.');
    expect(qEl.closest('p')?.className).toContain('text-sm');

    const bulletList = p2b.querySelector('ul') as HTMLUListElement;
    expect(bulletList).not.toBeNull();
    expect(bulletList.className).toContain('space-y-1');
    const bullets = within(p2b).getAllByRole('listitem');
    expect(bullets.map((li) => li.textContent)).toEqual([
      'what the skill is',
      'how you learned it',
      'who helped you',
    ]);
    for (const li of bullets) {
      expect(li.className).toContain('ds-cue-bullet');
    }
    expect(p2b.textContent).toContain('and explain how you feel about having learned this skill.');

    // Part2CueCard must never duplicate p2a-* or any other DOM IDs.
    expect(p2b.querySelector('#p2a-question, #p2a-bullets, #p2a-reflection')).toBeNull();
    assertUniqueIds(container);
  });

  it('renders #p2b-question cleanly without bullets or reflection when none exist', () => {
    const { controller, container } = renderShell('p2b');
    act(() => {
      controller.updateView('part2', {
        question: '',
        prepQuestion: 'Describe an unforgettable journey.',
        bullets: [],
        reflection: '',
      });
    });

    const p2b = container.querySelector('#state-p2b.active') as HTMLElement;
    expect(p2b.querySelector('#p2b-question')?.textContent).toBe('Describe an unforgettable journey.');
    expect(p2b.querySelector('ul')).toBeNull();
    expect(p2b.querySelector('.practice-p2a-reflection')).toBeNull();
    assertUniqueIds(container);
  });

  it('keeps #state-p2c cue card DOM and classes unchanged when reusing Part2CueCard', () => {
    const { controller, container } = renderShell('p2c');
    act(() => {
      controller.updateView('part2', {
        question: 'Describe a book you enjoyed.',
        bullets: ['what book it was', 'why you read it'],
        reflection: 'and explain why you recommend it.',
        speakNotes: 'Clean Code notes',
      });
    });

    const p2cCue = container.querySelector('#state-p2c [data-p2c-cue]') as HTMLElement;
    expect(p2cCue).not.toBeNull();
    expect(p2cCue.querySelector('.practice-cue-card__label')?.textContent).toBe('Cue Card');
    expect(p2cCue.querySelector('.practice-p2a-question.text-sm')?.textContent).toBe('Describe a book you enjoyed.');
    expect(Array.from(p2cCue.querySelectorAll('ul.space-y-1 > li.ds-cue-bullet')).map((el) => el.textContent)).toEqual([
      'what book it was',
      'why you read it',
    ]);
    expect(p2cCue.querySelector('.practice-p2a-reflection.text-xs')?.textContent).toBe('and explain why you recommend it.');
    expect(p2cCue.querySelector('[id]')).toBeNull();
    assertUniqueIds(container);
  });

  it('in examRoomMode, reads #p2b-notes first, blurs it, and calls scrollIntoView({ block: "nearest" }) once when prep hits 0; carries notes to p2c', () => {
    const { controller, container } = renderShell('p2b', { examRoomMode: true });
    act(() => {
      controller.updateView('part2', {
        question: 'Describe a teacher.',
        prepQuestion: 'Describe a teacher.',
        bullets: ['who they are'],
        prepTimer: '0:01',
        notesRevision: 1,
      });
    });

    const notes = container.querySelector('#p2b-notes') as HTMLTextAreaElement;
    notes.focus();
    fireEvent.change(notes, { target: { value: 'Cô Lan - dạy Toán' } });
    expect(document.activeElement).toBe(notes);

    const events: string[] = [];
    const origUpdateView = controller.updateView.bind(controller);
    vi.spyOn(controller, 'updateView').mockImplementation((section: string, patch: Record<string, unknown>) => {
      if (section === 'part2' && 'speakNotes' in patch) events.push(`read:${String(patch.speakNotes)}`);
      return origUpdateView(section, patch);
    });
    const origBlur = notes.blur.bind(notes);
    vi.spyOn(notes, 'blur').mockImplementation(() => {
      events.push('blur');
      origBlur();
    });
    const micBox = container.querySelector('#state-p2b [data-mic-state]') as HTMLElement;
    expect(micBox).not.toBeNull();
    const micScrollSpy = vi.spyOn(micBox, 'scrollIntoView').mockImplementation(() => {
      events.push('scroll:mic');
    });

    act(() => {
      controller.updateView('part2', { prepTimer: '0:00', prepUrgent: true });
    });

    expect(events).toEqual(['read:Cô Lan - dạy Toán', 'blur', 'scroll:mic']);
    expect(document.activeElement).not.toBe(notes);
    expect(notes.value).toBe('Cô Lan - dạy Toán');
    expect(micScrollSpy).toHaveBeenCalledTimes(1);
    expect(micScrollSpy).toHaveBeenCalledWith({ block: 'nearest' });

    // Transition to p2c still displays the captured notes.
    act(() => {
      controller.showState('p2c');
    });
    expect(container.querySelector('#state-p2c [data-p2c-notes]')?.textContent).toContain('Cô Lan - dạy Toán');
  });

  it('in examRoomMode, blurs #p2b-notes and scrolls mic box on actionable mic transitions, but NOT on normal mic transitions', () => {
    const { controller, container } = renderShell('p2b', { examRoomMode: true });
    const notes = container.querySelector('#p2b-notes') as HTMLTextAreaElement;
    notes.focus();
    fireEvent.change(notes, { target: { value: 'Keyword A' } });

    // Normal state transitions: unknown -> pending -> granted should NOT blur or scroll.
    act(() => {
      controller.updateView('mic', { state: 'pending' });
    });
    act(() => {
      controller.updateView('mic', { state: 'granted' });
    });
    expect(document.activeElement).toBe(notes);
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();

    // Actionable transition: granted -> denied MUST blur and scroll once.
    act(() => {
      controller.updateView('mic', { state: 'denied' });
    });
    expect(document.activeElement).not.toBe(notes);
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'nearest' });
    expect(controller.getViewSnapshot().part2.speakNotes).toBe('Keyword A');

    // Refocus and transition denied -> pending (normal) -> not_found (missing device, actionable).
    scrollIntoViewSpy.mockClear();
    notes.focus();
    act(() => {
      controller.updateView('mic', { state: 'pending' });
    });
    expect(document.activeElement).toBe(notes);
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();

    act(() => {
      controller.updateView('mic', { state: 'not_found', lost: true });
    });
    expect(document.activeElement).not.toBe(notes);
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'nearest' });

    // Refocus and transition unknown-like granted -> prompt (ask permission, actionable).
    scrollIntoViewSpy.mockClear();
    act(() => {
      controller.updateView('mic', { state: 'granted', lost: false });
    });
    notes.focus();
    act(() => {
      controller.updateView('mic', { state: 'prompt' });
    });
    expect(document.activeElement).not.toBe(notes);
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
  });

  it('does NOT blur #p2b-notes or call scrollIntoView when examRoomMode is off', () => {
    const { controller, container } = renderShell('p2b', { examRoomMode: false });
    const notes = container.querySelector('#p2b-notes') as HTMLTextAreaElement;
    notes.focus();
    expect(document.activeElement).toBe(notes);

    act(() => {
      controller.updateView('part2', { prepTimer: '0:00' });
      controller.updateView('mic', { state: 'denied' });
    });

    expect(document.activeElement).toBe(notes);
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });
});
