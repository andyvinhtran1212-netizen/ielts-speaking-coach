// UIBASE-0056 lane B4 (item 496): /listening/dictation/session and
// /listening/practice-run choose the old or the v2 tree once, before the
// learner can type, and a reload keeps what was typed.
import { useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
// One object per query string, as Next gives: a new one on every render would
// restart the page. `history.replaceState` tells the readers, as Next does.
const query = vi.hoisted(() => ({ text: '', value: new URLSearchParams(), readers: new Set<() => void>() }));
const store = vi.hoisted(() => ({ subscribe: (reader: () => void) => { query.readers.add(reader); return () => { query.readers.delete(reader); }; } }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => window.location.pathname,
  useSearchParams: () => useSyncExternalStore(store.subscribe, () => {
    if (query.text !== window.location.search) {
      query.text = window.location.search;
      query.value = new URLSearchParams(query.text);
    }
    return query.value;
  }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: '' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import DictationPage from '@/app/(authed-listening-dictation)/listening/dictation/session/page';
import PracticeRunPage from '@/app/(authed-listening-practice-run)/listening/practice-run/page';
import { LEARNER_TREE_WAIT_MS } from '@/components/learner/latched-learner-tree';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const RUN = '11111111-1111-4111-8111-111111111100';
const SESSION = '00000000-0000-4000-8000-000000000999';
const REFERENCES = ['Good morning.', 'I like tea.'];

let account: string;
let learnerV2: boolean;
let holdProfile: Promise<void> | null;
let calls: { method: string; path: string; body?: any }[];
let attempt: any;
let sectionCount: number;
let timed: boolean;
let report: any;
let failSubmit: boolean;
let failCheck: boolean;
let runAttempt: any;
let firstAnswers: Map<number, boolean>;
let runStatus: 'in_progress' | 'lost';
let loadError: (Error & { status?: number }) | null;

const profile = () => ({
  id: account, email: 'a@example.test', display_name: 'Minh Anh', avatar_url: null, role: 'student', is_active: true,
  onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: true, d1_enabled: true, d3_enabled: true, flashcard_enabled: true, vocab_curated_enabled: true,
  learner_v2_enabled: learnerV2, flags: { learner_v2: learnerV2 },
});

function grade(reference: string, typed: string) {
  const words = reference.split(' ');
  const right = typed === reference;
  return {
    score: right ? 1 : 0.5, is_correct: right, correct_words: right ? words.length : words.length - 1, total_words: words.length,
    grading_version: 'legacy-whitespace-v1', reference_sha256: null,
    diff: words.map((word, index) => (right || index
      ? { op: 'match', expected: word, actual: word }
      : { op: 'wrong', expected: word, actual: 'Bad' })),
  };
}

function save(body: any) {
  const rows = body.sentences.map((row: any, index: number) => ({
    sentence_idx: index, reference: REFERENCES[index], user_text: row.user_transcript, listen_count: 0, time_seconds: 0,
    ...grade(REFERENCES[index], row.user_transcript),
  }));
  const sum = (key: string) => rows.reduce((total: number, row: any) => total + row[key], 0);
  report = {
    session_id: SESSION, attempt_id: attempt.attempt_id, client_request_id: body.client_request_id, test_id: 'test-1', section_num: 1,
    grading_version: 'legacy-whitespace-v1', reference_sha256: null, total_sentences: rows.length,
    correct_count: rows.filter((row: any) => row.score >= 1).length, accuracy: sum('score') / rows.length,
    total_words: sum('total_words'), correct_words: sum('correct_words'), results: rows,
    error_trends: { op_counts: { miss: 0, wrong: 1, extra: 0 } },
  };
  return report;
}

const missing = () => Object.assign(new Error('Not found'), { status: 404 });

async function read(path: string) {
  if (path === '/auth/me') {
    if (holdProfile) await holdProfile;
    return profile();
  }
  calls.push({ method: 'GET', path });
  if (loadError) throw loadError;
  if (path.includes('capabilities')) return { new_start_versions: ['legacy-whitespace-v1'], readable_versions: ['legacy-whitespace-v1', 'lexical-v2'] };
  if (path.includes('/by-request/')) { if (report) return report; throw missing(); }
  if (path.includes('/dictation/session/')) { if (report) return { ...report, id: report.session_id }; throw missing(); }
  if (path.includes(`/${RUN}/practice-windows`)) return { test_id: RUN, windows: { 1: { start: 3, end: 8 }, 2: { start: 9, end: 14 } } };
  if (path.includes(`/${RUN}/attempts/in-progress`)) return { attempt: runAttempt };
  if (path.includes('/tests/attempts/')) {
    if (runStatus === 'lost') throw new Error('offline');
    return { attempt_id: 'run-1', status: 'in_progress' };
  }
  if (path.includes(`/tests/${RUN}`)) {
    return {
      id: RUN, test_id: 'P-1', test_type: 'practice', title: 'Numbers Practice', audio_url: 'https://audio.test/p.mp3', audio_duration_seconds: 30,
      sections: [{ section_num: 1, exercises: [{ payload: { instruction: 'Complete the notes.', questions: [
        { q_num: 1, prompt: 'The number is ____.' }, { q_num: 2, prompt: 'Which colour?', options: [{ letter: 'A', text: 'Blue' }, { letter: 'B', text: 'Red' }] },
      ] } }] }],
    };
  }
  if (path.includes('/in-progress')) return { attempt };
  if (path.startsWith('/api/listening/tests/test-1')) {
    return {
      id: 'test-1', title: 'Station talk', audio_url: 'https://audio.test/d.mp3', audio_duration_seconds: 20,
      sections: Array.from({ length: sectionCount }, (_, index) => ({
        section_num: index + 1, title: `Section ${index + 1}`, sentences: REFERENCES,
        timings: timed ? [{ start: 1, end: 3 }, { start: 4, end: 7 }] : [null, null], cue_start: timed ? null : 452.6, hints: [['Helen'], []],
      })),
    };
  }
  return {};
}

async function write(path: string, body: any) {
  calls.push({ method: 'POST', path, body });
  if (path.endsWith('/practice')) return grade(REFERENCES[Number(path.split('/').at(-2))], body.user_transcript);
  if (path.includes('/sentences/')) {
    const index = Number(path.split('/').at(-1));
    return { attempt_id: attempt.attempt_id, sentence_idx: index, ...grade(REFERENCES[index], body.user_transcript) };
  }
  if (path.endsWith('/dictation/session')) {
    if (failSubmit) throw Object.assign(new Error('offline'), { status: 503 });
    return save(body);
  }
  if (path.endsWith('/check')) {
    if (failCheck) throw new Error('offline');
    const base = { q_num: body.q_num, recorded: !body.reveal, answered_before: false, audio_window: null };
    if (body.reveal) return { ...base, correct: false, canonical_correct: false, revealed: true, expected: 'nineteen', alternatives: ['19'], solution: { why: 'Nhấn âm sau.' } };
    const right = ['nineteen', 'A'].includes(body.user_answer);
    const first = !firstAnswers.has(body.q_num);
    if (first) firstAnswers.set(body.q_num, right);
    return { ...base, correct: right, canonical_correct: firstAnswers.get(body.q_num), recorded: first, answered_before: !first };
  }
  if (path.endsWith('/submit')) {
    if (failSubmit) throw new Error('offline');
    return { attempt_id: 'run-1', score: 1, max_score: 2, per_question: [{ q_num: 1, correct: false, expected: 'nineteen', user_answer: 'ninety' }, { q_num: 2, correct: true, expected: 'A', user_answer: 'A' }] };
  }
  if (path.endsWith(`/${RUN}/attempts`)) { runAttempt = { attempt_id: 'run-1', started_at: '2026-12-22T00:00:00Z', answers: [] }; return { attempt_id: 'run-1', status: 'in_progress' }; }
  throw new Error(`Unexpected POST ${path}`);
}

function signIn(id: string) {
  account = id;
  auth.user = { id };
  setAuthMeAccount(id);
  const session = { access_token: `tok-${id}`, user: { id } };
  (window as { getSupabase?: unknown }).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session } }) } });
}

beforeAll(async () => {
  await import('@/components/learner/listening-session/dictation-session-v2');
  await import('@/components/learner/listening-session/practice-run-v2');
}, 30_000);

beforeEach(() => {
  // jsdom has no dialog methods.
  const dialog = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  dialog.showModal = function showModal(this: HTMLDialogElement) { this.setAttribute('open', ''); };
  dialog.close = function close(this: HTMLDialogElement) { this.removeAttribute('open'); };
  const replaceState = History.prototype.replaceState;
  vi.spyOn(window.history, 'replaceState').mockImplementation((...args) => {
    replaceState.apply(window.history, args);
    query.readers.forEach((reader) => reader());
  });
  learnerV2 = true;
  holdProfile = null;
  calls = [];
  sectionCount = 1;
  timed = true;
  report = null;
  failSubmit = false;
  failCheck = false;
  loadError = null;
  runStatus = 'in_progress';
  runAttempt = null;
  firstAnswers = new Map();
  attempt = {
    attempt_id: 'attempt-1', test_id: 'test-1', section_num: 1, status: 'in_progress', renderer_affinity: 'next',
    grading_version: 'legacy-whitespace-v1', reference_sha256: null, started_at: '2026-12-22T00:00:00Z', answers: [],
    units: [{ text: REFERENCES[0], start: 1, end: 3, hints: ['Helen'] }, { text: REFERENCES[1], start: 4, end: 7, hints: [] }],
  };
  signIn(A);
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { base: 'https://api.test', get: vi.fn(read), getWith: vi.fn(read), post: vi.fn(async () => ({ renderer_affinity: 'next' })), postWith: vi.fn(write) },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

const PAGES = {
  dictation: { url: '/listening/dictation/session?test_id=test-1&section=1', Page: DictationPage, title: 'Station talk', shell: '.dict-next-shell' },
  practice: { url: `/listening/practice-run?id=${RUN}`, Page: PracticeRunPage, title: 'Numbers Practice', shell: '.lpr-next-shell' },
};
type Name = keyof typeof PAGES;
const NAMES = Object.keys(PAGES) as Name[];

function open(name: Name, url = PAGES[name].url) {
  window.history.replaceState(null, '', url);
  const { Page } = PAGES[name];
  return render(<Page />);
}
const box = (name: string) => screen.findByLabelText(name) as Promise<HTMLTextAreaElement>;
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const player = (root: HTMLElement) => root.querySelector('audio-player') as HTMLElement & { reset?: () => void; play?: () => void };
const posts = (ending: string) => calls.filter((call) => call.method === 'POST' && call.path.endsWith(ending));

async function finishWithOneWrong() {
  type(await box('Gõ lại câu 1'), 'Good morning.');
  await press('Kiểm tra câu này');
  await press('Câu tiếp theo');
  type(await box('Gõ lại câu 2'), 'Bad like tea.');
  await press('Kiểm tra câu này');
  await press('Xem tổng kết');
}

it.each(NAMES)('%s: flag on draws one v2 page with a way back to the old one', async (name) => {
  const { url, title } = PAGES[name];
  const { container } = open(name);
  expect(await screen.findByRole('heading', { level: 1, name: title })).toBeTruthy();
  expect(container.querySelectorAll('main')).toHaveLength(1);
  expect(container.querySelectorAll('h1')).toHaveLength(1);
  expect(container.querySelector('aver-chrome')).toBeNull();
  expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toBe(`${url}&view=all`);
});

it.each(NAMES)('%s: flag off and ?view=all keep the old page', async (name) => {
  const { url, shell } = PAGES[name];
  learnerV2 = false;
  const off = open(name);
  await waitFor(() => expect(off.container.querySelector(shell)).toBeTruthy());
  expect(off.container.querySelector('.av2-root')).toBeNull();
  cleanup();
  learnerV2 = true;
  const forced = open(name, `${url}&view=all`);
  await waitFor(() => expect(forced.container.querySelector(shell)).toBeTruthy());
  expect(forced.container.querySelector('.av2-root')).toBeNull();
});

it('a profile that arrives after typing keeps the old page, the text and one started run', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let answer = () => {};
  holdProfile = new Promise<void>((resolve) => { answer = resolve; });
  const { container } = open('practice');
  expect(container.querySelector('input')).toBeNull();
  expect(calls).toHaveLength(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_TREE_WAIT_MS); });
  type(await box('Câu trả lời câu 1'), 'nine');
  await act(async () => { answer(); await vi.advanceTimersByTimeAsync(50); });
  expect((await box('Câu trả lời câu 1')).value).toBe('nine');
  expect(container.querySelector('.av2-root')).toBeNull();
  expect(posts(`/${RUN}/attempts`)).toHaveLength(1);
});

it('dictation: a reload keeps the sentence being typed, and a graded sentence keeps no draft', async () => {
  const first = open('dictation');
  type(await box('Gõ lại câu 1'), 'Good mor');
  first.unmount();

  open('dictation');
  await waitFor(async () => expect((await box('Gõ lại câu 1')).value).toBe('Good mor'));
  type(await box('Gõ lại câu 1'), 'Good morning.');
  await press('Kiểm tra câu này');
  await screen.findByText('Đúng 2 trên 2 từ.');
  await waitFor(() => expect(sessionStorage.length).toBe(0));
});

it('practice run: a reload on the second question keeps its text only for the same learner', async () => {
  runAttempt = { attempt_id: 'run-1', started_at: '2026-12-22T00:00:00Z', answers: [{ q_num: 1, user_answer: 'nineteen' }] };
  const first = open('practice');
  fireEvent.click(await screen.findByRole('radio', { name: 'B. Red' }));
  first.unmount();
  const again = open('practice');
  await waitFor(() => expect((screen.getByRole('radio', { name: 'B. Red' }) as HTMLInputElement).checked).toBe(true));

  signIn(B);
  again.rerender(<PracticeRunPage />);
  await waitFor(() => expect((screen.getByRole('radio', { name: 'B. Red' }) as HTMLInputElement).checked).toBe(false));
});

it('practice run: the draft of the first question comes back too', async () => {
  const first = open('practice');
  type(await box('1. The number is ____.'), 'nine');
  first.unmount();
  open('practice');
  await waitFor(async () => expect((await box('1. The number is ____.')).value).toBe('nine'));
  expect(posts(`/${RUN}/attempts`)).toHaveLength(1);
});

it('dictation: with no clip per sentence it says where the section starts and which sentence comes just before', async () => {
  timed = false;
  attempt.units = attempt.units.map((unit: any) => ({ ...unit, start: null, end: null }));
  open('dictation');
  fireEvent.change(await screen.findByLabelText('Gõ lại câu 1'), { target: { value: 'Good morning.' } });
  expect(document.body.textContent).toContain('Phần này bắt đầu khoảng 7:32. Nghe hết câu 1 thì bấm dừng');
  expect(document.body.textContent).not.toContain('Câu cần chép nằm ngay sau');
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu này' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Câu tiếp theo' }));
  await screen.findByLabelText('Gõ lại câu 2');
  expect(document.body.textContent).toContain('Phần này bắt đầu khoảng 7:32. Nghe hết câu 2 thì bấm dừng');
  expect(screen.getByText('Good morning.').closest('p')!.textContent).toBe('Câu cần chép nằm ngay sau câu 1: Good morning.');
  expect(document.body.textContent).not.toContain(REFERENCES[1]);
});

it('dictation: another account on the same page never sees the text of the first', async () => {
  const view = open('dictation');
  type(await box('Gõ lại câu 1'), 'private to A');
  signIn(B);
  view.rerender(<DictationPage />);
  await waitFor(async () => expect((await box('Gõ lại câu 1')).value).toBe(''));
  expect(posts('/sentences/0')).toHaveLength(0);
});

it('dictation: Ctrl+Enter checks and goes on, Alt+R replays the sentence, focus follows the work', async () => {
  const { container } = open('dictation');
  const field = await box('Gõ lại câu 1');
  const audio = player(container);
  audio.reset = vi.fn();
  audio.play = vi.fn();
  expect(audio.getAttribute('segment-start')).toBe('1');
  expect(field.getAttribute('aria-keyshortcuts')).toContain('Alt+R');
  fireEvent.keyDown(field, { key: 'r', code: 'KeyR', altKey: true });
  expect(audio.play).toHaveBeenCalledTimes(1);

  fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
  expect((await screen.findByRole('alert')).textContent).toContain('Hãy gõ câu trả lời');
  type(field, 'Bad morning.');
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
  await screen.findByText('Đúng 1 trên 2 từ.');
  expect(field.readOnly).toBe(true);
  fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
  const second = await box('Gõ lại câu 2');
  await waitFor(() => expect(document.activeElement).toBe(second));
  expect(player(container)).toBe(audio);
  expect(audio.getAttribute('segment-start')).toBe('4');
  expect(posts('/sentences/0')).toHaveLength(1);
});

it('dictation: the summary shows the saved numbers and retrying a wrong sentence leaves them alone', async () => {
  open('dictation');
  await finishWithOneWrong();
  await screen.findByText(/Đã lưu\. Mở lại/);
  expect(posts('/dictation/session')).toHaveLength(1);
  expect(screen.getByText('Lỗi theo từ: Thiếu 0 · Sai 1 · Thừa 0.')).toBeTruthy();
  expect(await screen.findAllByRole('button', { name: /^Báo lỗi câu/ })).toHaveLength(2);

  await press('Luyện lại 1 câu còn sai');
  type(await box('Gõ lại câu 2'), 'I like tea.');
  await press('Kiểm tra câu này');
  await press('Xem kết quả luyện lại');
  expect(await screen.findByRole('heading', { name: 'Lần này đúng hoàn toàn 1 trên 1 câu' })).toBeTruthy();
  expect(posts('/sentences/1/practice')).toHaveLength(1);
  expect(posts('/sentences/1')).toHaveLength(1);
  await press('Về tổng kết');
  expect(await screen.findByRole('button', { name: 'Luyện lại 1 câu còn sai' })).toBeTruthy();
  expect(posts('/dictation/session')).toHaveLength(1);
});

it('dictation: a result that was not saved is said so and sent again with the same request', async () => {
  failSubmit = true;
  open('dictation');
  await finishWithOneWrong();
  expect((await screen.findByRole('alert')).textContent).toContain('Kết quả chưa được máy chủ xác nhận');
  expect(screen.queryByText(/Đã lưu\. Mở lại/)).toBeNull();
  failSubmit = false;
  await press('Gửi lại và xác nhận');
  await screen.findByText(/Đã lưu\. Mở lại/);
  const ids = posts('/dictation/session').map((call) => call.body.client_request_id);
  expect(ids.length).toBeGreaterThan(1);
  expect(new Set(ids).size).toBe(1);
});

it('dictation: a test with several sections asks which one first', async () => {
  sectionCount = 2;
  open('dictation', '/listening/dictation/session?test_id=test-1');
  await press('Làm phần này: Section 1');
  expect(await box('Gõ lại câu 1')).toBeTruthy();
  await press('Chọn phần khác');
  expect(await screen.findByRole('button', { name: 'Làm phần này: Section 2' })).toBeTruthy();
});

it('dictation: a load failure can be tried again and never shows the raw status', async () => {
  loadError = Object.assign(new Error('HTTP 500'), { status: 500 });
  open('dictation');
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).not.toContain('HTTP 500');
  loadError = null;
  await press('Thử lại');
  expect(await box('Gõ lại câu 1')).toBeTruthy();
});

it('practice run: a miss loops the clip, two misses offer the answer, the summary counts first answers', async () => {
  const { container } = open('practice');
  const field = await box('1. The number is ____.');
  const audio = player(container);
  expect(audio.getAttribute('segment-start')).toBe('3');
  expect(audio.hasAttribute('auto-loop')).toBe(false);
  type(field, 'ninety');
  fireEvent.keyDown(field, { key: 'Enter' });
  await screen.findByText('Chưa đúng.');
  expect(audio.getAttribute('auto-loop')).toBe('true');
  expect(screen.queryByRole('button', { name: 'Xem đáp án' })).toBeNull();
  type(field, 'ninety one');
  await press('Kiểm tra');
  await press('Xem đáp án');
  expect(await screen.findByText('nineteen')).toBeTruthy();
  expect(screen.getByText('Nhấn âm sau.')).toBeTruthy();
  await press('Nghe cả bài');
  expect(audio.hasAttribute('segment-start')).toBe(false);
  await press('Câu tiếp theo');
  await screen.findByRole('group', { name: '2. Which colour?' });
  expect(player(container)).toBe(audio);
  expect(audio.getAttribute('segment-start')).toBe('9');
  fireEvent.click(screen.getByRole('radio', { name: 'A. Blue' }));
  await press('Kiểm tra');
  await press('Xem tổng kết');
  expect(await screen.findByRole('heading', { name: 'Đúng 1 trên 2 câu ngay lần đầu' })).toBeTruthy();
  const rows = within(screen.getByRole('list', { name: 'Kết quả từng câu' })).getAllByRole('listitem');
  expect(rows.map((row) => row.textContent)).toEqual(['Câu 1Chưa đúngĐáp án: nineteen', 'Câu 2ĐúngĐáp án: A']);
  expect(sessionStorage.length).toBe(0);
});

it('practice run: a check without an answer from the server locks the box and sends the same answer again', async () => {
  open('practice');
  const field = await box('1. The number is ____.');
  type(field, 'nineteen');
  failCheck = true;
  screen.getByRole('button', { name: 'Kiểm tra' }).focus();
  await press('Kiểm tra');
  const alert = await screen.findByRole('alert');
  await waitFor(() => expect(alert.parentElement).toBe(document.activeElement));
  expect((field as unknown as HTMLInputElement).readOnly).toBe(true);
  expect(screen.queryByRole('button', { name: 'Kiểm tra' })).toBeNull();
  failCheck = false;
  await press('Chấm lại câu trả lời này');
  await screen.findByRole('button', { name: 'Câu tiếp theo' });
  expect(posts('/check').map((call) => call.body.user_answer)).toEqual(['nineteen', 'nineteen']);
});

it.each(['in_progress', 'lost'] as const)('practice run: a submit that fails while the run is %s offers only what is safe', async (state) => {
  runStatus = state;
  runAttempt = { attempt_id: 'run-1', started_at: '2026-12-22T00:00:00Z', answers: [{ q_num: 1, user_answer: 'nineteen' }] };
  open('practice');
  fireEvent.click(await screen.findByRole('radio', { name: 'A. Blue' }));
  await press('Kiểm tra');
  failSubmit = true;
  await press('Xem tổng kết');
  if (state === 'lost') {
    expect(await screen.findByRole('button', { name: 'Kiểm tra lại' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Nộp lại' })).toBeNull();
    return;
  }
  failSubmit = false;
  await press('Nộp lại');
  expect(await screen.findByRole('heading', { name: 'Đúng 1 trên 2 câu ngay lần đầu' })).toBeTruthy();
});

it('dictation: a saved session opened by its link has the report and can flag a sentence, not a new attempt', async () => {
  save({ client_request_id: 'r', sentences: [{ user_transcript: 'Good morning.' }, { user_transcript: 'Bad like tea.' }] });
  const { container } = open('dictation', `/listening/dictation/session?session_id=${SESSION}`);
  await screen.findByText(/Đã lưu\. Mở lại/);
  expect(container.querySelector('.dict-next-shell')).toBeNull();
  expect(screen.queryByRole('button', { name: /Luyện lại/ })).toBeNull();
  await press('Báo lỗi câu 2');
  const dialog = await screen.findByRole('dialog', { name: 'Báo lỗi câu 2' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi báo lỗi' }));
  expect(within(dialog).getByRole('alert').textContent).toContain('Chọn loại lỗi hoặc nhập mô tả.');
  fireEvent.click(within(dialog).getByRole('radio', { name: 'Câu gốc sai' }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi báo lỗi' }));
  const sent = await screen.findByRole('button', { name: 'Đã báo lỗi câu 2' });
  expect((sent as HTMLButtonElement).disabled).toBe(true);
  expect(window.api.post).toHaveBeenCalledWith('/api/listening/tests/dictation/flag', {
    test_id: 'test-1', section_num: 1, sentence_idx: 1, category: 'transcript_wrong', note: null,
  });
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  cleanup();
  const forced = open('dictation', `/listening/dictation/session?session_id=${SESSION}&view=all`);
  await waitFor(() => expect(forced.container.querySelector('.dict-next-shell')).toBeTruthy());
});

it('dictation: an attempt of the removed page is said to be closed, with a way out', async () => {
  Object.assign(window.api, { post: vi.fn(async () => ({ renderer_affinity: 'legacy' })) });
  open('dictation');
  expect(await screen.findByText('Lượt làm này thuộc phiên bản cũ')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Về Listening' }).getAttribute('href')).toBe('/listening');
  expect(screen.queryByRole('textbox')).toBeNull();
});

const CLASS_ITEM = '00000000-0000-4000-8000-0000000000c1';
it.each([
  ['from=full', 'Về danh sách đề', '/listening/tests', 'Đề Listening đầy đủ'],
  ['from=mini', 'Về danh sách đề', '/listening/mini-test', 'Mini test Listening'],
  ['from=drill', 'Về danh sách đề', '/listening/skills', 'Luyện theo dạng câu hỏi'],
  ['from=https://evil.test', 'Về Listening', '/listening', null],
  ['from=full&from=mini', 'Về Listening', '/listening', null],
  [`from=mini&class_item=${CLASS_ITEM}`, 'Về lớp của tôi', '/course/assigned', null],
])('dictation opened with %s goes back to the right page from every screen', async (extra, label, href, crumb) => {
  const url = `${PAGES.dictation.url}&${extra}`;
  const wayBack = async () => expect((await screen.findByRole('link', { name: label })).getAttribute('href')).toBe(href);

  loadError = Object.assign(new Error('boom'), { status: 500 });
  open('dictation', url);
  expect(await screen.findByText('Chưa mở được bài.')).toBeTruthy();
  await wayBack();
  cleanup();

  loadError = Object.assign(new Error('Đề Cambridge chỉ dành cho học viên đang thuộc lớp.'), { status: 403 });
  open('dictation', url);
  await wayBack();
  expect(screen.queryByText('Chưa mở được bài.')).toBeNull();
  cleanup();

  loadError = null;
  const post = window.api.post;
  Object.assign(window.api, { post: vi.fn(async () => ({ renderer_affinity: 'legacy' })) });
  open('dictation', url);
  expect(await screen.findByText('Lượt làm này thuộc phiên bản cũ')).toBeTruthy();
  await wayBack();
  cleanup();

  Object.assign(window.api, { post });
  open('dictation', url);
  await finishWithOneWrong();
  expect(await screen.findByRole('heading', { name: /^Tổng kết:/ })).toBeTruthy();
  await wayBack();
  if (crumb) expect(screen.getByRole('link', { name: crumb }).getAttribute('href')).toBe(href);
  else expect(screen.queryByRole('link', { name: /Mini test Listening|Đề Listening đầy đủ/ })).toBeNull();
});

it.each(NAMES)('%s: a Cambridge test outside the class is closed, not broken', async (name) => {
  loadError = Object.assign(new Error('Đề Cambridge chỉ dành cho học viên đang thuộc lớp.'), { status: 403 });
  open(name);
  expect(await screen.findByText('Đề này chưa mở cho bạn')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
});

it.each<[Name, string, string]>([
  ['dictation', PAGES.dictation.url, 'https://audio.test/d.mp3'],
  ['dictation', `${PAGES.dictation.url}&class_item=${SESSION}`, 'https://audio.test/d.mp3'],
  ['practice', PAGES.practice.url, 'https://audio.test/p.mp3'],
])('%s %s: the player knows where to read a new audio address', async (name, url, address) => {
  const { container } = open(name, url);
  await waitFor(() => expect(player(container)).toBeTruthy());
  const refetch = player(container).getAttribute('refetch-url')!;
  expect(refetch.includes(`class_item=${SESSION}`)).toBe(url.includes('class_item'));
  expect((await window.api.get<{ audio_url: string }>(refetch)).audio_url).toBe(address);
});
