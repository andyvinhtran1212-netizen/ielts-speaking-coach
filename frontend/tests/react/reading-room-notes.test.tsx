// READING-ROOM-NOTE-1: notes on the passage of the Reading exam room.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { readingHighlightStorageKey } from '@/lib/reading-highlight-model.mjs';
import { readNotesStore, readingNotesStorageKey } from '@/lib/reading-notes-model.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.com' } }),
}));

const globalReadyCtrl = vi.hoisted(() => ({
  waitFn: async (_check?: unknown, _label?: string) => true,
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: (check: unknown, label?: string) => globalReadyCtrl.waitFn(check, label),
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

class FakeHighlight {
  ranges: Range[];
  constructor(...ranges: Range[]) {
    this.ranges = ranges;
  }
}

let highlightMap: Map<string, FakeHighlight>;

function makeTwoPassageTest() {
  return {
    test_id: 'test-hl-1',
    title: 'Highlight Keep Test',
    time_limit_minutes: 60,
    total_questions: 2,
    passages: [
      {
        id: 'pass-1',
        passage_order: 1,
        title: 'First Passage',
        body_markdown: 'Alpha beta gamma delta epsilon.',
      },
      {
        id: 'pass-2',
        passage_order: 2,
        title: 'Second Passage',
        body_markdown: 'Second passage text with unique words.',
      },
    ],
    questions: [
      { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Question one about alpha.' },
      { q_num: 2, passage_order: 2, question_type: 'short_answer', prompt: 'Question two about second.' },
    ],
  };
}

function makeAttempt(extra: Record<string, unknown> = {}) {
  return {
    attempt_id: 'attempt-hl-1',
    started_at: new Date(Date.now() - 60_000).toISOString(),
    time_limit_minutes: 60,
    answers: [],
    renderer_affinity: 'next',
    ...extra,
  };
}

function installApi({
  test = makeTwoPassageTest(),
  attempt = makeAttempt(),
  onSubmit,
}: {
  test?: ReturnType<typeof makeTwoPassageTest>;
  attempt?: ReturnType<typeof makeAttempt>;
  onSubmit?: () => unknown;
} = {}) {
  const getWith = vi.fn(async (url: string) => {
    if (url.includes('/boot')) return { test, in_progress: attempt };
    return {};
  });
  const postWith = vi.fn(async (url: string) => {
    if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (url.endsWith('/submit')) {
      return onSubmit ? onSubmit() : { attempt_id: attempt.attempt_id, score: 1, max_score: 2, per_question: [] };
    }
    return { attempt_id: attempt.attempt_id };
  });
  const patchWith = vi.fn(async (_url: string, body: { q_num: number }) => ({
    attempt_id: attempt.attempt_id,
    q_num: body.q_num,
  }));
  Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith } });
  return { getWith, postWith, patchWith };
}

function findTextNodeContaining(root: HTMLElement, needle: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    if ((node.nodeValue || '').includes(needle)) return node as Text;
    node = walker.nextNode();
  }
  throw new Error(`Could not find text node containing "${needle}"`);
}

function selectPhrase(root: HTMLElement, phrase: string) {
  const textNode = findTextNodeContaining(root, phrase);
  const start = textNode.nodeValue!.indexOf(phrase);
  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, start + phrase.length);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  return range;
}

function activeHighlightTexts(): string[] {
  const hl = highlightMap.get('reading-highlight');
  return hl ? hl.ranges.map((r) => r.toString()) : [];
}

function notedTexts(): string[] {
  return highlightMap.get('reading-note')?.ranges.map((r) => r.toString()) ?? [];
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  globalReadyCtrl.waitFn = async () => true;
  highlightMap = new Map();
  Object.assign(globalThis, { CSS: { highlights: highlightMap } });
  Object.assign(window, {
    Highlight: FakeHighlight,
    renderMarkdown: (md: string) => `<p>${md.replace(/beta/, '<em>beta</em>')}</p>`,
    __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading'] },
  });
  window.history.replaceState(null, '', '/reading/exam/session?test_id=test-hl-1');
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
});

const KEY = readingNotesStorageKey('attempt-hl-1');
const passage = () => document.querySelector('.reading-room-palette') as HTMLElement;
const examRoomOn = () => (window as any).__AVER_RUNTIME_CONFIG__.examRoomSurfaces.includes('reading');
const stored = () => Object.values(readNotesStore(sessionStorage, 'attempt-hl-1')).flat().map((note) => note.text);

async function openRoom(button = 'Continue') {
  const view = render(<ReadingExamSession />);
  if (button) fireEvent.click(await screen.findByRole('button', { name: button }));
  await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());
  // The room takes the write right a moment after it opens; until then notes are read-only.
  if (examRoomOn()) await waitFor(() => {
    selectPhrase(passage(), 'Alpha');
    fireEvent.mouseUp(passage(), { clientX: 80, clientY: 120 });
    expect(screen.queryByRole('button', { name: 'Note' })).not.toBeNull();
  });
  return view;
}

function choose(phrase: string, tool: string) {
  selectPhrase(passage(), phrase);
  fireEvent.mouseUp(passage(), { clientX: 80, clientY: 120 });
  fireEvent.click(screen.getByRole('button', { name: tool }));
}

function addNote(phrase: string, text: string) {
  choose(phrase, 'Note');
  fireEvent.change(screen.getByLabelText('Your note'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
}

describe('Reading exam room: notes on the passage (READING-ROOM-NOTE-1)', () => {
  it('adds, opens, edits and deletes a note, and keeps it over a reload', async () => {
    installApi();
    const first = await openRoom();
    addNote('gamma', 'link to question 3');
    expect(notedTexts()).toEqual(['gamma']);
    expect(screen.queryByText('link to question 3')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Note 1' }));
    fireEvent.click(screen.getByRole('button', { name: /^Edit note/ }));
    fireEvent.change(screen.getByLabelText('Your note'), { target: { value: 'link to question 4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Note 1' }));
    first.unmount();

    await openRoom();
    fireEvent.click(await screen.findByRole('button', { name: 'Note 1' }));
    expect(screen.getByText('link to question 4')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Delete note/ }));
    expect(screen.queryByRole('button', { name: 'Note 1' })).toBeNull();
    expect(notedTexts()).toEqual([]);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it('numbers notes in the order of the text and shows a passage only its own', async () => {
    installApi();
    await openRoom();
    addNote('delta', 'second');
    addNote('Alpha', 'first');
    fireEvent.click(screen.getByRole('button', { name: 'Note 1' }));
    expect(screen.getByText('first')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Passage 2/ }));
    await waitFor(() => expect(passage().textContent).toContain('Second passage text'));
    expect(screen.queryByRole('button', { name: /^Note \d/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Passage 1/ }));
    expect(await screen.findByRole('button', { name: 'Note 2' })).toBeTruthy();
    expect(notedTexts()).toEqual(['Alpha', 'delta']);
  });

  it('highlighting over a note, Clear and Clear all highlights leave the note alone', async () => {
    installApi();
    await openRoom();
    addNote('gamma', 'keep me');
    choose('gamma delta', 'Highlight');
    choose('gamma', 'Clear');
    expect(activeHighlightTexts()).toEqual([]);
    choose('gamma delta', 'Highlight');
    choose('Alpha', 'Clear all highlights');
    expect(activeHighlightTexts()).toEqual([]);
    expect(notedTexts()).toEqual(['gamma']);
    expect(stored()).toEqual(['keep me']);
  });

  it('keeps words being typed when the passage changes or another place is noted', async () => {
    installApi();
    await openRoom();
    choose('Alpha', 'Note');
    fireEvent.change(screen.getByLabelText('Your note'), { target: { value: 'half a thought' } });
    choose('delta', 'Note');
    expect((screen.getByLabelText('Your note') as HTMLTextAreaElement).value).toBe('');
    fireEvent.change(screen.getByLabelText('Your note'), { target: { value: 'another' } });
    fireEvent.click(screen.getByRole('button', { name: /Passage 2/ }));
    await waitFor(() => expect(stored()).toEqual(['half a thought', 'another']));
  });

  it('keeps words being typed when the page goes away, once, and Cancel still takes them back', async () => {
    installApi();
    await openRoom();
    const typing = () => screen.getByLabelText('Your note') as HTMLTextAreaElement;
    choose('gamma', 'Note');
    fireEvent.change(typing(), { target: { value: 'draft' } });
    fireEvent(window, new Event('pagehide'));
    expect(stored()).toEqual(['draft']);
    // The page comes back from the back/forward cache with the box still open.
    expect(typing().value).toBe('draft');
    fireEvent.change(typing(), { target: { value: 'draft, longer' } });
    fireEvent(window, new Event('pagehide'));
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
    expect(stored()).toEqual(['draft, longer']);

    // A saved note that was being changed goes back to its saved words.
    fireEvent.click(screen.getByRole('button', { name: 'Note 1' }));
    fireEvent.click(screen.getByRole('button', { name: /^Edit note/ }));
    fireEvent.change(typing(), { target: { value: 'changed' } });
    fireEvent(window, new Event('pagehide'));
    expect(stored()).toEqual(['changed']);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(stored()).toEqual(['draft, longer']);

    // A new note is left out again. A phone may only say that the page is hidden.
    choose('Alpha', 'Note');
    fireEvent.change(typing(), { target: { value: 'never mind' } });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    visibility.mockRestore();
    expect(stored()).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(stored()).toEqual(['draft, longer']);
  });

  it('a note deleted from the margin while its box is open stays deleted', async () => {
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe() { this.callback(); }
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
    try {
      installApi();
      await openRoom();
      addNote('gamma', 'first words');
      addNote('delta', 'other note');
      fireEvent.click(screen.getByRole('button', { name: 'Edit note: first words' }));
      fireEvent.change(screen.getByLabelText('Your note'), { target: { value: 'changed words' } });
      fireEvent.click(screen.getByRole('button', { name: 'Delete note: first words' }));
      expect(screen.queryByLabelText('Your note')).toBeNull();
      fireEvent(window, new Event('pagehide'));
      expect(stored()).toEqual(['other note']);

      // Deleting another note leaves the open box and its words alone.
      choose('Alpha', 'Note');
      fireEvent.change(screen.getByLabelText('Your note'), { target: { value: 'still typing' } });
      fireEvent.click(screen.getByRole('button', { name: 'Delete note: other note' }));
      expect((screen.getByLabelText('Your note') as HTMLTextAreaElement).value).toBe('still typing');
      fireEvent.click(screen.getByRole('button', { name: /Passage 2/ }));
      await waitFor(() => expect(stored()).toEqual(['still typing']));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('Escape closes an open note and gives the focus back, and never drops typed words', async () => {
    installApi();
    await openRoom();
    addNote('gamma', 'see line 4');
    const number = screen.getByRole('button', { name: 'Note 1' });
    fireEvent.keyDown(number, { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('button', { name: /^Edit note/ }), { key: 'Escape' });
    expect(screen.queryByText('see line 4')).toBeNull();
    expect(document.activeElement).toBe(number);
    choose('Alpha', 'Note');
    const field = screen.getByLabelText('Your note');
    fireEvent.change(field, { target: { value: 'typed' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect((screen.getByLabelText('Your note') as HTMLTextAreaElement).value).toBe('typed');
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByLabelText('Your note')).toBeNull();
  });

  it('shows a note as plain text', async () => {
    installApi();
    await openRoom();
    addNote('gamma', '<img src=x onerror=alert(1)> **b**');
    fireEvent.click(screen.getByRole('button', { name: 'Note 1' }));
    expect(screen.getByText('<img src=x onerror=alert(1)> **b**')).toBeTruthy();
    expect(document.querySelector('aside img')).toBeNull();
  });

  it('keeps a note whose passage has changed at the end of the passage, without a number', async () => {
    sessionStorage.setItem(KEY, JSON.stringify({ v: 1, scopes: { 'p:pass-1': [{ id: 'a', start: 1, end: 4, len: 9000, text: 'old words' }] } }));
    installApi();
    await openRoom();
    expect(await screen.findByText('old words')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Note 1' })).toBeNull();
    expect(notedTexts()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: /^Edit note/ }));
    fireEvent.change(screen.getByLabelText('Your note'), { target: { value: 'old words, still mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
    expect(stored()).toEqual(['old words, still mine']);
  });

  it('offers Note without the CSS Highlight API, and no highlight button', async () => {
    Object.assign(globalThis, { CSS: {} });
    installApi();
    await openRoom();
    addNote('gamma', 'old Safari');
    expect(screen.getByRole('button', { name: 'Note 1' })).toBeTruthy();
    selectPhrase(passage(), 'Alpha');
    fireEvent.mouseUp(passage(), { clientX: 80, clientY: 120 });
    expect(screen.getByRole('button', { name: 'Note' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Highlight|Clear/ })).toBeNull();
  });

  it('opens the bar for a finger selection once it rests, and only for a finger', async () => {
    installApi();
    await openRoom();
    vi.useFakeTimers();
    const point = (pointerType: string) => {
      const event = new Event('pointerdown', { bubbles: true });
      Object.assign(event, { pointerType });
      document.body.dispatchEvent(event);
    };
    const settle = () => act(() => { document.dispatchEvent(new Event('selectionchange')); vi.advanceTimersByTime(249); });
    point('mouse');
    selectPhrase(passage(), 'gamma');
    fireEvent.mouseUp(document.querySelector('#exam-questions') as HTMLElement); // closes the bar
    settle();
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.queryByRole('toolbar', { name: 'Selected text tools' })).toBeNull();
    point('touch');
    settle();
    settle();
    expect(screen.queryByRole('toolbar', { name: 'Selected text tools' })).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole('button', { name: 'Note' })).toBeTruthy();
  });

  it('offers no Note in the question column', async () => {
    installApi();
    await openRoom();
    const questions = document.querySelector('#exam-questions') as HTMLElement;
    selectPhrase(questions, 'alpha');
    fireEvent.mouseUp(questions, { clientX: 80, clientY: 120 });
    expect(screen.getByRole('button', { name: 'Highlight' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Note' })).toBeNull();
  });

  it('offers no Note in the old player', async () => {
    Object.assign(window, { __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: [] } });
    installApi();
    await openRoom('Resume test');
    selectPhrase(document.querySelector('section.exam-passage') as HTMLElement, 'gamma');
    fireEvent.mouseUp(document.querySelector('main.exam-split') as HTMLElement, { clientX: 80, clientY: 120 });
    expect(screen.getByRole('button', { name: 'Highlight' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Note' })).toBeNull();
  });

  it('does not show the notes of another attempt', async () => {
    sessionStorage.setItem(readingNotesStorageKey('attempt-other'), JSON.stringify({ v: 1, scopes: { 'p:pass-1': [{ id: 'a', start: 1, end: 4, len: 9000, text: 'not yours' }] } }));
    installApi();
    await openRoom();
    expect(screen.queryByText('not yours')).toBeNull();
    addNote('gamma', 'mine');
    expect(stored()).toEqual(['mine']);
  });

  it('a submitted test leaves no note and no highlight, not even the words being typed', async () => {
    installApi();
    await openRoom();
    addNote('gamma', 'saved note');
    choose('Alpha', 'Highlight');
    choose('delta', 'Note');
    fireEvent.change(screen.getByLabelText('Your note'), { target: { value: 'typing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    const box = await waitFor(() => {
      const dialog = document.querySelector('dialog[open]') as HTMLElement;
      expect(dialog).not.toBeNull();
      return dialog;
    });
    fireEvent.click([...box.querySelectorAll('button')].find((button) => /^Submit/.test(button.textContent || ''))!);
    await waitFor(() => expect(sessionStorage.getItem(KEY)).toBeNull());
    expect(sessionStorage.getItem(readingHighlightStorageKey('attempt-hl-1'))).toBeNull();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it('time up while typing keeps the words, and notes can still be opened but not changed', async () => {
    installApi({
      attempt: makeAttempt({ started_at: new Date(Date.now() - (60 * 60_000 - 3_000)).toISOString() }),
      onSubmit: () => { throw Object.assign(new Error('down'), { status: 503 }); },
    });
    await openRoom();
    choose('gamma', 'Note');
    fireEvent.change(screen.getByLabelText('Your note'), { target: { value: 'nearly done' } });
    await waitFor(() => expect(screen.queryByLabelText('Your note')).toBeNull(), { timeout: 5_000 });
    await waitFor(() => expect(stored()).toEqual(['nearly done']));
    fireEvent.click(await screen.findByRole('button', { name: 'Note 1' }));
    expect(screen.getByText('nearly done')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^(Edit|Delete) note/ })).toBeNull();
  }, 15_000);

  it('admin preview takes notes but stores none', async () => {
    window.history.replaceState(null, '', '/reading/exam/session?test_id=test-hl-1&admin_preview=1');
    const { getWith } = installApi();
    const test = makeTwoPassageTest();
    getWith.mockResolvedValue({ ...test, test, in_progress: null } as never);
    Object.assign((window as any).api, { get: vi.fn(async () => ({ ...test, test })) });
    render(<ReadingExamSession />);
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());
    addNote('gamma', 'preview note');
    expect(screen.getByRole('button', { name: 'Note 1' })).toBeTruthy();
    expect(Object.keys(sessionStorage).filter((key) => key.startsWith('reading-notes:'))).toEqual([]);
  });
});
