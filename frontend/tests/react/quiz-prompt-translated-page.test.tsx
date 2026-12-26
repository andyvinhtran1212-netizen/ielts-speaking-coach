// Item 1173: while the browser translates the page, the question on screen is the one being graded.
// `translatePage` does what a page translator does: every text node is swapped for a <font> with new text.
// It ignores translate="no" on purpose, so these cases hold on the keys alone.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { QuizPlayer } from '@/app/(authed-quiz-player)/quiz/quiz-player';
import { VocabularyStudy } from '@/app/(authed-vocabulary-hub)/vocabulary/study/[sessionId]/study';
import { VocabStudyV2 } from '@/components/learner/vocabulary/vocab-study-v2';

const scope = vi.hoisted(() => ({ params: new URLSearchParams('bank=bank-1173') }));
vi.mock('client-only', () => ({}));
vi.mock('next/navigation', () => ({ useSearchParams: () => scope.params, usePathname: () => '/vocabulary/study/st-1', useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/auth-api', () => ({ getCurrentUser: async () => ({}) }));
vi.mock('@/components/vocabulary-audio-button', () => ({ VocabularyAudioButton: () => null }));

function translatePage(root: Element) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    if (!node.data.trim()) continue;
    const font = document.createElement('font');
    font.textContent = `«${node.data}»`;
    node.replaceWith(font);
  }
}
const plain = (node: Element | null) => (node?.textContent ?? '').replace(/[«»]/g, '').replace(/\u00a0/g, ' ').trim();
const text = (selector: string) => plain(document.querySelector(selector));

let errors: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});
beforeEach(() => { sessionStorage.clear(); localStorage.clear(); errors = vi.spyOn(console, 'error'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); delete (window as any).__AVER_RUNTIME_CONFIG__; delete (window as any).api; });

// Invented questions. The lines have a different number of pieces (bold words, gaps) from one question to the next.
type Q = { qid: string; item_key: string; input: string; skill: string; prompt: string; hint?: string; options?: string[]; answer?: number; accept?: string[] };
const CHOICE: Q[] = [
  { qid: 'q1', item_key: 'lamp', input: 'choice', skill: 'meaning', prompt: 'What is a lamp?', hint: 'Gives light', options: ['a light', 'a chair'], answer: 0 },
  { qid: 'q2', item_key: 'river', input: 'choice', skill: 'meaning', prompt: 'The **river** is ____ today.', hint: 'It has **water** in it', options: ['wide', 'wooden'], answer: 0 },
  { qid: 'q3', item_key: 'stone', input: 'choice', skill: 'meaning', prompt: 'What is a stone?', hint: 'Hard', options: ['a rock', 'a cloud'], answer: 0 },
];
const TYPED: Q[] = CHOICE.map(({ options: _options, answer: _answer, ...q }) => ({ ...q, input: 'text', accept: [q.item_key] }));

function startQuiz(room: boolean, questions: Q[]) {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: room ? ['drill'] : [] };
  vi.stubGlobal('location', { href: 'https://app.invalid/quiz?bank=bank-1173', assign: vi.fn(), replace: vi.fn(), pathname: '/quiz', search: '?bank=bank-1173' });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
  Object.assign(window, {
    getSupabase: () => ({ auth: { getSession: () => Promise.resolve({ data: { session: { access_token: 'synthetic-token', user: { id: 'learner-a' } } } }) } }),
    api: {
      base: 'https://synthetic.invalid',
      getWith: vi.fn(async (url: string) => (url.endsWith('/resume') ? [] : {
        bank: { id: 'bank-1173', title: 'Từ thử', skill_area: 'vocab', meta: { require_production_to_master: false } }, questions, word_cards: {},
      })),
      postWith: vi.fn(async (url: string) => (url === '/api/quiz/sessions' ? { session_id: 's-1', resume: [] } : { ok: true })),
      patchWith: vi.fn(async () => ({ id: 's-1', ended_by: 'completed' })),
    },
  });
  return render(<QuizPlayer />);
}

const article = () => document.querySelector('article')!;
const lines = () => {
  const prompt = article().querySelector('p[tabindex="-1"]');
  const rows = [...article().children].filter((node) => node.tagName === 'P' && !node.classList.contains('lr-telex-hint'));
  return { prompt: plain(prompt), rows: rows.map(plain) };
};
const drawn = (value: string) => value.replace(/\*\*/g, '').replace(/_{2,}/g, '   ');

describe.each([['practice room', true], ['plain player', false]] as const)('/quiz, %s', (_name, room) => {
  /** Which question is asked, read from the parts that always changed with it. */
  const asked = (questions: Q[]) => {
    const options = [...article().querySelectorAll('.qz-opt > span:first-child')].map(plain);
    return questions.find((q) => q.options?.every((option) => options.includes(option)));
  };
  const nextLabel = room ? 'Câu tiếp theo' : 'Tiếp →';
  const button = (name: string) => [...document.querySelectorAll('button')].find((node) => plain(node).includes(name))!;

  async function through(questions: Q[], translated: boolean, check: (q: Q) => void) {
    const seen: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      await waitFor(() => expect(asked(questions) && !seen.includes(asked(questions)!.qid)).toBe(true));
      const q = asked(questions)!;
      seen.push(q.qid);
      check(q);
      if (translated) translatePage(article());
      fireEvent.click(article().querySelectorAll('.qz-opt')[0]);
      await waitFor(() => expect(button(nextLabel)).toBeTruthy());
      if (translated) translatePage(article());
      if (i < 2) await act(async () => { fireEvent.click(button(nextLabel)); });
    }
    expect(seen.sort()).toEqual(['q1', 'q2', 'q3']);
  }

  it.each([['translated', true], ['not translated', false]] as const)('%s: each question shows its own prompt, hint and instruction, once', async (_label, translated) => {
    startQuiz(room, CHOICE);
    await waitFor(() => expect(article()).toBeTruthy());
    await through(CHOICE, translated, (q) => {
      const now = lines();
      expect(now.prompt).toBe(drawn(q.prompt));
      expect(now.rows).toHaveLength(3);
      expect(now.rows[0]).toBe(drawn(q.prompt));
      expect(now.rows[1]).toContain(drawn(q.hint!));
      expect(now.rows[2]).toBe(q.prompt.includes('____') ? 'Chọn từ/cụm đúng cho chỗ trống.' : 'Chọn đáp án đúng.');
    });
    expect(errors.mock.calls.filter((call: unknown[]) => /key|NotFoundError|not a child/i.test(String(call[0])))).toEqual([]);
  });

  it('marks the prompt and the options as not to be translated, and leaves the instruction translatable', async () => {
    startQuiz(room, CHOICE);
    await waitFor(() => expect(article()).toBeTruthy());
    expect(article().querySelector('p[tabindex="-1"]')!.closest('[translate="no"]')).not.toBeNull();
    for (const option of article().querySelectorAll('.qz-opt')) expect(option.closest('[translate="no"]')).not.toBeNull();
    const instruction = [...article().children].filter((node) => node.tagName === 'P').at(-1)!;
    expect(instruction.closest('[translate="no"]')).toBeNull();
  });

  it('a typed question: same input and same live region on the next one, focus in the input, the right answer not translatable', async () => {
    startQuiz(room, TYPED);
    const input = await screen.findByRole('textbox') as HTMLInputElement;
    const live = article().querySelector('[aria-live]');
    const first = lines().prompt;
    translatePage(article());
    fireEvent.change(input, { target: { value: 'zzz' } });
    fireEvent.click(button('Kiểm tra'));
    await waitFor(() => expect(button(nextLabel)).toBeTruthy());
    const answer = article().querySelector('.qz-feedback b')!;
    expect(answer.getAttribute('translate')).toBe('no');
    await act(async () => { fireEvent.click(button(nextLabel)); });
    await waitFor(() => expect(lines().prompt).not.toBe(first));
    expect(TYPED.map((q) => drawn(q.prompt))).toContain(lines().prompt);
    expect(screen.getByRole('textbox')).toBe(input);
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    expect(article().querySelector('[aria-live]')).toBe(live);
    if (room) expect(plain(live)).toBe('');
    expect(article().querySelector('.qz-feedback')).toBeNull();
  });

  it('a choice question: focus lands on the prompt that is on screen', async () => {
    startQuiz(room, CHOICE);
    await waitFor(() => expect(document.activeElement).toBe(article().querySelector('p[tabindex="-1"]')));
    fireEvent.click(article().querySelectorAll('.qz-opt')[0]);
    await waitFor(() => expect(button(nextLabel)).toBeTruthy());
    await act(async () => { fireEvent.click(button(nextLabel)); });
    await waitFor(() => expect(article().querySelector('.qz-feedback')).toBeNull());
    expect(document.activeElement).toBe(article().querySelector('p[tabindex="-1"]'));
  });
});

const WORDS = [
  { headword: 'lamp', pronunciation: '/læmp/', gloss_vi: 'cái đèn', example: 'The **lamp** is on.' },
  { headword: 'river', pronunciation: '/ˈrɪvə/', gloss_vi: 'con sông', example: 'A **river** runs here.' },
];
function startStudy(mode: 'learn' | 'test' | 'flashcards', Page: typeof VocabularyStudy | typeof VocabStudyV2) {
  const session: any = {
    id: 'st-1', set_id: 'set-1', title: 'Bộ thử', revision: 1, mode, answers: [], completed: false, correct: null,
    items: WORDS.map((word, i) => ({ card_id: `c${i}`, prompt: word.gloss_vi, card: mode === 'flashcards' ? { id: `c${i}`, ...word } : null })),
  };
  const post = vi.fn(async (_path: string, body: any) => {
    const index = session.answers.length;
    session.answers.push({ index, answer: body.answer ?? '', expected: WORDS[index].headword, correct: mode === 'flashcards' ? null : false, rating: body.rating ?? null });
    return structuredClone(session);
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(async () => structuredClone(session)), post, postWith: post } });
  return render(<Page sessionId="st-1" />);
}

describe.each([['old study page', VocabularyStudy], ['new study page', VocabStudyV2]] as const)('vocabulary study, %s', (_name, Page) => {
  const button = (name: string) => [...document.querySelectorAll('button')].find((node) => plain(node).includes(name))!;

  it('translated: the second question shows its own number and prompt, in the same input', async () => {
    const view = startStudy('learn', Page);
    const input = await screen.findByRole('textbox') as HTMLInputElement;
    expect(text('label')).toContain('1. cái đèn');
    translatePage(view.container);
    fireEvent.change(input, { target: { value: 'zzz' } });
    fireEvent.click(button('Kiểm tra và lưu'));
    await waitFor(() => expect(button('Câu tiếp theo')).toBeTruthy());
    fireEvent.click(button('Câu tiếp theo'));
    await waitFor(() => expect(text('label')).toContain('2. con sông'));
    expect(text('label')).not.toContain('cái đèn');
    expect(screen.getByRole('textbox')).toBe(input);
    expect(input.value).toBe('');
  });

  it.each(['learn', 'test'] as const)('%s: every prompt is marked as not to be translated', async (mode) => {
    startStudy(mode, Page);
    expect(await screen.findAllByRole('textbox')).toHaveLength(mode === 'test' ? 2 : 1);
    const marked = [...document.querySelectorAll('[translate="no"]')].map(plain);
    (mode === 'test' ? ['1. cái đèn', '2. con sông'] : ['1. cái đèn']).forEach((prompt, i) => expect(marked[i]).toContain(prompt));
  });

  it('flashcards, translated: flipping and going on shows the next word', async () => {
    const view = startStudy('flashcards', Page);
    fireEvent.click(await screen.findByRole('button', { name: 'Lật thẻ xem nghĩa' }));
    translatePage(view.container);
    fireEvent.click(screen.getByRole('button', { name: 'Xem mặt từ' }));
    expect(plain(screen.getByRole('button', { name: 'Lật thẻ xem nghĩa' }))).toContain('lamp');
    expect(plain(screen.getByRole('button', { name: 'Lật thẻ xem nghĩa' }))).not.toContain('is on');
    fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ xem nghĩa' }));
    translatePage(view.container);
    fireEvent.click(button('Nhớ'));
    await waitFor(() => expect(plain(screen.getByRole('button', { name: 'Lật thẻ xem nghĩa' }))).toContain('river'));
    expect(plain(screen.getByRole('button', { name: 'Lật thẻ xem nghĩa' }))).not.toContain('lamp');
  });
});
