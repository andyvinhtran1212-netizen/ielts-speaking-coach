// UIBASE-0056 lane B3 (item 486): /listening/dictation, /gist, /tf and /mcq
// choose the old or the v2 tree once, before the learner can type or submit.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/listening/mcq',
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
// One object: a new user on every render would restart every effect that depends on it.
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'a@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import DictationPage from '@/app/(authed-listening)/listening/(standalone-exercises)/dictation/page';
import GistPage from '@/app/(authed-listening)/listening/(standalone-exercises)/gist/page';
import McqPage from '@/app/(authed-listening)/listening/(standalone-exercises)/mcq/page';
import TrueFalsePage from '@/app/(authed-listening)/listening/(standalone-exercises)/tf/page';
import { LEARNER_TREE_WAIT_MS } from '@/components/learner/latched-learner-tree';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

const ID = 'content-1';
const ROUTES = { dictation: DictationPage, gist: GistPage, tf: TrueFalsePage, mcq: McqPage };
type Route = keyof typeof ROUTES;
const PAGES: { page: Route; title: string }[] = [
  { page: 'dictation', title: 'Chép chính tả' },
  { page: 'gist', title: 'Nghe ý chính' },
  { page: 'tf', title: 'Đúng / Sai' },
  { page: 'mcq', title: 'Trắc nghiệm' },
];
const PAYLOADS: Record<string, object> = {
  gist: { prompt_text: 'What is the announcement about?' },
  true_false: { statements: [{ idx: 0, text: 'The museum opens at 9.' }, { idx: 1, text: 'Tickets are free.' }] },
  mcq: { questions: [{ idx: 0, stem: 'Why was he late?', options: ['Train', 'Rain', 'Traffic', 'Bus'] }] },
};
const CONTENT = { id: ID, title: 'Station announcement', audio_signed_url: 'https://audio.test/a.mp3', audio_duration_seconds: 42 };

let learnerV2: boolean;
let profileId: string;
let holdProfile: Promise<void> | null;
let reads: string[];
let writes: any[];
let failLoad: (Error & { status?: number; detail?: string }) | null;
let writeReply: (body: any) => unknown;
let noExercise: boolean;

const profile = () => ({
  id: profileId, email: 'a@example.test', display_name: 'Minh Anh', avatar_url: null, role: 'student', is_active: true,
  onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: true, d1_enabled: true, d3_enabled: true, flashcard_enabled: true, vocab_curated_enabled: true,
  learner_v2_enabled: learnerV2, flags: { learner_v2: learnerV2 },
});

function grade(body: any) {
  const base = { attempt_id: `a-${writes.length}`, exercise_id: body.exercise_id, mode: body.mode, is_first_attempt: writes.length === 1 };
  if (body.mode === 'gist') return { ...base, score: 76, is_correct: false, ai_used: false, feedback: 'Keep the main idea.', keyword_matches: ['station', 'delay'] };
  if (body.mode === 'dictation') {
    const right = body.user_transcript === 'Good morning';
    return {
      ...base, segment_idx: body.segment_idx, score: right ? 1 : 0.5, correct_words: right ? 2 : 1, total_words: 2, is_correct: right,
      diff: [{ op: 'match', expected: 'Good', actual: 'Good' }, right ? { op: 'match', expected: 'morning', actual: 'morning' } : { op: 'wrong', expected: 'morning', actual: 'evening' }],
    };
  }
  if (body.mode === 'mcq') return { ...base, score: 0, correct: 0, total: 1, is_correct: false, details: [{ idx: 0, actual_idx: body.mcq_answers[0], is_correct: false }] };
  return {
    ...base, score: 0.5, correct: 1, total: 2, is_correct: false,
    details: [{ idx: 0, actual: body.answers[0], is_correct: true }, { idx: 1, actual: body.answers[1], is_correct: false }],
  };
}

beforeAll(async () => { await import('@/components/learner/listening-drill/listening-drill-v2'); }, 30_000);

beforeEach(() => {
  learnerV2 = true;
  profileId = 'learner-1';
  auth.user = { id: 'learner-1', email: 'a@example.test' };
  holdProfile = null;
  reads = [];
  writes = [];
  failLoad = null;
  noExercise = false;
  writeReply = grade;
  setAuthMeAccount('learner-1');
  const session = { access_token: 'tok', user: { id: 'learner-1' } };
  (window as { getSupabase?: unknown }).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session } }) } });
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn() } });
  const read = async (path: string) => {
    if (path === '/auth/me') {
      if (holdProfile) await holdProfile;
      return profile();
    }
    if (!path.startsWith('/api/listening/')) return {};
    reads.push(path);
    if (failLoad) throw failLoad;
    if (path.endsWith('/boot')) {
      return {
        content: { ...CONTENT, accent_tag: 'british', cefr_level: 'B1' },
        exercises: noExercise ? [] : [{ id: 'ex-1', content_id: ID, exercise_type: 'dictation', segments: [{ idx: 0, start_sec: 1, end_sec: 4 }, { idx: 1, start_sec: 5, end_sec: 8 }] }],
      };
    }
    if (path.startsWith('/api/listening/content/')) return CONTENT;
    const mode = new URLSearchParams(path.split('?')[1]).get('exercise_type') as string;
    return { exercises: noExercise ? [] : [{ id: 'ex-1', content_id: ID, exercise_type: mode, payload: PAYLOADS[mode] }] };
  };
  const write = async (_path: string, body: any) => {
    writes.push(body);
    const value = writeReply(body);
    if (value instanceof Error) throw value;
    return value;
  };
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { base: 'https://api.test', get: vi.fn(read), getWith: vi.fn(read), post: vi.fn(async () => ({})), postWith: write },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

function open(page: Route, query = `?content_id=${ID}`) {
  window.history.replaceState(null, '', `/listening/${page}${query}`);
  const Page = ROUTES[page];
  return render(<Page />);
}
/** Another learner signs in on the same page, with the URL left as it was. */
function signInAs(id: string) {
  auth.user = { id, email: 'b@example.test' };
  profileId = id;
  setAuthMeAccount(id);
  const session = { access_token: `tok-${id}`, user: { id } };
  (window as { getSupabase?: unknown }).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session } }) } });
}

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const player = (root: HTMLElement) => root.querySelector('audio-player') as HTMLElement;

it.each(PAGES)('$page: flag on draws one v2 page and reads the recording once', async ({ page, title }) => {
  const { container } = open(page);
  expect(await screen.findByRole('heading', { level: 1, name: title })).toBeTruthy();
  expect(await screen.findByText('Station announcement')).toBeTruthy();
  expect(container.querySelectorAll('main')).toHaveLength(1);
  expect(container.querySelector('aver-chrome')).toBeNull();
  expect(new Set(reads).size).toBe(reads.length);
  expect(reads).toHaveLength(page === 'dictation' ? 1 : 2);
  const old = screen.getByRole('link', { name: 'Giao diện cũ' });
  expect(old.getAttribute('href')).toBe(`/listening/${page}?content_id=${ID}&view=all`);
});

it.each(PAGES)('$page: flag off and ?view=all keep the old page', async ({ page }) => {
  learnerV2 = false;
  const off = open(page);
  await waitFor(() => expect(off.container.querySelector('.lse-player')).toBeTruthy());
  expect(off.container.querySelector('aver-chrome')).toBeTruthy();
  cleanup();
  learnerV2 = true;
  const forced = open(page, `?content_id=${ID}&view=all`);
  await waitFor(() => expect(forced.container.querySelector('.lse-player')).toBeTruthy());
  expect(forced.container.querySelector('.av2-root')).toBeNull();
});

it('a profile that arrives after typing keeps the old page, the text and one attempt', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let answer = () => {};
  holdProfile = new Promise<void>((resolve) => { answer = resolve; });
  const { container } = open('gist');
  expect(container.querySelector('textarea')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_TREE_WAIT_MS); });
  const box = await screen.findByLabelText('Câu trả lời của bạn');
  fireEvent.change(box, { target: { value: 'My summary' } });
  await act(async () => { answer(); await vi.advanceTimersByTimeAsync(50); });
  expect((screen.getByLabelText('Câu trả lời của bạn') as HTMLTextAreaElement).value).toBe('My summary');
  expect(container.querySelector('.av2-root')).toBeNull();
  press('Kiểm tra');
  await screen.findByText(/76 \/ 100/);
  expect(writes).toHaveLength(1);
});

it.each([true, false])('another account signs in (learner_v2 %s): the exercise is read again and the text of the first is gone', async (on) => {
  learnerV2 = on;
  const view = open('gist');
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'private to A' } });
  const before = reads.length;

  signInAs('learner-2');
  view.rerender(<GistPage />);
  await waitFor(() => expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(''));
  expect(reads).toHaveLength(before * 2);
  expect(writes).toHaveLength(0);
});

it('mcq: asks for every answer, sends one attempt with the listen count, then says right or wrong', async () => {
  const { container } = open('mcq');
  await screen.findByRole('group', { name: '1. Why was he late?' });
  press('Kiểm tra');
  expect(screen.getByRole('alert').textContent).toContain('Bạn chưa chọn đáp án cho tất cả câu hỏi.');
  expect(writes).toHaveLength(0);

  fireEvent(player(container), new Event('av-audio-play'));
  fireEvent(player(container), new Event('av-audio-play'));
  expect(screen.getByText('Đã nghe 2 lần')).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: 'B. Rain' }));
  press('Kiểm tra');
  press('Đang chấm…');
  expect(await screen.findByText('Đúng 0 trên 1 câu.')).toBeTruthy();
  expect(writes).toEqual([{ exercise_id: 'ex-1', content_id: ID, mode: 'mcq', listen_count: 2, mcq_answers: [1] }]);
  expect(screen.getByText('Bạn chọn B.', { exact: false })).toBeTruthy();
  expect((screen.getByRole('radio', { name: 'B. Rain' }) as HTMLInputElement).disabled).toBe(true);

  press('Thử lại');
  expect(screen.queryByText('Đúng 0 trên 1 câu.')).toBeNull();
  expect((screen.getByRole('radio', { name: 'B. Rain' }) as HTMLInputElement).checked).toBe(false);
});

it('true/false: sends T, F and NG and never shows the answer key', async () => {
  open('tf');
  const first = await screen.findByRole('group', { name: '1. The museum opens at 9.' });
  fireEvent.click(within(first).getByRole('radio', { name: 'Đúng (T)' }));
  fireEvent.click(within(screen.getByRole('group', { name: '2. Tickets are free.' })).getByRole('radio', { name: 'Không có (NG)' }));
  press('Kiểm tra');
  expect(await screen.findByText('Đúng 1 trên 2 câu.')).toBeTruthy();
  expect(writes[0].answers).toEqual(['T', 'NG']);
  expect(screen.getByText('Bạn chọn NG.', { exact: false })).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/đáp án đúng/i);
});

it('gist: Ctrl+Enter submits once, the result names the keyword grading, and trying again keeps the text', async () => {
  open('gist');
  const box = await screen.findByLabelText('Tóm tắt của bạn') as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'A train is late.' } });
  fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
  fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
  expect(await screen.findByText('76 trên 100 điểm.')).toBeTruthy();
  expect(screen.getByText(/chấm theo từ khoá/)).toBeTruthy();
  expect(screen.getByText('station, delay')).toBeTruthy();
  expect(box.readOnly).toBe(true);
  expect(writes).toHaveLength(1);
  press('Thử lại');
  expect(box.value).toBe('A train is late.');
  expect(box.readOnly).toBe(false);
});

it('dictation: one save per sentence, Ctrl+Enter goes on, focus stays in the box, then the summary', async () => {
  const { container } = open('dictation');
  const box = await screen.findByLabelText('Gõ lại câu bạn vừa nghe') as HTMLTextAreaElement;
  expect(player(container).getAttribute('segment-start')).toBe('1');
  expect(player(container).getAttribute('segment-end')).toBe('4');
  fireEvent.change(box, { target: { value: 'Good evening' } });
  press('Kiểm tra câu này');
  expect(await screen.findByText('Đúng 1 trên 2 từ.')).toBeTruthy();
  expect(container.querySelector('del')?.textContent).toBe('evening');
  expect(writes[0]).toMatchObject({ mode: 'dictation', segment_idx: 0, user_transcript: 'Good evening' });

  fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
  expect(await screen.findByRole('heading', { level: 2, name: 'Câu 2 trên 2' })).toBeTruthy();
  expect(box.value).toBe('');
  expect(document.activeElement).toBe(box);
  expect(player(container).getAttribute('segment-start')).toBe('5');

  fireEvent.change(box, { target: { value: 'Good morning' } });
  press('Kiểm tra câu này');
  await screen.findByText('Đúng 2 trên 2 từ.');
  press('Xem kết quả');
  expect(await screen.findByRole('heading', { level: 2, name: 'Đúng hoàn toàn 1 trên 2 câu' })).toBeTruthy();
  expect(screen.getByText(/đúng 75% số từ/)).toBeTruthy();
  expect(writes).toHaveLength(2);
  fireEvent.click(screen.getByRole('tab', { name: 'Bản gỡ băng đầy đủ' }));
  expect(container.querySelector('del')?.textContent).toBe('evening');
  press('Làm lại từ đầu');
  expect(await screen.findByRole('heading', { level: 2, name: 'Câu 1 trên 2' })).toBeTruthy();
});

it('a save that fails says so, keeps the answer and is never repeated by itself', async () => {
  writeReply = () => new Error('secret backend detail');
  open('dictation');
  const box = await screen.findByLabelText('Gõ lại câu bạn vừa nghe') as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'Good' } });
  press('Kiểm tra câu này');
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Không xác nhận được kết quả');
  expect(alert.textContent).not.toContain('secret');
  expect(box.value).toBe('Good');
  expect(writes).toHaveLength(1);
});

it('a recording that will not play says so, keeps the answers and loads again on request', async () => {
  const { container } = open('mcq');
  fireEvent.click(await screen.findByRole('radio', { name: 'A. Train' }));
  const element = player(container);
  fireEvent(element, new Event('av-audio-error'));
  expect(screen.getByRole('alert').textContent).toContain('Chưa phát được bài nghe.');
  const setAttribute = vi.spyOn(element, 'setAttribute');
  press('Tải lại bài nghe');
  expect(setAttribute).toHaveBeenCalledWith('src', 'https://audio.test/a.mp3');
  expect(screen.queryByRole('alert')).toBeNull();
  expect((screen.getByRole('radio', { name: 'A. Train' }) as HTMLInputElement).checked).toBe(true);
});

it.each(PAGES)('$page: no recording, no exercise, a failed load with retry, and a locked Cambridge test', async ({ page }) => {
  open(page, '');
  expect(await screen.findByRole('heading', { name: 'Chưa chọn bài nghe' })).toBeTruthy();
  expect(reads).toHaveLength(0);
  cleanup();

  noExercise = true;
  open(page);
  expect(await screen.findByRole('link', { name: 'Chọn bài khác' })).toBeTruthy();
  cleanup();
  noExercise = false;

  failLoad = Object.assign(new Error('secret'), { status: 500 });
  open(page);
  expect((await screen.findByRole('alert')).textContent).toContain('Vui lòng thử lại.');
  failLoad = null;
  press('Thử lại');
  expect(await screen.findByText('Station announcement')).toBeTruthy();
  cleanup();

  failLoad = Object.assign(new Error('Đề Cambridge chỉ dành cho học viên đang thuộc lớp.'), { status: 403 });
  open(page);
  expect(await screen.findByRole('heading', { name: 'Đề này chưa mở cho bạn' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
});
