// ADV-VOCAB-ANSWERS-LOST-1 (item 626): answers typed in an Advanced Vocabulary
// lesson survive opening another part and reloading, in the old and the v2 look.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/course/vocabulary',
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } as { id: string } | null }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import { AdvancedVocabularyLesson } from '@/app/(authed-advanced-vocab)/course/vocabulary/advanced-vocabulary-lesson';
import { AdvancedLessonV2 } from '@/components/learner/vocabulary/advanced-lesson-v2';
import { readDraft, writeDraft } from '@/lib/advanced-vocab-local-draft.mjs';
import { TELEX_WARNING_TEXT } from '@/lib/exam-text-input';
import { resetDraftSavers, saveAllDrafts } from '@/lib/auth/draft-savers.mjs';

const STEPS = ['vocabulary', 'practice_1', 'practice_2', 'reading', 'controlled_rewrite', 'listening'];
const REWRITES = Array.from({ length: 20 }, (_, i) => `r${i + 1}`);
const scope = (accountId = 'learner-1') => ({ accountId, bankId: 'bank-1', itemId: 'item-1' });
const stored = (part: string, accountId?: string) => readDraft(window.localStorage, scope(accountId), part);
const KEPT = 'Câu đang gõ được giữ tạm trên máy này trong 7 ngày. Đăng xuất hoặc đổi máy thì không còn.';

let done: string[];
let extra: { progress?: object; rewrite?: object; listening?: object; practice?: object; accepting?: boolean };
let writes: { path: string; body: any }[];
let reply: (path: string, body: any) => any;

const words = (count: number) => Array.from({ length: count }, (_, i) => ({ question_number: i + 1, question_type: 'Summary Completion', stem: `Gap ${i + 1} ____.`, options: [] }));
const lesson = () => ({
  bank: { id: 'bank-1' },
  assignment: { item_id: 'item-1', accepting: extra.accepting ?? true },
  progress: { completed_stages: done, sections: [], answers: [], ...extra.progress },
  lesson: {
    lesson_id: 'ADV-T01', title: 'Family',
    vocabulary: [{ lexeme_id: 'l1', headword: 'strict', pronunciation: '/s/', part_of_speech: 'adj', level: 'C1', definition_vi: 'n', definition_en: 'm', example: 'e', collocations: [] }],
    practice: { practice_1: [], practice_2: [], ...extra.practice },
    activities: {
      reading: { title: 'Text', passages: [{ paragraph: 'A', text: 'P' }], question_material: [], questions: words(3) },
      controlled_rewrite: { content: { prompts: REWRITES.map((id, i) => ({ item_id: id, prompt: `${i + 1}. Prompt ${id}.` })), ...extra.rewrite } },
      listening: { title: 'Tutorial', audio_url: '/a.mp3', sections: [], questions: words(2), ...extra.listening },
      writing: { content: { tasks: { task_1: {}, task_2: {} }, idea_map: [] } },
      speaking: { content: { blocks: [] } },
    },
  },
});

beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute('open', ''); };
});
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  auth.status = 'signed-in';
  auth.user = { id: 'learner-1' };
  done = STEPS.slice(0, 4);
  extra = {};
  writes = [];
  reply = () => ({});
  Element.prototype.scrollIntoView = vi.fn();
  window.history.replaceState(null, '', '/course/vocabulary?bank=bank-1&item=item-1');
  const get = async (path: string) => (path.startsWith('/api/advanced-vocab/lessons/') ? lesson() : {});
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(get), getWith: vi.fn(get),
      postWith: vi.fn(async (path: string, body: any) => {
        writes.push({ path, body });
        const value = await reply(path, body);
        if (value instanceof Error) throw value;
        return value;
      }),
    },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  resetDraftSavers();
});

const boxes = () => screen.getAllByRole('textbox') as HTMLInputElement[];
const filled = () => boxes().filter((box) => box.value).length;
const type = (count: number, from = 0) => boxes().slice(from, from + count).forEach((box, i) => fireEvent.change(box, { target: { value: `answer ${from + i + 1}` } }));
const openPart = (name: RegExp) => fireEvent.click(within(screen.getByRole('navigation', { name: /của bài học/ })).getByRole('button', { name }));
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const leave = () => act(async () => { window.dispatchEvent(new Event('pagehide')); });
const signOutEvent = () => act(async () => { document.dispatchEvent(new CustomEvent('av-chrome-signed-out')); });

describe.each([
  ['old look', AdvancedVocabularyLesson, { send: /^Gửi chấm một lần/, reading: 'Hoàn tất Reading', listening: 'Hoàn tất Listening', retry: 'Hoàn tất sửa và xem đáp án', reload: 'Tải lại dữ liệu đã lưu' }],
  ['v2 look', AdvancedLessonV2, { send: /^Nộp một lần/, reading: /^Nộp bước Reading/, listening: /^Nộp bước Listening/, retry: 'Nộp câu đã sửa và xem đáp án', reload: 'Tải lại phần đã lưu' }],
] as const)('%s', (_name, Page, label) => {
  const open = async (count: number) => {
    const view = render(<Page />);
    await waitFor(() => expect(boxes()).toHaveLength(count));
    return view;
  };
  const press = (name: string | RegExp) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
  const reloadPage = async (count: number) => { await leave(); cleanup(); return open(count); };

  it('19 of 20 sentences are still there after opening another part, and after a reload', async () => {
    await open(20);
    const line = screen.getByText(KEPT);
    expect(line.style.visibility).toBe('hidden');
    type(19);
    openPart(/Từ vựng|Học từ/);
    expect(screen.queryByRole('textbox')).toBeNull();
    openPart(/Viết lại/);
    expect(filled()).toBe(19);
    expect(boxes()[18].value).toBe('answer 19');
    await wait(400);
    expect(screen.getByText(KEPT).style.visibility).toBe('visible');
    await reloadPage(20);
    expect(filled()).toBe(19);
    expect(screen.getByText(KEPT).style.visibility).toBe('visible');
  });

  it('Reading and Listening keep their answers and their working time', async () => {
    done = STEPS.slice(0, 3);
    await open(3);
    await wait(60_000);
    type(2);
    openPart(/Từ vựng|Học từ/);
    await wait(30_000); // time in another part is not Reading time
    openPart(/Reading/);
    expect(filled()).toBe(2);
    await reloadPage(3);
    expect(filled()).toBe(2);
    await wait(10_000);
    type(1, 2);
    await press(label.reading);
    expect(writes[0].body.answers).toEqual({ 1: 'answer 1', 2: 'answer 2', 3: 'answer 3' });
    expect(writes[0].body.duration_sec).toBeGreaterThanOrEqual(69);
    expect(writes[0].body.duration_sec).toBeLessThan(80);
    expect(stored('reading')).toBeNull();

    cleanup();
    done = STEPS.slice(0, 5);
    await open(2);
    type(1);
    openPart(/Từ vựng|Học từ/);
    openPart(/Listening/);
    expect(filled()).toBe(1);
    await reloadPage(2);
    expect(filled()).toBe(1);
  });

  it('time on a hidden page is not counted, and a stored 50,000 seconds can still be sent', async () => {
    done = STEPS.slice(0, 3);
    writeDraft(window.localStorage, scope(), 'reading', { changed: {}, answers: { 1: 'a', 2: 'b', 3: 'c' }, seconds: 100 });
    await open(3);
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await wait(3_600_000);
    hidden.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    reply = () => new Error('down');
    await press(label.reading);
    expect(writes[0].body.duration_sec).toBeLessThan(110);
    cleanup();
    const key = Object.keys(window.localStorage)[0];
    window.localStorage.setItem(key, JSON.stringify({ ...JSON.parse(window.localStorage.getItem(key)!), seconds: 50_000 }));
    await open(3);
    await press(label.reading);
    expect(writes[1].body.duration_sec).toBe(43_200);
  });

  it('the guided retry keeps corrected answers, only for questions the server marked wrong', async () => {
    done = STEPS.slice(0, 5);
    reply = () => ({ requires_guided_retry: true, answer_results: [{ id: '1', submitted_answer: 'x', is_correct: false }, { id: '2', submitted_answer: 'y', is_correct: true }] });
    await open(2);
    type(2);
    await press(label.listening);
    expect(stored('listening')).toBeNull();
    fireEvent.change(boxes()[0], { target: { value: 'corrected' } });
    openPart(/Từ vựng|Học từ/);
    openPart(/Listening/);
    expect(boxes()[0].value).toBe('corrected');
    await wait(400);
    writeDraft(window.localStorage, scope(), 'listening_retry', { changed: { 2: 'not asked' }, answers: {} });
    extra.listening = { initial_attempt: { answer_results: [{ id: '1', submitted_answer: 'x', is_correct: false }, { id: '2', submitted_answer: 'y', is_correct: true }] } };
    await reloadPage(2);
    expect(boxes()[0].value).toBe('corrected');
    expect(boxes()[1].value).toBe('y');
    reply = () => ({ assignment: { completed: true }, answers: [], answer_results: [], progress: { completed_stages: STEPS, sections: [], answers: [] } });
    await press(label.retry);
    expect(writes.at(-1)!.body.answers).toEqual({ 1: 'corrected' });
    expect(stored('listening_retry')).toBeNull();
  });

  it('a failed send keeps the text and the copy; loading the lesson again does not lose them', async () => {
    reply = () => new Error('down');
    await open(20);
    type(20);
    await press(label.send);
    expect(Object.keys(stored('controlled_rewrite')?.answers || {})).toHaveLength(0);
    await wait(400);
    expect(Object.keys(stored('controlled_rewrite')!.answers)).toHaveLength(20);
    await press(label.reload);
    await wait(0);
    expect(filled()).toBe(20);
  });

  it('once the server has the answers the copy is gone, even for text typed while sending', async () => {
    let finish = (_value: object) => {};
    reply = () => new Promise((resolve) => { finish = resolve; });
    await open(20);
    type(20);
    await wait(400);
    await press(label.send);
    fireEvent.change(boxes()[0], { target: { value: 'typed while sending' } });
    await act(async () => { finish({ solutions: [], submission: { status: 'completed', answers: { r1: 'answer 1' } } }); });
    await wait(1000);
    await leave();
    expect(stored('controlled_rewrite')).toBeNull();
    expect(boxes()[0].value).toBe('answer 1');
    expect(screen.queryByText(KEPT)).toBeNull();
  });

  it('answers already on the server win over a copy on this device', async () => {
    writeDraft(window.localStorage, scope(), 'controlled_rewrite', { changed: {}, answers: { r1: 'old copy' } });
    extra.rewrite = { submission: { status: 'failed', answers: { r1: 'sent answer' } }, solutions: [] };
    await open(20);
    expect(boxes()[0].value).toBe('sent answer');
    expect(stored('controlled_rewrite')).toBeNull();
  });

  it('a closed assignment does not show the copy, and does not delete it', async () => {
    writeDraft(window.localStorage, scope(), 'controlled_rewrite', { changed: {}, answers: { r1: 'copy' } });
    extra.accepting = false;
    await open(20);
    expect(filled()).toBe(0);
    type(1, 1);
    await wait(400);
    await leave();
    expect(stored('controlled_rewrite')?.answers).toEqual({ r1: 'copy' });
  });

  it('another account sees nothing of it', async () => {
    writeDraft(window.localStorage, scope('learner-2'), 'controlled_rewrite', { changed: {}, answers: { r1: 'theirs' } });
    await open(20);
    expect(filled()).toBe(0);
  });

  it('signing out removes the copy, and leaving the page does not write it back', async () => {
    await open(20);
    type(3);
    await wait(400);
    type(1, 4);
    await signOutEvent();
    await leave();
    await wait(1000);
    cleanup();
    expect(window.localStorage.length).toBe(0);
  });

  it('a lost session keeps the copy for the same account, and says so only when there is one', async () => {
    await open(20);
    expect(await saveAllDrafts()).toBe(0);
    type(2);
    expect(await saveAllDrafts()).toBe(1);
    expect(Object.keys(stored('controlled_rewrite')!.answers)).toEqual(['r1', 'r2']);
  });

  it('a second tab that typed nothing leaves the first tab\'s answers alone', async () => {
    await open(20);
    writeDraft(window.localStorage, scope(), 'controlled_rewrite', { changed: {}, answers: { r1: 'first tab', r2: 'first tab' } });
    await leave();
    expect(Object.keys(stored('controlled_rewrite')!.answers)).toHaveLength(2);
    type(1, 5);
    await leave();
    expect(Object.keys(stored('controlled_rewrite')!.answers)).toEqual(['r1', 'r2', 'r6']);
  });

  it('erased answers stay erased', async () => {
    await open(20);
    type(1);
    await wait(400);
    fireEvent.change(boxes()[0], { target: { value: '' } });
    await reloadPage(20);
    expect(filled()).toBe(0);
    expect(window.localStorage.length).toBe(0);
  });

  it('blocked storage: the lesson still works and never says the text is kept', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    reply = () => ({ solutions: [], submission: { status: 'completed', answers: {} } });
    await open(20);
    type(20);
    await wait(400);
    expect(screen.getByText(KEPT).style.visibility).toBe('hidden');
    expect(await saveAllDrafts()).toBe(0);
    openPart(/Reading/);
    openPart(/Viết lại/);
    expect(filled()).toBe(20);
    await press(label.send);
    expect(Object.keys(writes[0].body.answers)).toHaveLength(20);
  });

  it('the 20 fields turn off spelling help and warn about Vietnamese letters', async () => {
    await open(20);
    const field = boxes()[0];
    expect(['autocomplete', 'autocorrect', 'autocapitalize', 'spellcheck'].map((name) => field.getAttribute(name))).toEqual(['off', 'off', 'off', 'false']);
    expect(screen.queryByText(TELEX_WARNING_TEXT)).toBeNull();
    fireEvent.change(field, { target: { value: 'Parents ảe strict.' } });
    expect(screen.getByText(TELEX_WARNING_TEXT)).toBeTruthy();
    fireEvent.change(field, { target: { value: 'Parents are strict.' } });
    expect(screen.queryByText(TELEX_WARNING_TEXT)).toBeNull();
  });
});

describe('old look: learner-facing labels', () => {
  const openLesson = async (part: RegExp) => {
    render(<AdvancedVocabularyLesson />);
    await screen.findByRole('navigation', { name: /của bài học/ });
    openPart(part);
  };

  it('Listening shows "Câu 1", never the stored type code, and the map caption in Vietnamese', async () => {
    done = STEPS.slice(0, 5);
    const codes = ['note_completion', 'mcq', 'sentence_completion', 'form_completion', 'map_labelling', 'form/note_completion'];
    extra = { listening: {
      questions: codes.map((question_type, i) => ({ question_number: i + 1, question_type, stem: `Gap ${i + 1} ____.`, options: question_type === 'mcq' ? ['A. one', 'B. two'] : [] })),
      sections: [{ section_id: 's2', context: 'a museum', figure_url: '/map.png' }],
    } };
    await openLesson(/Listening/);
    codes.forEach((_, i) => expect(screen.getByText(`Câu ${i + 1}`)).toBeTruthy());
    expect(document.body.textContent).not.toMatch(/[a-z]_[a-z]|mcq|map labelling/i);
    expect(screen.getByText('Vừa nghe vừa nhìn sơ đồ này để trả lời câu hỏi về bản đồ.')).toBeTruthy();
  });

  it.each([
    ['practice_1', 1, /Luyện nhận diện/, 'Nhận diện'],
    ['practice_2', 2, /Luyện vận dụng/, 'Vận dụng'],
  ] as const)('%s shows the question and the count, never the stored skill code', async (stage, steps, part, heading) => {
    done = STEPS.slice(0, steps);
    extra = { practice: { [stage]: [
      { item_id: 'q1', skill: 'word_form', prompt: 'Điền dạng đúng của strict.', type: 'text' },
      { item_id: 'q2', skill: 'recall', prompt: 'Câu sau.', type: 'text' },
    ] } };
    await openLesson(part);
    expect(screen.getByRole('heading', { name: 'Điền dạng đúng của strict.' })).toBeTruthy();
    expect(screen.getByText(heading)).toBeTruthy();
    expect(screen.getByText('1 / 2')).toBeTruthy();
    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/word_form|recall/i);
  });

  it('Reading keeps its question type label', async () => {
    done = STEPS.slice(0, 3);
    await openLesson(/Reading/);
    expect(screen.getByText('Summary Completion')).toBeTruthy();
  });
});
