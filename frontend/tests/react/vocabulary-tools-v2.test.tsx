// UIBASE-0056 lane B9 (item 489): /vocabulary/flashcards, /vocabulary/fill-in
// and /course/vocabulary choose the old or the v2 tree once, before the learner
// can type or open an attempt.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/vocabulary/fill-in',
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
// The old stack list is a browser module outside the bundle; only its presence matters here.
vi.mock('@/components/vocab-module-mount', () => ({ VocabModuleMount: () => <main>Danh sách thẻ bản cũ</main> }));
// One object: a new user on every render would restart every effect that depends on it.
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'a@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import AdvancedVocabularyPage from '@/app/(authed-advanced-vocab)/course/vocabulary/page';
import D1ExercisePage from '@/app/(authed-d1-exercise)/vocabulary/fill-in/page';
import FlashcardsPage from '@/app/(authed-flashcards)/vocabulary/flashcards/page';
import { LEARNER_TREE_WAIT_MS } from '@/components/learner/latched-learner-tree';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

const LESSON_URL = '/course/vocabulary?bank=bank-1&item=item-1';
const SESSION = '11111111-1111-4111-8111-111111111111';
const EX = ['21111111-1111-4111-8111-111111111111', '31111111-1111-4111-8111-111111111111'];
const STEPS = ['vocabulary', 'practice_1', 'practice_2', 'reading', 'controlled_rewrite', 'listening'];

let learnerV2: boolean;
let account: Record<string, unknown>;
let holdProfile: Promise<void> | null;
let replies: Record<string, unknown>;
let writes: Array<{ method: string; path: string; body: any }>;
let writeReply: (path: string, body: any) => unknown;

const writesTo = (path: string) => writes.filter((write) => write.path === path);
const profile = () => ({
  id: 'learner-1', email: 'a@example.test', display_name: 'Minh Anh', avatar_url: null, role: 'student', is_active: true,
  onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: true, d1_enabled: true, d3_enabled: true, flashcard_enabled: true, vocab_curated_enabled: true,
  learner_v2_enabled: learnerV2, flags: { learner_v2: learnerV2 }, ...account,
});

function lesson(done: string[], extra: { progress?: object; activities?: object; practice?: object; accepting?: boolean } = {}) {
  return {
    bank: { id: 'bank-1' },
    assignment: { item_id: 'item-1', accepting: extra.accepting ?? true },
    progress: { completed_stages: done, sections: [], answers: [], ...extra.progress },
    lesson: {
      lesson_id: 'ADV-T01', title: 'Family and Upbringing',
      vocabulary: ['strict', 'lenient'].map((headword, i) => ({
        lexeme_id: `lex-${i}`, headword, pronunciation: `/${headword}/`, part_of_speech: 'adjective', level: 'C1',
        definition_vi: `nghĩa của ${headword}`, definition_en: `meaning of ${headword}`, example: `A ${headword} parent.`, collocations: [],
      })),
      practice: { practice_1: [], practice_2: [], ...extra.practice },
      activities: {
        reading: {
          title: 'Sandwich generation',
          passages: [{ paragraph: 'A', text: 'Mid-life carers.' }],
          question_material: [],
          questions: [
            { question_number: 1, question_type: 'T/F/NG', stem: 'Carers are young.', options: [] },
            { question_number: 2, question_type: 'Summary Completion', stem: 'They care for ____.', options: [] },
          ],
        },
        controlled_rewrite: { content: { prompts: [{ item_id: 'r1', prompt: '1. Parents are strict. (STRICTNESS)' }] } },
        listening: {
          title: 'Tutorial', audio_url: '/a.mp3', sections: [],
          questions: [{ question_number: 1, question_type: 'mcq', stem: 'How many?', options: [{ letter: 'A', text: 'ten' }, { letter: 'B', text: 'two' }] }],
        },
        writing: { content: { tasks: { task_1: { title: 'Households', prompt: [{ type: 'paragraph', text: 'Summarise the chart.' }] }, task_2: {} }, idea_map: [] } },
        speaking: { content: { blocks: [{ type: 'paragraph', text: 'Describe a parent.' }] } },
        ...extra.activities,
      },
    },
  };
}

const exercises = EX.map((id, i) => ({
  id, sentence: `Sentence ${i + 1} has ___ here.`, answer: `right${i}`, options: [`right${i}`, `wrong${i}`, `other${i}`, `last${i}`], source: 'admin_fallback',
}));

function fillInReply(path: string, body: any): unknown {
  if (path === '/api/exercises/d1/sessions') return { session_id: SESSION, total: 2, exercises };
  if (path.endsWith('/attempt')) {
    const exercise = exercises.find((item) => path.includes(item.id)) as (typeof exercises)[number];
    const correct = body.user_answer === exercise.answer;
    return {
      attempt_id: SESSION, persisted: true, replayed: false, is_correct: correct, correct_answer: exercise.answer,
      score: correct ? 1 : 0, srs_updated: false, srs_rating: null,
    };
  }
  return {
    session_id: SESSION, total_count: 2, correct_count: 1,
    correct: [{ exercise_id: EX[0], sentence: exercises[0].sentence, answer: 'right0' }],
    wrong: [{ exercise_id: EX[1], sentence: exercises[1].sentence, user_answer: 'wrong1', correct_answer: 'right1' }],
  };
}

const STACKS = [
  { id: 'auto:due', name: 'Đến hạn hôm nay', type: 'auto', card_count: 0 },
  { id: 'auto:all_vocab', name: 'Tất cả từ', type: 'auto', card_count: 9 },
  { id: 'm/1', name: 'Công việc', type: 'manual', card_count: 4 },
];

// Compile the lazily loaded trees first, so no test races their first import.
beforeAll(async () => {
  await Promise.all([
    import('@/components/learner/vocabulary/flashcard-stacks-v2'),
    import('@/components/learner/vocabulary/fill-in-v2'),
    import('@/components/learner/vocabulary/advanced-lesson-v2'),
  ]);
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = function showModal(this: HTMLDialogElement) { this.setAttribute('open', ''); };
  proto.close = function close(this: HTMLDialogElement) { this.removeAttribute('open'); };
}, 30_000);

beforeEach(() => {
  learnerV2 = true;
  account = {};
  auth.user = { id: 'learner-1', email: 'a@example.test' };
  holdProfile = null;
  writes = [];
  writeReply = fillInReply;
  replies = {
    '/api/advanced-vocab/lessons/bank-1': lesson([]),
    '/api/flashcards/stacks': { stacks: STACKS },
    '/api/flashcards/vocab-topics': { topics: ['Work'], has_uncategorized: true },
  };
  setAuthMeAccount('learner-1');
  const session = { access_token: 'tok', user: { id: 'learner-1' } };
  (window as { getSupabase?: unknown }).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session } }) } });
  Element.prototype.scrollIntoView = vi.fn();
  const read = async (path: string) => {
    if (path === '/auth/me') {
      if (holdProfile) await holdProfile;
      return profile();
    }
    const value = replies[path.split('?')[0]];
    if (value instanceof Error) throw value;
    return value ?? {};
  };
  const write = (method: string) => async (path: string, body?: any) => {
    writes.push({ method, path, body });
    const value = writeReply(path, body);
    if (value instanceof Error) throw value;
    return value;
  };
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { base: 'https://api.test', get: vi.fn(read), getWith: vi.fn(read), post: write('POST'), postWith: write('POST'), delete: write('DELETE') },
  });
  // The fill-in page sends its own requests, bound to the account.
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url).replace('https://api.test', '');
    try {
      const payload = init?.method === 'POST'
        ? await write('POST')(path, init.body ? JSON.parse(String(init.body)) : undefined)
        : await read(path);
      return new Response(JSON.stringify(payload), { status: 200 });
    } catch (error) {
      return new Response(JSON.stringify({ detail: (error as Error).message }), { status: (error as { status?: number }).status ?? 500 });
    }
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

function open(url: string) {
  window.history.replaceState(null, '', url);
  const path = url.split('?')[0];
  return render(path === '/vocabulary/flashcards' ? <FlashcardsPage /> : path === '/vocabulary/fill-in' ? <D1ExercisePage /> : <AdvancedVocabularyPage />);
}
/** Another learner signs in on the same page, with the URL left as it was. */
function signInAs(id: string) {
  auth.user = { id, email: 'b@example.test' };
  account = { id };
  setAuthMeAccount(id);
  const session = { access_token: `tok-${id}`, user: { id } };
  (window as { getSupabase?: unknown }).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session } }) } });
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));

const PAGES = [
  { url: '/vocabulary/flashcards', title: 'Thẻ ghi nhớ', old: 'Danh sách thẻ bản cũ' },
  { url: '/vocabulary/fill-in', title: 'Điền từ', old: '‹ Từ vựng' },
  { url: LESSON_URL, title: 'Family and Upbringing', old: '← Lớp của tôi' },
];

it.each(PAGES)('$url: flag on draws one v2 page with one h1, one main and no old chrome', async ({ url, title }) => {
  const { container } = open(url);
  expect(await screen.findByRole('heading', { level: 1, name: title })).toBeTruthy();
  expect(container.querySelectorAll('main')).toHaveLength(1);
  expect(container.querySelectorAll('h1')).toHaveLength(1);
  expect(container.querySelector('aver-chrome')).toBeNull();
  expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toBe(`${url}${url.includes('?') ? '&' : '?'}view=all`);
});

it.each(PAGES)('$url: flag off and ?view=all keep the old page', async ({ url, old }) => {
  learnerV2 = false;
  const first = open(url);
  expect(await screen.findByText(old)).toBeTruthy();
  expect(first.container.querySelector('aver-chrome')).toBeTruthy();
  cleanup();
  learnerV2 = true;
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  const second = open(`${url}${url.includes('?') ? '&' : '?'}view=all`);
  expect(await screen.findByText(old)).toBeTruthy();
  expect(second.container.querySelector('aver-chrome')).toBeTruthy();
});

it('a profile that arrives after the wait never swaps the tree: typed text stays, one save is sent', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let release = () => {};
  holdProfile = new Promise<void>((resolve) => { release = resolve; });
  replies['/api/advanced-vocab/lessons/bank-1'] = lesson(STEPS.slice(0, 4));
  writeReply = () => ({ solutions: [], submission: { status: 'processing', answers: { r1: 'Their strictness shows.' } } });
  open(LESSON_URL);
  expect(screen.queryByRole('textbox')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_TREE_WAIT_MS); });
  const field = await screen.findByPlaceholderText('Viết lại câu bằng từ/cấu trúc gợi ý');
  fireEvent.change(field, { target: { value: 'Their strictness shows.' } });
  await act(async () => { release(); await vi.advanceTimersByTimeAsync(50); });
  expect(screen.getByPlaceholderText('Viết lại câu bằng từ/cấu trúc gợi ý')).toBe(field);
  expect((field as HTMLInputElement).value).toBe('Their strictness shows.');
  press('Gửi chấm một lần (1/1)');
  await waitFor(() => expect(writes).toHaveLength(1));
});

it('fill-in: one session, one saved attempt per answer, result in words, wrong answers reviewed without saving', async () => {
  open('/vocabulary/fill-in');
  fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu phiên mới' }));
  expect(await screen.findByRole('heading', { name: 'Câu 1 trên 2' })).toBeTruthy();
  expect(button('Câu tiếp theo')).toHaveProperty('disabled', true);
  press('right0');
  expect(await screen.findByText('Đã lưu bài.')).toBeTruthy();
  expect(screen.getByText('Đúng.')).toBeTruthy();
  press('Câu tiếp theo');
  await screen.findByRole('heading', { name: 'Câu 2 trên 2' });
  press('wrong1');
  await screen.findByText('Đã lưu bài.');
  expect(screen.getByText('Sai.').closest('p')?.textContent).toBe('Sai. Đáp án: right1');
  press('Xem kết quả');
  expect(await screen.findByRole('heading', { name: 'Đúng 1 trên 2 câu' })).toBeTruthy();
  expect(document.body.textContent).not.toContain('%');
  expect(writesTo('/api/exercises/d1/sessions')).toHaveLength(1);
  expect(writes.filter((write) => write.path.endsWith('/attempt'))).toHaveLength(2);

  press('Ôn lại 1 câu sai');
  await screen.findByRole('heading', { name: 'Câu 1 trên 1' });
  press('right1');
  expect(screen.getByText('Đây là lượt ôn tập, không ghi nhận thêm lượt làm.')).toBeTruthy();
  expect(writes.filter((write) => write.path.endsWith('/attempt'))).toHaveLength(2);
});

it('fill-in: a failed save keeps the answer, blocks the next question and retries with the same id', async () => {
  let broken = true;
  writeReply = (path, body) => (broken && path.endsWith('/attempt') ? new Error('down') : fillInReply(path, body));
  open('/vocabulary/fill-in');
  fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu phiên mới' }));
  await screen.findByRole('heading', { name: 'Câu 1 trên 2' });
  press('right0');
  const retry = await screen.findByRole('button', { name: 'Thử lưu lại' }, { timeout: 3000 });
  expect(button('Câu tiếp theo')).toHaveProperty('disabled', true);
  broken = false;
  fireEvent.click(retry);
  expect(await screen.findByText('Đã lưu bài.')).toBeTruthy();
  const ids = writes.filter((write) => write.path.endsWith('/attempt')).map((write) => write.body.client_attempt_id);
  expect(new Set(ids).size).toBe(1);
});

it.each([true, false])('fill-in, another account signs in (learner_v2 %s): the ?session= of the first is refused, dropped and not shown', async (on) => {
  learnerV2 = on;
  const resume = `/api/exercises/d1/sessions/${SESSION}`;
  replies[resume] = { session: { id: SESSION, status: 'active', total_count: 2, exercise_ids: EX, exercise_snapshot: exercises }, attempts: [] };
  const view = open(`/vocabulary/fill-in?session=${SESSION}`);
  await screen.findByRole('button', { name: 'right0' });

  replies[resume] = Object.assign(new Error('Session not found'), { status: 404 });
  signInAs('learner-2');
  view.rerender(<D1ExercisePage />);
  expect(await screen.findByRole('button', { name: 'Bắt đầu phiên mới' })).toBeTruthy();
  expect(screen.queryByText(/Sentence 1/)).toBeNull();
  expect(window.location.search).toBe('');
  expect(writes).toHaveLength(0);
});

it.each([true, false])('lesson, another account signs in (learner_v2 %s): the lesson is read again and nothing typed is carried over', async (on) => {
  learnerV2 = on;
  replies['/api/advanced-vocab/lessons/bank-1'] = lesson(STEPS.slice(0, 4));
  const view = open(LESSON_URL);
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'private to A' } });

  signInAs('learner-2');
  view.rerender(<AdvancedVocabularyPage />);
  await waitFor(() => expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(''));
  const reads = [...vi.mocked(window.api.get).mock.calls].filter(([path]) => String(path).startsWith('/api/advanced-vocab/lessons/'));
  expect(reads).toHaveLength(2);
  expect(writes).toHaveLength(0);
});

it('fill-in: an account without the feature sees why and a way back', async () => {
  account = { d1_enabled: false };
  open('/vocabulary/fill-in');
  expect(await screen.findByRole('heading', { name: 'Điền từ chưa mở cho tài khoản của bạn' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Về Từ vựng' })).toBeTruthy();
});

it('flashcards: lists both kinds of stack; an empty stack has no link', async () => {
  open('/vocabulary/flashcards');
  const review = await screen.findByRole('link', { name: 'Ôn thẻ: Công việc' });
  expect(review.getAttribute('href')).toBe('/vocabulary/flashcards/study?stack=m%2F1');
  expect(screen.getByText('Chưa có thẻ nào')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Ôn thẻ: Đến hạn hôm nay' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Xoá nhóm Tất cả từ' })).toBeNull();
});

it('flashcards: deleting asks first and then shows the list the server has', async () => {
  writeReply = () => null;
  open('/vocabulary/flashcards');
  fireEvent.click(await screen.findByRole('button', { name: 'Xoá nhóm Công việc' }));
  expect(writes).toHaveLength(0);
  replies['/api/flashcards/stacks'] = { stacks: STACKS.slice(0, 2) };
  press('Xoá nhóm');
  await waitFor(() => expect(screen.queryByText('Công việc')).toBeNull());
  expect(writes).toEqual([{ method: 'DELETE', path: '/api/flashcards/stacks/m%2F1', body: undefined }]);
});

it('flashcards: the new stack form counts cards first, keeps what was typed after a failure and saves once', async () => {
  let broken = true;
  writeReply = (path) => (path.endsWith('/preview')
    ? { card_count: 3, preview_headwords: ['deadline', 'payroll', 'shift'] }
    : broken ? new Error('Could not create stack.') : { id: 'new', name: 'Việc làm', type: 'manual', card_count: 0 });
  open('/vocabulary/flashcards');
  fireEvent.click(await screen.findByRole('button', { name: 'Tạo nhóm thẻ' }));
  const form = within(screen.getByRole('dialog'));
  fireEvent.change(form.getByLabelText('Tên nhóm'), { target: { value: '  Việc làm ' } });
  fireEvent.click(await form.findByLabelText('Work'));
  expect(form.getByRole('button', { name: 'Tạo nhóm' })).toHaveProperty('disabled', true);
  expect(await form.findByText('3 thẻ')).toBeTruthy();
  fireEvent.click(form.getByRole('button', { name: 'Tạo nhóm' }));
  expect((await form.findByRole('alert')).textContent).toContain('Chưa tạo được nhóm');
  expect(form.queryByText(/Could not create/)).toBeNull();
  expect((form.getByLabelText('Tên nhóm') as HTMLInputElement).value).toBe('  Việc làm ');
  broken = false;
  fireEvent.click(form.getByRole('button', { name: 'Tạo nhóm' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(writesTo('/api/flashcards/stacks').at(-1)?.body).toEqual({ name: 'Việc làm', type: 'manual', filter_config: { topics: ['Work'] } });
});

it('flashcards: loading error offers a retry that reads again; no cards points to topics', async () => {
  replies['/api/flashcards/stacks'] = new Error('down');
  open('/vocabulary/flashcards');
  const retry = await screen.findByRole('button', { name: 'Thử lại' });
  replies['/api/flashcards/stacks'] = { stacks: [{ ...STACKS[1], card_count: 0 }] };
  fireEvent.click(retry);
  expect(await screen.findByRole('link', { name: 'Học theo chủ đề' })).toBeTruthy();
});

it('lesson: steps open in order; the word step is saved once after every card was seen', async () => {
  writeReply = () => ({ completed_stages: ['vocabulary'], sections: [], answers: [] });
  open(LESSON_URL);
  const steps = within(await screen.findByRole('navigation', { name: 'Các bước của bài học' }));
  expect(steps.getByRole('button', { name: /1\. Học từ/ }).getAttribute('aria-current')).toBe('step');
  expect(steps.getByRole('button', { name: /4\. Reading/ })).toHaveProperty('disabled', true);
  expect(screen.queryByText('nghĩa của strict')).toBeNull();
  press('Lật thẻ để xem nghĩa');
  expect(screen.getByText('nghĩa của strict')).toBeTruthy();
  press('Thẻ tiếp theo');
  press('Xong bước học từ');
  expect(await screen.findByRole('button', { name: 'Bắt đầu luyện tập' })).toBeTruthy();
  expect(writes).toEqual([{
    method: 'POST', path: '/api/advanced-vocab/vocabulary/complete',
    body: { bank_id: 'bank-1', item_id: 'item-1', seen_lexeme_ids: ['lex-0', 'lex-1'] },
  }]);
});

it('lesson: a practice answer keeps its type and the result is said in words', async () => {
  replies['/api/advanced-vocab/lessons/bank-1'] = lesson(['vocabulary'], {
    practice: { practice_1: [{ item_id: 'q1', prompt: 'Từ **strict** là khen?', input: 'boolean' }, { item_id: 'q2', prompt: 'Gõ từ', input: 'text' }] },
  });
  writeReply = (_path, body) => ({ qid: body.qid, is_correct: false, explanation: 'Vì đây là từ chê.', progress: { completed_stages: ['vocabulary'], answers: [], sections: [] } });
  open(LESSON_URL);
  const group = within(await screen.findByRole('group', { name: 'Từ “strict” là khen?' }));
  fireEvent.click(group.getByLabelText('Sai'));
  press('Kiểm tra');
  expect(await screen.findByText('Sai.')).toBeTruthy();
  expect(screen.getByText('Vì đây là từ chê.')).toBeTruthy();
  expect(writes[0].body).toMatchObject({ stage: 'practice_1', qid: 'q1', answer: false });
  press('Câu tiếp theo');
  const field = await screen.findByRole('textbox', { name: 'Gõ từ' });
  expect(field.getAttribute('spellcheck')).toBe('false');
  expect(button('Kiểm tra')).toHaveProperty('disabled', true);
});

it('lesson: Reading is sent once, only when every question is answered, then shows answers and why', async () => {
  replies['/api/advanced-vocab/lessons/bank-1'] = lesson(STEPS.slice(0, 3));
  writeReply = () => ({
    total: 2, correct: 1, pct: 50,
    answer_results: [{ id: '1', submitted_answer: 'TRUE', is_correct: false }, { id: '2', submitted_answer: 'parents', is_correct: true }],
    answers: [{ id: '1', answer: 'FALSE', evidence: 'Mid-life carers.' }, { id: '2', answer: 'parents' }],
  });
  open(LESSON_URL);
  fireEvent.click(await screen.findByLabelText('TRUE'));
  const blank = screen.getByRole('textbox', { name: '2. They care for ____.' });
  fireEvent.change(blank, { target: { value: '   ' } });
  expect(button('Nộp bước Reading (1/2)')).toHaveProperty('disabled', true);
  fireEvent.change(blank, { target: { value: 'parents' } });
  press('Nộp bước Reading (2/2)');
  expect(await screen.findByText('Đúng 1 trên 2 câu.')).toBeTruthy();
  expect(screen.getByText('FALSE', { selector: 'strong' })).toBeTruthy();
  expect(writes).toHaveLength(1);
  press('Sang bước viết lại câu');
  expect(await screen.findByRole('heading', { name: 'Viết lại câu' })).toBeTruthy();
});

it('lesson: Listening hides the answer until the corrected questions are sent', async () => {
  replies['/api/advanced-vocab/lessons/bank-1'] = lesson(STEPS.slice(0, 5));
  writeReply = (path) => (path.endsWith('guided-retry')
    ? {
      assignment: { completed: true }, answers: [{ id: '1', answer: 'B', distractor_rationales: { A: 'Đó là số năm.' } }],
      initial_answer_results: [{ id: '1', submitted_answer: 'A', is_correct: false }], answer_results: [{ id: '1', submitted_answer: 'B', is_correct: true }],
      progress: { completed_stages: STEPS, sections: [], answers: [] },
    }
    : { requires_guided_retry: true, answer_results: [{ id: '1', submitted_answer: 'A', is_correct: false }] });
  open(LESSON_URL);
  fireEvent.click(await screen.findByLabelText('A. ten'));
  press('Nộp bước Listening (1/1)');
  expect(await screen.findByText('Còn 1 câu chưa đúng.')).toBeTruthy();
  expect(document.body.textContent).not.toContain('Đáp án: ');
  expect(button('Nộp câu đã sửa và xem đáp án')).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByLabelText('B. two'));
  press('Nộp câu đã sửa và xem đáp án');
  expect(await screen.findByText('Đó là số năm.')).toBeTruthy();
  press('Xem phân tích Writing');
  expect(await screen.findByText('Phần này để đọc tham khảo, không nộp bài ở đây.')).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('lesson: a closed assignment says so, and a failed load can be tried again without leaving the error on screen', async () => {
  replies['/api/advanced-vocab/lessons/bank-1'] = new Error('down');
  open(LESSON_URL);
  const retry = await screen.findByRole('button', { name: 'Thử lại' });
  replies['/api/advanced-vocab/lessons/bank-1'] = lesson([], { accepting: false });
  fireEvent.click(retry);
  expect(await screen.findByText('Bài này chỉ còn xem lại.')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('lesson: a failed rewrite save moves the focus to the error above the form and keeps what was typed', async () => {
  replies['/api/advanced-vocab/lessons/bank-1'] = lesson(STEPS.slice(0, 4));
  writeReply = () => { throw new Error('down'); };
  open(LESSON_URL);
  const field = await screen.findByRole('textbox') as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: 'Parental strictness matters.' } });
  const send = screen.getAllByRole('button').find((item) => /mẫu|Lưu|Nộp/.test(item.textContent ?? '')) as HTMLButtonElement;
  send.focus();
  fireEvent.click(send);
  const alert = (await screen.findByText('Thao tác vừa rồi chưa lưu được.')).closest('[role="alert"]') as HTMLElement;
  await waitFor(() => expect(document.activeElement?.contains(alert)).toBe(true));
  expect(document.activeElement).not.toBe(document.body);
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Parental strictness matters.');
  expect(writes).toHaveLength(1);
});

it('lesson: a lesson that cannot be opened puts the focus on the reason', async () => {
  replies['/api/advanced-vocab/lessons/bank-1'] = new Error('down');
  open(LESSON_URL);
  const alert = await screen.findByRole('alert');
  await waitFor(() => expect(document.activeElement).toBe(alert.parentElement));
});
