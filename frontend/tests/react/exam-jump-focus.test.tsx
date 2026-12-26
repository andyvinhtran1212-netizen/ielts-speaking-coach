import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

// LR-JUMP-FOCUS-1 (item 458): in the ordinary Listening and Reading players a question
// number, Next or Previous puts the cursor in that question's answer field.

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const OPTIONS = ['A', 'B', 'C'].map((value) => ({ value, label: value, text: `Option ${value}` }));

function listeningPaper() {
  const gap = (q: number) => ({ id: `gap-${q}`, exercise_type: 'dictation_gap_fill', payload: { questions: [{ q_num: q, prompt: `Prompt ${q}` }] } });
  return {
    id: 'paper-a', title: 'Jump Test', test_type: 'full', audio_url: 'https://fixture.test/audio.wav', audio_duration_seconds: 1800,
    cue_points: [{ type: 'section_start', section_num: 1, timestamp_seconds: 0 }, { type: 'section_start', section_num: 2, timestamp_seconds: 600 }],
    sections: [
      { section_num: 1, title: 'Part 1', exercises: [
        gap(1),
        { id: 'mcq', exercise_type: 'mcq_3option', payload: { template_kind: 'mcq_3option', questions: [{ q_num: 2, prompt: 'Pick one', options: OPTIONS }] } },
        gap(20),
        { id: 'multi', exercise_type: 'mcq_multi', payload: { template_kind: 'mcq_multi', questions: [{ q_num: 21 }, { q_num: 22 }], metadata: { match_options: OPTIONS, choose: 2 } } },
        gap(23),
      ] },
      { section_num: 2, title: 'Part 2', exercises: [gap(24)] },
    ],
  };
}

function readingPaper() {
  const two = 'Which TWO claims does the writer make?';
  return {
    test_id: 'reading-a', title: 'Jump Test', time_limit_minutes: 60, total_questions: 7,
    passages: [1, 2].map((n) => ({ id: `p-${n}`, passage_order: n, title: `Passage ${n}`, body_markdown: `Text ${n}.` })),
    questions: [
      { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Prompt 1' },
      { q_num: 2, passage_order: 1, question_type: 'mcq_single', prompt: 'Pick one', payload: { options: OPTIONS } },
      { q_num: 20, passage_order: 1, question_type: 'short_answer', prompt: 'Prompt 20' },
      { q_num: 21, passage_order: 1, question_type: 'mcq_single', prompt: two, payload: { options: OPTIONS } },
      { q_num: 22, passage_order: 1, question_type: 'mcq_single', prompt: two, payload: { options: OPTIONS } },
      { q_num: 23, passage_order: 1, question_type: 'short_answer', prompt: 'Prompt 23' },
      { q_num: 24, passage_order: 2, question_type: 'short_answer', prompt: 'Prompt 24' },
    ],
  };
}

let answers: Array<{ q_num: number; user_answer: string }>;
let finePointer: boolean;
let patchWith: ReturnType<typeof vi.fn>;
let container: HTMLElement;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = function () { this.setAttribute('open', ''); };
  proto.close = function () { this.removeAttribute('open'); };
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  answers = [];
  finePointer = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'staging', examRoomSurfaces: [] });
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(pointer: fine)' ? finePointer : false, media: query,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }));
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('renderMarkdown', (source: string) => `<p>${source}</p>`);
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
  const attempt = () => ({
    attempt_id: 'attempt-a', started_at: new Date(Date.now() - 60_000).toISOString(), server_now: new Date().toISOString(),
    time_limit_minutes: 60, answers, renderer_affinity: 'next',
  });
  const read = async (path: string) => {
    if (path.endsWith('/review-flags')) return { attempt_id: 'attempt-a', protocol: 'question-cas-v1', review_flags: [] };
    if (path.includes('/boot')) return { test: readingPaper(), in_progress: attempt() };
    if (path.includes('/attempts/in-progress')) return { attempt: attempt() };
    return listeningPaper();
  };
  patchWith = vi.fn(async () => ({ ok: true }));
  Object.defineProperty(window, 'api', { configurable: true, value: {
    get: vi.fn(read), getWith: vi.fn(read), post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      return { ok: true };
    }),
    patchWith, putWith: vi.fn(async () => ({ ok: true })),
  } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const palette = () => within(screen.getByRole('navigation', { name: 'Question palette' }));
const number = (q: number) => palette().getByRole('button', { name: new RegExp(`^Question ${q},`) });
const next = () => palette().getByRole('button', { name: /Next/ });
const previous = () => palette().getByRole('button', { name: /Previous/ });
const currentNumber = () => container.querySelector('[aria-label="Question palette"] [aria-current="step"]')?.textContent;
const frames = () => act(async () => {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => { requestAnimationFrame(resolve); });
});

/** A real browser focuses the button it activates; detail is 0 only for the keyboard. */
async function press(button: HTMLElement, how: 'keyboard' | 'mouse' | 'touch') {
  button.focus();
  const event = createEvent.click(button, { detail: how === 'keyboard' ? 0 : 1 });
  if (how !== 'keyboard') Object.defineProperty(event, 'pointerType', { value: how });
  fireEvent(button, event);
  await frames();
}

async function openListening() {
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  ({ container } = render(<ListeningTestSession />));
  fireEvent.click(await screen.findByRole('button', { name: /Resume/i }));
  const prompt = await screen.findByRole('dialog', { name: 'Check your headphones' });
  fireEvent.click(within(prompt).getByRole('button', { name: /Play/ }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}

async function openReading() {
  window.history.replaceState(null, '', '/reading/exam/session?test_id=reading-a');
  ({ container } = render(<ReadingExamSession />));
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByRole('navigation', { name: 'Question palette' });
}

describe.each([
  { skill: 'Listening', open: openListening, groupName: 'Question 2' },
  { skill: 'Reading', open: openReading, groupName: 'Answer 2' },
])('$skill: jumping to a question', ({ open, groupName }) => {
  const field = (q: number) => screen.getByRole('textbox', { name: `Answer ${q}` });
  const choices = () => within(screen.getByRole('radiogroup', { name: groupName })).getAllByRole('radio') as HTMLInputElement[];

  it('puts the cursor in a gap, from the mouse and from the keyboard', async () => {
    await open();
    await press(number(20), 'mouse');
    expect(document.activeElement).toBe(field(20));
    await press(number(1), 'keyboard');
    expect(document.activeElement).toBe(field(1));
    await press(number(23), 'mouse');
    await press(next(), 'mouse');
    expect(document.activeElement).toBe(field(24));
    await press(previous(), 'keyboard');
    expect(document.activeElement).toBe(field(23));
  });

  it('leaves the focus alone when a multiple-choice question is reached with the mouse', async () => {
    await open();
    await press(number(2), 'mouse');
    expect(document.activeElement).toBe(number(2));
    expect(currentNumber()).toBe('2');
  });

  it('reaches the first choice from the keyboard without answering or saving', async () => {
    await open();
    await press(number(2), 'keyboard');
    expect(document.activeElement).toBe(choices()[0]);
    expect(choices().some((choice) => choice.checked)).toBe(false);
    expect(patchWith).not.toHaveBeenCalled();
  });

  it('reaches the chosen answer when there is one', async () => {
    answers = [{ q_num: 2, user_answer: 'C' }];
    await open();
    await press(number(2), 'keyboard');
    expect(document.activeElement).toBe(choices()[2]);
    expect(patchWith).not.toHaveBeenCalled();
  });

  it('moves through a two-answer group without sticking, and marks the question it shows', async () => {
    await open();
    await press(number(21), 'keyboard');
    expect(currentNumber()).toBe('21');
    await press(next(), 'keyboard');
    expect(currentNumber()).toBe('22');
    expect((document.activeElement as HTMLInputElement).type).toBe('checkbox');
    await press(next(), 'keyboard');
    expect(currentNumber()).toBe('23');
    expect(document.activeElement).toBe(field(23));
  });

  it('does not open the phone keyboard', async () => {
    finePointer = false;
    await open();
    await press(number(20), 'mouse');
    expect(document.activeElement).toBe(number(20));
    finePointer = true;
    await press(number(1), 'touch');
    expect(document.activeElement).toBe(number(1));
  });

  it('only scrolls when a Part label is pressed', async () => {
    await open();
    const label = palette().getByRole('button', { name: /^Part 2/ });
    await press(label, 'keyboard');
    expect(currentNumber()).toBe('24');
    expect(document.activeElement).toBe(label);
  });
});

describe('Listening only', () => {
  it('marks 22 for review, not the first number of its group', async () => {
    await openListening();
    await press(number(21), 'keyboard');
    await press(next(), 'keyboard');
    const review = palette().getByRole('checkbox', { name: 'Review' });
    await waitFor(() => expect((review as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(review);
    await waitFor(() => expect(number(22).getAttribute('aria-label')).toMatch(/marked for review/));
    expect(number(21).getAttribute('aria-label')).not.toMatch(/marked for review/);
  });

  it('keeps the focus where it is when the recording moves to the next Part', async () => {
    await openListening();
    const volume = screen.getByRole('slider', { name: 'Volume' });
    volume.focus();
    const audio = container.querySelector('audio[src="https://fixture.test/audio.wav"]') as HTMLAudioElement;
    Object.defineProperty(audio, 'currentTime', { configurable: true, writable: true, value: 700 });
    fireEvent.timeUpdate(audio);
    await waitFor(() => expect(currentNumber()).toBe('24'));
    await frames();
    expect(document.activeElement).toBe(volume);
  });
});

describe('exam room', () => {
  it('still only scrolls: a number leaves the focus on the button', async () => {
    vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'staging', examRoomSurfaces: ['reading'] });
    window.history.replaceState(null, '', '/reading/exam/session?test_id=reading-a');
    ({ container } = render(<ReadingExamSession />));
    fireEvent.click(await screen.findByRole('button', { name: /Resume|Continue/i }));
    const button = await waitFor(() => {
      const found = screen.getAllByRole('button').find((el) => /^(Question )?20\b/.test(el.getAttribute('aria-label') || el.textContent || ''));
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(screen.queryByRole('navigation', { name: 'Question palette' })).toBeNull();
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    await press(button, 'keyboard');
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
  });
});
