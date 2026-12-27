// D-242 / READING-HIGHLIGHT-KEEP-1: RTL behavioral tests for persistent Reading highlights
// across passage switches, F5 reload, single-span Clear, stale markdown html, and submission cleanup.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import {
  readingHighlightScopeKey,
  readingHighlightStorageKey,
  scopeTextLength,
} from '@/lib/reading-highlight-model.mjs';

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

function collapseCaretInside(root: HTMLElement, phrase: string, offsetInPhrase = 2) {
  const textNode = findTextNodeContaining(root, phrase);
  const start = textNode.nodeValue!.indexOf(phrase) + offsetInPhrase;
  const range = document.createRange();
  range.setStart(textNode, start);
  range.collapse(true);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  return range;
}

function renderedPassageLength(partNum: number, title: string, htmlBody: string): number {
  const probe = document.createElement('div');
  probe.innerHTML = `<p class="exam-passage__part">Reading Passage ${partNum}</p><h1 class="exam-passage__title">${title}</h1><div class="reading-next-passage-body">${htmlBody}</div>`;
  return scopeTextLength(probe);
}

function activeHighlightTexts(): string[] {
  const hl = highlightMap.get('reading-highlight');
  return hl ? hl.ranges.map((r) => r.toString()) : [];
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
    __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: [] },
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

describe('ReadingExamSession — persistent highlights (D-242 / READING-HIGHLIGHT-KEEP-1)', () => {
  it('keeps passage & question highlights across Passage 1 -> Passage 2 -> Passage 1 and F5 reload, and Clear removes only one span', async () => {
    installApi();
    const first = render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));

    // Wait for rendered HTML (<em>beta</em>) to be mounted inside Passage 1.
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());
    const main = document.querySelector('main.exam-split') as HTMLElement;
    const passageEl = document.querySelector('section.exam-passage') as HTMLElement;
    const questionEl = document.querySelector('#exam-questions') as HTMLElement;

    // 1. Highlight two separate phrases in Passage 1 and one in Questions of Passage 1.
    selectPhrase(passageEl, 'Alpha');
    fireEvent.mouseUp(main, { clientX: 80, clientY: 120 });
    fireEvent.click(await screen.findByRole('button', { name: 'Highlight' }));

    selectPhrase(passageEl, 'delta');
    fireEvent.mouseUp(main, { clientX: 110, clientY: 120 });
    fireEvent.click(await screen.findByRole('button', { name: 'Highlight' }));

    selectPhrase(questionEl, 'alpha');
    fireEvent.mouseUp(main, { clientX: 300, clientY: 120 });
    fireEvent.click(await screen.findByRole('button', { name: 'Highlight' }));

    await waitFor(() => expect(activeHighlightTexts()).toEqual(['Alpha', 'delta', 'alpha']));

    // Verify sessionStorage stores ONLY offsets & lengths (never passage text).
    const rawStored = sessionStorage.getItem(readingHighlightStorageKey('attempt-hl-1'))!;
    expect(rawStored).toBeTruthy();
    expect(rawStored).not.toContain('Alpha');
    expect(rawStored).not.toContain('delta');

    // 2. Switch to Passage 2 -> Passage 1 ranges clear from CSS.highlights while stored safely.
    fireEvent.click(screen.getByRole('button', { name: /Part 2/i }));
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body')?.textContent).toContain('Second passage'));
    expect(activeHighlightTexts()).toEqual([]);

    // 3. Switch back to Passage 1 -> all 3 highlights return intact!
    fireEvent.click(screen.getByRole('button', { name: /Part 1/i }));
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['Alpha', 'delta', 'alpha']));

    // 4. Click inside 'Alpha' (collapsed anchorNode/anchorOffset) -> Clear removes ONLY 'Alpha', keeping 'delta' & 'alpha'.
    collapseCaretInside(passageEl, 'Alpha', 2);
    fireEvent.mouseUp(main, { clientX: 85, clientY: 120 });
    fireEvent.click(await screen.findByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['delta', 'alpha']));

    // 5. Simulate F5 reload -> remount restores remaining highlights from sessionStorage.
    first.unmount();
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['delta', 'alpha']));
  });

  it('supports single-span Clear in Exam Room layout and ignores cross-scope selections', async () => {
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading'] },
    });
    installApi();
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Reading passage');
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());

    const passagePane = document.querySelector('.reading-room-palette') as HTMLElement;
    const questionPane = document.querySelector('#exam-questions') as HTMLElement;

    // Cross-scope selection spanning passage -> questions is ignored (no toolbar opened).
    const crossRange = document.createRange();
    crossRange.setStart(findTextNodeContaining(passagePane, 'Alpha'), 0);
    crossRange.setEnd(findTextNodeContaining(questionPane, 'Question one'), 8);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(crossRange);
    fireEvent.mouseUp(passagePane, { clientX: 100, clientY: 100 });
    expect(screen.queryByRole('toolbar', { name: 'Selected text tools' })).toBeNull();

    // Two highlights inside room passage -> Clear removes only the clicked one.
    selectPhrase(passagePane, 'Alpha');
    fireEvent.mouseUp(passagePane, { clientX: 80, clientY: 120 });
    fireEvent.click(await screen.findByRole('button', { name: 'Highlight' }));

    selectPhrase(passagePane, 'epsilon');
    fireEvent.mouseUp(passagePane, { clientX: 140, clientY: 120 });
    fireEvent.click(await screen.findByRole('button', { name: 'Highlight' }));
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['Alpha', 'epsilon']));

    collapseCaretInside(passagePane, 'epsilon', 3);
    fireEvent.mouseUp(passagePane, { clientX: 145, clientY: 120 });
    fireEvent.click(await screen.findByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['Alpha']));
  });

  it('never rebuilds highlights against stale previous-passage html or empty html while markdown renders asynchronously', async () => {
    let resolveNextReady: ((ok: boolean) => void) | null = null;
    let mdCalls = 0;
    globalReadyCtrl.waitFn = (_check?: unknown, label?: string) => {
      if (String(label || '').includes('renderMarkdown')) {
        mdCalls += 1;
        if (mdCalls >= 2) {
          return new Promise<boolean>((resolve) => {
            resolveNextReady = resolve;
          });
        }
      }
      return Promise.resolve(true);
    };

    // Pre-seed Passage 2 highlight matching its rendered DOM text length.
    const probe = document.createElement('div');
    probe.innerHTML = `<p class="exam-passage__part">Reading Passage 2</p><h1 class="exam-passage__title">Second Passage</h1><div class="reading-next-passage-body"><p>Second passage text with unique words.</p></div>`;
    const p2Len = scopeTextLength(probe);
    const uniqueIdx = probe.textContent!.indexOf('unique');
    sessionStorage.setItem(
      readingHighlightStorageKey('attempt-hl-1'),
      JSON.stringify({
        v: 1,
        scopes: {
          [readingHighlightScopeKey('p', 'pass-2')]: {
            len: p2Len,
            spans: [[uniqueIdx, uniqueIdx + 'unique'.length]],
          },
        },
      }),
    );

    installApi();
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());

    // Switch to Passage 2 while renderMarkdown is still pending (html === '').
    fireEvent.click(screen.getByRole('button', { name: /Part 2/i }));
    await waitFor(() => expect(document.querySelector('.exam-passage__title')?.textContent).toBe('Second Passage'));

    // While html is empty, highlights MUST NOT be painted yet AND selection menu MUST NOT open.
    expect(activeHighlightTexts()).toEqual([]);
    const main = document.querySelector('main.exam-split') as HTMLElement;
    const passageEl = document.querySelector('section.exam-passage') as HTMLElement;
    selectPhrase(passageEl, 'unique');
    fireEvent.mouseUp(main, { clientX: 80, clientY: 120 });
    expect(screen.queryByRole('toolbar', { name: 'Selected text tools' })).toBeNull();

    // Now let Passage 2's markdown finish rendering -> persisted highlight paints accurately!
    await act(async () => {
      resolveNextReady?.(true);
      await Promise.resolve();
    });
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['unique']));
  });

  it('clears sessionStorage key on automatic submit when time expires', async () => {
    const key = readingHighlightStorageKey('attempt-hl-1');
    const p1Len = renderedPassageLength(1, 'First Passage', '<p>Alpha <em>beta</em> gamma delta epsilon.</p>');
    sessionStorage.setItem(key, JSON.stringify({ v: 1, scopes: { 'p:pass-1': { len: p1Len, spans: [[0, 5]] } } }));
    installApi({
      attempt: makeAttempt({
        // 1 second remaining so auto-submit fires right after resuming.
        started_at: new Date(Date.now() - (60 * 60_000 - 1_000)).toISOString(),
      }),
    });

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    await screen.findByText('First Passage');

    await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull(), { timeout: 3_000 });
    expect(activeHighlightTexts()).toEqual([]);
  });

  it('clears sessionStorage key when mockEmbed finishes mock-flush', async () => {
    window.history.replaceState(null, '', '/reading/exam/session?test_id=test-hl-1&mock_embed=1');
    const key = readingHighlightStorageKey('attempt-hl-1');
    const p1Len = renderedPassageLength(1, 'First Passage', '<p>Alpha <em>beta</em> gamma delta epsilon.</p>');
    sessionStorage.setItem(key, JSON.stringify({ v: 1, scopes: { 'p:pass-1': { len: p1Len, spans: [[0, 5]] } } }));
    installApi();

    render(<ReadingExamSession />);
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());
    expect(sessionStorage.getItem(key)).not.toBeNull();
    await waitFor(() => expect(activeHighlightTexts().length).toBeGreaterThan(0));

    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: window.parent,
        data: { type: 'mock-flush' },
      }));
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull());
    expect(activeHighlightTexts()).toEqual([]);
  });

  it('a mock-flush with `stay` saves the answers, keeps the highlights and leaves the paper open', async () => {
    window.history.replaceState(null, '', '/reading/exam/session?test_id=test-hl-1&mock_embed=1');
    const key = readingHighlightStorageKey('attempt-hl-1');
    const p1Len = renderedPassageLength(1, 'First Passage', '<p>Alpha <em>beta</em> gamma delta epsilon.</p>');
    sessionStorage.setItem(key, JSON.stringify({ v: 1, scopes: { 'p:pass-1': { len: p1Len, spans: [[0, 5]] } } }));
    const { patchWith } = installApi();
    document.body.inert = false;
    const flush = (data: object) => act(async () => {
      window.dispatchEvent(new MessageEvent('message', { origin: window.location.origin, source: window.parent, data }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const sent = () => patchWith.mock.calls.map((call: unknown[]) => JSON.stringify(call));
    try {
      render(<ReadingExamSession />);
      await waitFor(() => expect(activeHighlightTexts().length).toBeGreaterThan(0));
      const input = document.querySelector('#exam-questions input') as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'first answer' } });
      await flush({ type: 'mock-flush', stay: true });
      expect(sent().some((call) => call.includes('first answer'))).toBe(true);
      expect(document.body.inert).not.toBe(true);
      expect(sessionStorage.getItem(key)).not.toBeNull();
      expect(activeHighlightTexts().length).toBeGreaterThan(0);
      // The learner stays: the next answer is taken and saved.
      fireEvent.change(input, { target: { value: 'second answer' } });
      expect(input.value).toBe('second answer');
      await waitFor(() => expect(sent().some((call) => call.includes('second answer'))).toBe(true), { timeout: 3_000 });
      // A submit or a collection: locked before the last save leaves, and no edit after it.
      const reply = patchWith.getMockImplementation()!;
      const lockedAtSave: boolean[] = [];
      patchWith.mockImplementation((...args: any[]) => { lockedAtSave.push(document.body.inert === true); return (reply as any)(...args); });
      fireEvent.change(input, { target: { value: 'third answer' } });
      await flush({ type: 'mock-flush' });
      expect(document.body.inert).toBe(true);
      expect(lockedAtSave).toEqual([true]);
      expect(sent().at(-1)).toContain('third answer');
      fireEvent.change(input, { target: { value: 'too late' } });
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(sent().some((call) => call.includes('too late'))).toBe(false);
    } finally {
      document.body.inert = false;
    }
  });

  it('keeps sessionStorage key when mockEmbed mock-flush still has unsaved answers', async () => {
    window.history.replaceState(null, '', '/reading/exam/session?test_id=test-hl-1&mock_embed=1');
    const key = readingHighlightStorageKey('attempt-hl-1');
    const p1Len = renderedPassageLength(1, 'First Passage', '<p>Alpha <em>beta</em> gamma delta epsilon.</p>');
    sessionStorage.setItem(key, JSON.stringify({ v: 1, scopes: { 'p:pass-1': { len: p1Len, spans: [[0, 5]] } } }));
    const { patchWith } = installApi();
    patchWith.mockRejectedValue(Object.assign(new Error('Validation error'), { status: 422 }));

    render(<ReadingExamSession />);
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());
    await waitFor(() => expect(activeHighlightTexts().length).toBeGreaterThan(0));

    // Enter an answer whose PATCH fails (terminal 422) so coordinator snapshot stays non-empty.
    const input = document.querySelector('#exam-questions input') as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { value: 'alpha answer' } });

    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: window.parent,
        data: { type: 'mock-flush' },
      }));
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(patchWith).toHaveBeenCalled());
    // Because unsaved > 0, the highlight store must NOT be cleared yet.
    expect(sessionStorage.getItem(key)).not.toBeNull();
  });

  it('clears previous attempt highlights when replaced by a new attempt (attempt-a -> attempt-b) without erasing attempt-b', async () => {
    const keyA = readingHighlightStorageKey('attempt-hl-1');
    const keyB = readingHighlightStorageKey('attempt-hl-2');
    const probe = document.createElement('div');
    probe.innerHTML =
      '<p class="exam-passage__part">Reading Passage 1</p><h1 class="exam-passage__title">First Passage</h1><div class="reading-next-passage-body"><p>Alpha <em>beta</em> gamma delta epsilon.</p></div>';
    const p1Len = scopeTextLength(probe);
    const gammaIdx = probe.textContent!.indexOf('gamma');

    sessionStorage.setItem(keyA, JSON.stringify({ v: 1, scopes: { 'p:pass-1': { len: p1Len, spans: [[0, 5]] } } }));
    sessionStorage.setItem(
      keyB,
      JSON.stringify({
        v: 1,
        scopes: {
          [readingHighlightScopeKey('p', 'pass-1')]: {
            len: p1Len,
            spans: [[gammaIdx, gammaIdx + 'gamma'.length]],
          },
        },
      }),
    );

    const test = makeTwoPassageTest();
    let activeAttempt = makeAttempt({ attempt_id: 'attempt-hl-1' });
    const getWith = vi.fn(async (url: string) => {
      if (url.includes('/boot')) return { test, in_progress: activeAttempt };
      return {};
    });
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.endsWith('/attempts')) {
        activeAttempt = makeAttempt({ attempt_id: 'attempt-hl-2' });
        return { attempt_id: 'attempt-hl-2' };
      }
      return { attempt_id: activeAttempt.attempt_id };
    });
    const patchWith = vi.fn(async (_url: string, body: { q_num: number }) => ({
      attempt_id: activeAttempt.attempt_id,
      q_num: body.q_num,
    }));
    Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith } });
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start a new attempt' }));

    await waitFor(() => expect(sessionStorage.getItem(keyA)).toBeNull());
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['gamma']));
    expect(sessionStorage.getItem(keyB)).not.toBeNull();
  });

  it('ignores corrupted sessionStorage data without error and drops mismatched-len scopes cleanly', async () => {
    const key = readingHighlightStorageKey('attempt-hl-1');
    sessionStorage.setItem(key, '<<<corrupted-json>>>');
    installApi();
    const first = render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());
    expect(activeHighlightTexts()).toEqual([]);
    first.unmount();

    // Now seed valid JSON with wrong `len` for pass-1 -> dropped cleanly on render, zero painted ranges.
    sessionStorage.setItem(
      key,
      JSON.stringify({ v: 1, scopes: { 'p:pass-1': { len: 9999, spans: [[0, 5]] } } }),
    );
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());
    await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull());
    expect(activeHighlightTexts()).toEqual([]);
  });

  it('keeps painted passage highlight and DOM text nodes intact across answer edits and timer ticks in both layouts', async () => {
    // 1. Classic layout
    installApi();
    const classic = render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());

    const classicMain = document.querySelector('main.exam-split') as HTMLElement;
    const classicPassage = document.querySelector('section.exam-passage') as HTMLElement;
    const classicTextNode = findTextNodeContaining(classicPassage, 'Alpha');
    selectPhrase(classicPassage, 'Alpha');
    fireEvent.mouseUp(classicMain, { clientX: 80, clientY: 120 });
    fireEvent.click(await screen.findByRole('button', { name: 'Highlight' }));
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['Alpha']));

    // Typing an answer AND waiting for a real timer tick (>1s) must NOT replace passage DOM nodes.
    const classicInput = document.querySelector('#exam-questions input') as HTMLInputElement;
    fireEvent.change(classicInput, { target: { value: 'typed answer' } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150));
    });
    expect(classicTextNode.isConnected).toBe(true);
    expect(activeHighlightTexts()).toEqual(['Alpha']);
    classic.unmount();

    // 2. Exam Room layout
    sessionStorage.clear();
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading'] },
    });
    installApi();
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Reading passage');
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());

    const roomPassage = document.querySelector('.reading-room-palette') as HTMLElement;
    const roomTextNode = findTextNodeContaining(roomPassage, 'Alpha');
    selectPhrase(roomPassage, 'Alpha');
    fireEvent.mouseUp(roomPassage, { clientX: 80, clientY: 120 });
    fireEvent.click(await screen.findByRole('button', { name: 'Highlight' }));
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['Alpha']));

    const roomInput = document.querySelector('#exam-questions input') as HTMLInputElement;
    fireEvent.change(roomInput, { target: { value: 'room answer' } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_150));
    });
    expect(roomTextNode.isConnected).toBe(true);
    expect(activeHighlightTexts()).toEqual(['Alpha']);
  });

  it('keeps question highlights intact when save status hints (Saving… / Not saved to the server.) mount and across Part 1 -> Part 2 -> Part 1', async () => {
    const key = readingHighlightStorageKey('attempt-hl-1');
    let rejectPatch: ((err: Error) => void) | null = null;
    const { patchWith } = installApi();
    patchWith.mockImplementation(() => new Promise((_resolve, reject) => {
      rejectPatch = reject;
    }));

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());

    const main = document.querySelector('main.exam-split') as HTMLElement;
    const questionEl = document.querySelector('#exam-questions') as HTMLElement;
    const initialQuestionLen = scopeTextLength(questionEl);

    selectPhrase(questionEl, 'alpha');
    fireEvent.mouseUp(main, { clientX: 300, clientY: 120 });
    fireEvent.click(await screen.findByRole('button', { name: 'Highlight' }));
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['alpha']));

    // Enter an answer -> mounts <small role="status" aria-live="polite">Saving…</small> while pending.
    const input = document.querySelector('#exam-questions input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'pending answer' } });
    await waitFor(() => expect(questionEl.textContent).toContain('Saving…'));
    expect(scopeTextLength(questionEl)).toBe(initialQuestionLen);

    // Switch Part 1 -> Part 2 -> Part 1 while save is still pending -> highlight survives!
    fireEvent.click(screen.getByRole('button', { name: /Part 2/i }));
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body')?.textContent).toContain('Second passage'));
    fireEvent.click(screen.getByRole('button', { name: /Part 1/i }));
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['alpha']));
    expect(sessionStorage.getItem(key)).not.toBeNull();

    // Fail the PATCH with terminal 422 -> mounts "Not saved to the server." -> len & highlight still intact!
    await waitFor(() => expect(rejectPatch).not.toBeNull());
    await act(async () => {
      rejectPatch?.(Object.assign(new Error('Validation error'), { status: 422 }));
      await Promise.resolve();
    });
    await waitFor(() => expect(document.querySelector('#exam-questions')?.textContent).toContain('Not saved to the server.'));
    expect(scopeTextLength(document.querySelector('#exam-questions') as HTMLElement)).toBe(initialQuestionLen);

    fireEvent.click(screen.getByRole('button', { name: /Part 2/i }));
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body')?.textContent).toContain('Second passage'));
    fireEvent.click(screen.getByRole('button', { name: /Part 1/i }));
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['alpha']));
    expect(sessionStorage.getItem(key)).not.toBeNull();
  });

  it('clears and blocks recreating reading-hl:{oldId} when Exam Room reloadFromServer finds the attempt closed, while ordinary F5 still restores', async () => {
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading'] },
    });
    const key = readingHighlightStorageKey('attempt-hl-1');
    const test = makeTwoPassageTest();
    let serverInProgress: ReturnType<typeof makeAttempt> | null = makeAttempt({ attempt_id: 'attempt-hl-1' });
    const getWith = vi.fn(async (url: string) => {
      if (url.includes('/boot')) return { test, in_progress: serverInProgress };
      return {};
    });
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return { attempt_id: 'attempt-hl-1' };
    });
    const patchWith = vi.fn(async (_url: string, body: { q_num: number }) => ({
      attempt_id: 'attempt-hl-1',
      q_num: body.q_num,
    }));
    Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith } });

    const first = render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Reading passage');
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());

    const passagePane = document.querySelector('.reading-room-palette') as HTMLElement;
    selectPhrase(passagePane, 'Alpha');
    fireEvent.mouseUp(passagePane, { clientX: 80, clientY: 120 });
    fireEvent.click(await screen.findByRole('button', { name: 'Highlight' }));
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['Alpha']));
    expect(sessionStorage.getItem(key)).not.toBeNull();

    // Ordinary F5 remount while attempt is still open on server preserves & restores highlight.
    first.unmount();
    const second = render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Reading passage');
    await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());
    await waitFor(() => expect(activeHighlightTexts()).toEqual(['Alpha']));

    // Simulate another tab taking the write token & submitting the attempt on server.
    const guardKey = Object.keys(localStorage).find((k) => k.includes('attempt-hl-1'));
    expect(guardKey).toBeTruthy();
    localStorage.setItem(guardKey!, 'other-tab-token');
    serverInProgress = null;

    // Wait for token-fallback poll (1s) to detect other tab and show "Use this tab".
    const useTabBtn = await screen.findByRole('button', { name: 'Use this tab' }, { timeout: 2_500 });
    fireEvent.click(useTabBtn);

    // reloadFromServer sees in_progress: null -> clears storage AND live highlights.
    await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull());
    await waitFor(() => expect(activeHighlightTexts()).toEqual([]));

    // Subsequent text selection + mouseUp MUST NOT open toolbar or recreate reading-hl:{oldId}.
    const stalePane = document.querySelector('.reading-room-palette') as HTMLElement;
    selectPhrase(stalePane, 'Alpha');
    fireEvent.mouseUp(stalePane, { clientX: 80, clientY: 120 });
    expect(screen.queryByRole('toolbar', { name: 'Selected text tools' })).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
    second.unmount();
  });

  it('clears and blocks recreating reading-hl:{oldId} when auto-submit retry sees state === not_in_progress with withheld /review', async () => {
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading'] },
    });
    const key = readingHighlightStorageKey('attempt-hl-1');
    const p1Len = renderedPassageLength(1, 'First Passage', '<p>Alpha <em>beta</em> gamma delta epsilon.</p>');
    sessionStorage.setItem(key, JSON.stringify({ v: 1, scopes: { 'p:pass-1': { len: p1Len, spans: [[0, 5]] } } }));

    const test = makeTwoPassageTest();
    let serverInProgress: ReturnType<typeof makeAttempt> | null = makeAttempt({
      attempt_id: 'attempt-hl-1',
      // 1s remaining so auto-submit fires immediately after entering Exam Room.
      started_at: new Date(Date.now() - (60 * 60_000 - 1_000)).toISOString(),
    });
    let submitCalled = false;
    const getWith = vi.fn(async (url: string) => {
      if (url.includes('/boot')) return { test, in_progress: serverInProgress };
      if (url.includes('/review')) {
        throw Object.assign(new Error('Forbidden'), { status: 403 });
      }
      return {};
    });
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.endsWith('/submit')) {
        submitCalled = true;
        // Server committed the submit, then reply was lost before reaching client.
        serverInProgress = null;
        throw new Error('Network connection lost');
      }
      return { attempt_id: 'attempt-hl-1' };
    });
    const patchWith = vi.fn(async (_url: string, body: { q_num: number }) => ({
      attempt_id: 'attempt-hl-1',
      q_num: body.q_num,
    }));
    Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith } });

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Reading passage');
    await waitFor(() => expect(submitCalled).toBe(true), { timeout: 3_000 });

    // Trigger retry immediately via online event -> /review returns 403, /boot returns in_progress: null.
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });

    await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull(), { timeout: 3_000 });
    await waitFor(() => expect(activeHighlightTexts()).toEqual([]));

    const stalePane = document.querySelector('.reading-room-palette') as HTMLElement | null;
    expect(stalePane).toBeTruthy();
    selectPhrase(stalePane!, 'Alpha');
    fireEvent.mouseUp(stalePane!, { clientX: 80, clientY: 120 });
    expect(screen.queryByRole('toolbar', { name: 'Selected text tools' })).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it('clears and blocks recreating reading-hl:{oldId} after post-grace 422 in submitRoom for both not_in_progress and deadlinePassed branches', async () => {
    const key = readingHighlightStorageKey('attempt-hl-1');
    const p1Len = renderedPassageLength(1, 'First Passage', '<p>Alpha <em>beta</em> gamma delta epsilon.</p>');

    for (const branch of ['not_in_progress', 'deadline_passed'] as const) {
      cleanup();
      sessionStorage.clear();
      localStorage.clear();
      highlightMap = new Map();
      Object.assign(globalThis, { CSS: { highlights: highlightMap } });
      Object.assign(window, {
        __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading'] },
      });
      sessionStorage.setItem(key, JSON.stringify({ v: 1, scopes: { 'p:pass-1': { len: p1Len, spans: [[0, 5]] } } }));

      const test = makeTwoPassageTest();
      const baseAttempt = makeAttempt({
        attempt_id: 'attempt-hl-1',
        // Past 60m + 5m grace so pastGrace() is true when 422 returns.
        started_at: new Date(Date.now() - 66 * 60_000).toISOString(),
      });
      let submitTried = false;
      const getWith = vi.fn(async (url: string) => {
        if (url.includes('/boot')) {
          if (!submitTried) return { test, in_progress: baseAttempt };
          return branch === 'not_in_progress'
            ? { test, in_progress: null }
            : { test, in_progress: { ...baseAttempt, submit_deadline_passed: true } };
        }
        if (url.includes('/review')) {
          throw Object.assign(new Error('Forbidden'), { status: 403 });
        }
        return {};
      });
      const postWith = vi.fn(async (url: string) => {
        if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        if (url.endsWith('/submit')) {
          submitTried = true;
          throw Object.assign(new Error('Past deadline'), { status: 422 });
        }
        return { attempt_id: 'attempt-hl-1' };
      });
      const patchWith = vi.fn(async (_url: string, body: { q_num: number }) => ({
        attempt_id: 'attempt-hl-1',
        q_num: body.q_num,
      }));
      Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith } });

      render(<ReadingExamSession />);
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
      await screen.findByLabelText('Reading passage');
      await waitFor(() => expect(submitTried).toBe(true), { timeout: 3_000 });

      await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull(), { timeout: 3_000 });
      await waitFor(() => expect(activeHighlightTexts()).toEqual([]));

      // Subsequent selection below OutcomePanel MUST NOT open toolbar or recreate storage.
      const stalePane = document.querySelector('.reading-room-palette') as HTMLElement | null;
      expect(stalePane).toBeTruthy();
      selectPhrase(stalePane!, 'Alpha');
      fireEvent.mouseUp(stalePane!, { clientX: 80, clientY: 120 });
      expect(screen.queryByRole('toolbar', { name: 'Selected text tools' })).toBeNull();
      expect(sessionStorage.getItem(key)).toBeNull();
    }
  });

  it('rebuilds Exam Room passage & question highlights when viewport crosses SplitPane 1280px <-> 850px breakpoint', async () => {
    const originalWidth = window.innerWidth;
    const setViewportWidth = (width: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
      window.dispatchEvent(new Event('resize'));
    };

    try {
      setViewportWidth(1280);
      Object.assign(window, {
        __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading'] },
      });
      installApi();
      render(<ReadingExamSession />);
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
      await screen.findByRole('separator');
      await waitFor(() => expect(document.querySelector('.reading-next-passage-body em')).not.toBeNull());

      const passagePane = document.querySelector('.reading-room-palette') as HTMLElement;
      const questionPane = document.querySelector('#exam-questions') as HTMLElement;
      selectPhrase(passagePane, 'Alpha');
      fireEvent.mouseUp(passagePane, { clientX: 80, clientY: 120 });
      fireEvent.click(await screen.findByRole('button', { name: 'Highlight' }));

      selectPhrase(questionPane, 'alpha');
      fireEvent.mouseUp(questionPane, { clientX: 300, clientY: 120 });
      fireEvent.click(await screen.findByRole('button', { name: 'Highlight' }));

      await waitFor(() => expect(activeHighlightTexts()).toEqual(['Alpha', 'alpha']));
      const key = readingHighlightStorageKey('attempt-hl-1');
      const storedBefore = sessionStorage.getItem(key);
      expect(storedBefore).toBeTruthy();

      // Shrink across 900px breakpoint (1280 -> 850): SplitPane remounts into tab layout.
      await act(async () => {
        setViewportWidth(850);
      });
      await screen.findByRole('tablist');
      await waitFor(() => {
        const hl = highlightMap.get('reading-highlight');
        expect(hl?.ranges.map((r) => r.toString())).toEqual(['Alpha', 'alpha']);
        expect(hl?.ranges.every((r) => r.startContainer.isConnected && r.endContainer.isConnected)).toBe(true);
      });
      expect(sessionStorage.getItem(key)).toBe(storedBefore);

      // Grow back across 900px breakpoint (850 -> 1280): SplitPane remounts back into split layout.
      await act(async () => {
        setViewportWidth(1280);
      });
      await screen.findByRole('separator');
      await waitFor(() => {
        const hl = highlightMap.get('reading-highlight');
        expect(hl?.ranges.map((r) => r.toString())).toEqual(['Alpha', 'alpha']);
        expect(hl?.ranges.every((r) => r.startContainer.isConnected && r.endContainer.isConnected)).toBe(true);
      });
      expect(sessionStorage.getItem(key)).toBe(storedBefore);
    } finally {
      setViewportWidth(originalWidth);
    }
  });
});
