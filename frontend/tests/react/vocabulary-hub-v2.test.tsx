// UIBASE-0056 lane B7 (item 498): /vocabulary/hub, /vocabulary/sets/[setId] and
// /vocabulary/study/[sessionId] choose the old or the v2 tree. A set starts
// sessions and a session takes answers, so both are latched first.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const mocks = vi.hoisted(() => ({ auth: { status: 'signed-in', user: { id: 'learner-1', email: 'a@example.test' } } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => mocks.auth }));

import HubRoute from '@/app/(authed-vocabulary-hub)/vocabulary/hub/page';
import SetRoute from '@/app/(authed-vocabulary-hub)/vocabulary/sets/[setId]/page';
import StudyRoute from '@/app/(authed-vocabulary-hub)/vocabulary/study/[sessionId]/page';
import { LEARNER_TREE_WAIT_MS } from '@/components/learner/latched-learner-tree';
import { LEARNER_V2_HINT_PREFIX } from '@/components/learner/skill-hub/use-learner-v2';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

const card = (id: string, headword: string, gloss: string) => ({
  id, headword, slug: headword, category: 'education', gloss_vi: gloss, example: `We ${headword} skills.`, pronunciation: '',
  definition_en: '', level: 'B2', part_of_speech: 'v', audio_headword: '', audio_example: '',
});
const CARDS = [card('c1', 'acquire', 'tiếp thu'), card('c2', 'enrol', 'ghi danh'), card('c3', 'revise', 'ôn tập')];
const SET = {
  id: 's1', title: 'Giáo dục', description: 'Bộ từ lớp C2', status: 'published', version: 2, published_revision: 1, library: false,
  course_ids: ['k1'], cohort_ids: [], card_ids: ['c1', 'c2', 'c3'], due_count: 2, mode_counts: { flashcards: 3, learn: 3, cloze: 0, test: 3 },
  progress: [
    { card_id: 'c1', familiar: true, recall_correct: 1, recall_attempts: 1, review_count: 1, is_due: false },
    { card_id: 'c2', familiar: false, recall_correct: 0, recall_attempts: 0, review_count: 2, is_due: true },
  ],
};
const session = (id: string, mode: string, extra = {}) => ({
  id, set_id: 's1', title: 'Giáo dục', revision: 1, mode, answers: [] as any[], completed: false, correct: null,
  items: CARDS.map((item) => ({ card_id: item.id, prompt: item.gloss_vi, card: mode === 'flashcards' ? item : null })), ...extra,
});
const answer = (index: number, correct: boolean | null, value = '', rating: string | null = null) => ({
  index, answer: value, expected: CARDS[index].headword, correct, rating,
});

let replies: Record<string, unknown>;
let calls: string[];
let posts: Array<{ path: string; body: any }>;
let postReply: (path: string, body: any) => unknown;
let learnerV2: boolean;
let flashcards: boolean;
let holdProfile: Promise<void> | null;

beforeAll(async () => {
  await Promise.all([
    import('@/components/learner/learner-v2-waiting-frame'),
    import('@/components/learner/vocabulary/vocab-hub-v2'),
    import('@/components/learner/vocabulary/vocab-set-v2'),
    import('@/components/learner/vocabulary/vocab-study-v2'),
  ]);
}, 30_000);

beforeEach(() => {
  mocks.auth = { status: 'signed-in', user: { id: 'learner-1', email: 'a@example.test' } };
  calls = []; posts = []; learnerV2 = true; flashcards = true; holdProfile = null;
  postReply = () => new Error('no reply set');
  replies = {
    '/api/vocabulary-sets': {
      sets: [{ ...SET }, { ...SET, id: 's2', title: 'Môi trường', course_ids: ['k2'], due_count: 0, progress: [] }],
      courses: [{ id: 'k1', name: 'Lớp Nền tảng' }, { id: 'k2', name: 'Lớp 6.5' }], cohorts: [],
      sessions: [
        { id: 'l', set_id: 's1', title: 'Giáo dục', mode: 'learn', answered: 1, total: 3, completed: false, correct: null },
        { id: 'd', set_id: 's2', title: 'Môi trường', mode: 'test', answered: 3, total: 3, completed: true, correct: 2 },
      ],
    },
    '/api/vocabulary-sets/s1': { ...SET, cards: CARDS },
    '/api/vocabulary-sets/sessions/f': session('f', 'flashcards'),
    '/api/vocabulary-sets/sessions/l': session('l', 'learn', { answers: [answer(0, true, 'acquire')] }),
    '/api/vocabulary-sets/sessions/t': session('t', 'test'),
    '/api/student/home-summary': { skills: { vocabulary: { wallet_words: 68, quiz_words_mastered: 31, quiz_sessions: 9 } } },
    '/api/flashcards/due/count': { count: 12 },
    '/api/me/kp-mastery': { items: [] },
    '/api/vocabulary/categories': [{ title: 'Giáo dục', slug: 'education', article_count: 4 }],
  };
  setAuthMeAccount('learner-1');
  (window as { getSupabase?: unknown }).getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: `tok-${mocks.auth.user.id}` } } }) },
  });
  Element.prototype.scrollIntoView = vi.fn();
  const read = async (path: string) => {
    calls.push(path);
    if (path === '/auth/me') {
      if (holdProfile) await holdProfile;
      return {
        id: mocks.auth.user.id, email: 'a@example.test', display_name: 'Minh Anh', avatar_url: null, role: 'student', is_active: true,
        onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
        vocab_bank_enabled: true, d1_enabled: true, d3_enabled: true, flashcard_enabled: flashcards, vocab_curated_enabled: true,
        learner_v2_enabled: learnerV2, flags: { learner_v2: learnerV2 },
      };
    }
    const value = replies[path.split('?')[0]];
    if (value instanceof Error) throw value;
    return structuredClone(value ?? {});
  };
  const write = async (path: string, body: unknown) => {
    posts.push({ path, body: structuredClone(body) });
    const value = await postReply(path, body);
    if (value instanceof Error) throw value;
    return value;
  };
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(read), post: vi.fn(write), postWith: vi.fn(write) } });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
  vi.clearAllMocks();
});

async function routeFor(url: string): Promise<ReactElement> {
  const [, , kind, id] = url.split('?')[0].split('/');
  if (kind === 'hub') return <HubRoute />;
  // These two pages wrap an async server component in <Suspense>; run it here, as the server does.
  const page: ReactElement<{ children: ReactElement<any, (props: any) => Promise<ReactElement>> }> = kind === 'sets'
    ? SetRoute({ params: Promise.resolve({ setId: id }) })
    : StudyRoute({ params: Promise.resolve({ sessionId: id }) });
  const content = page.props.children;
  return content.type(content.props);
}
async function open(url: string, { hint = true } = {}) {
  if (hint) window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
  window.history.replaceState(null, '', url);
  return render(await routeFor(url));
}
const table = (name: string) => within(screen.getByRole('table', { name }));
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const headings = () => screen.getAllByRole('heading', { level: 2 }).map((item) => item.textContent);

const PAGES: Array<[string, string, string]> = [
  ['/vocabulary/hub', 'Từ vựng', '/api/vocabulary-sets'],
  ['/vocabulary/sets/s1', 'Giáo dục', '/api/vocabulary-sets/s1'],
  ['/vocabulary/study/l', 'Giáo dục', '/api/vocabulary-sets/sessions/l'],
];

it.each(PAGES)('%s: flag on shows one h1, one main, no old header, and a way back', async (url, title) => {
  const { container } = await open(url);
  await screen.findByRole('heading', { level: 1, name: title });
  expect(container.querySelectorAll('h1')).toHaveLength(1);
  expect(container.querySelectorAll('main')).toHaveLength(1);
  expect(container.querySelector('aver-chrome')).toBeNull();
  expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toBe(`${url}?view=all`);
});

it.each(PAGES)('%s: flag off, and ?view=all with the flag on, keep the old tree', async (url) => {
  learnerV2 = false;
  const off = await open(url);
  await waitFor(() => expect(off.container.querySelector('aver-chrome')).toBeTruthy());
  expect(screen.queryByRole('link', { name: 'Giao diện cũ' })).toBeNull();
  off.unmount();
  learnerV2 = true;
  const classic = await open(`${url}?view=all`);
  await waitFor(() => expect(classic.container.querySelector('aver-chrome')).toBeTruthy());
  expect(screen.queryByRole('link', { name: 'Giao diện cũ' })).toBeNull();
});

it.each(PAGES)('%s: a failed read says so without technical detail, and "Thử lại" reads again', async (url, _title, path) => {
  const good = replies[path];
  replies[path] = new Error('HTTP 500 secret detail');
  await open(url);
  const retry = await screen.findByRole('button', { name: 'Thử lại' });
  expect(document.body.textContent).not.toContain('secret detail');
  replies[path] = good;
  fireEvent.click(retry);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull());
  expect(await screen.findAllByText('Giáo dục')).toBeTruthy();
});

it('hub: a first visit with no remembered choice still reaches v2, with one /auth/me', async () => {
  // This page is the only reader of /auth/me (`role-source="page"`), so its own read must record the flag.
  await open('/vocabulary/hub', { hint: false });
  expect(await screen.findByRole('heading', { level: 1, name: 'Từ vựng' })).toBeTruthy();
  expect(calls.filter((path) => path === '/auth/me')).toHaveLength(1);
});

it('hub: due words per source are the counts the server gave, each with its own way in', async () => {
  await open('/vocabulary/hub');
  await screen.findByText('12 từ đến hạn');
  const due = table('Từ đến hạn ôn');
  expect(due.getAllByRole('row')).toHaveLength(3); // header, set, notebook: a set with nothing due is not listed
  expect(due.getByText('2 từ đến hạn')).toBeTruthy();
  expect(due.getByRole('link', { name: 'Ôn từ: Giáo dục' }).getAttribute('href')).toBe('/vocabulary/sets/s1');
  expect(due.getByRole('link', { name: 'Ôn từ: Sổ từ của bạn' }).getAttribute('href')).toBe('/vocabulary/flashcards/study?stack=auto:due');
  expect(screen.getByRole('link', { name: 'Tiếp tục học' }).getAttribute('href')).toBe('/vocabulary/study/l');
  expect(table('Phiên học gần đây').getByText('Đúng 2 trên 3 câu')).toBeTruthy();
  expect(calls).not.toContain('/api/vocabulary/categories');
});

it('hub: "nothing due" is said only when both answers are known', async () => {
  const none = 'Hôm nay không còn từ nào đến hạn ôn.';
  (replies['/api/vocabulary-sets'] as any).sets[0].due_count = 0;
  replies['/api/flashcards/due/count'] = new Error('500');
  await open('/vocabulary/hub');
  expect(await screen.findByText('Chưa tải được lịch ôn của sổ từ.')).toBeTruthy();
  expect(screen.queryByText(none, { exact: false })).toBeNull();
  replies['/api/flashcards/due/count'] = { count: 0 };
  fireEvent.click(button('Thử lại'));
  expect(await screen.findByText(none, { exact: false })).toBeTruthy();
});

it('hub: without the flashcard feature no notebook link is offered and its count is not asked', async () => {
  flashcards = false;
  await open('/vocabulary/hub');
  await screen.findByRole('link', { name: 'Điền từ vào câu' });
  expect(screen.queryByRole('link', { name: 'Mở sổ từ' })).toBeNull();
  expect(calls).not.toContain('/api/flashcards/due/count');
});

it('hub: failed personal numbers never read as zero', async () => {
  replies['/api/student/home-summary'] = new Error('500');
  await open('/vocabulary/hub');
  expect(await screen.findByText('Chưa tải được số liệu từ vựng của bạn.')).toBeTruthy();
  expect(screen.queryByText('Từ đã lưu')).toBeNull();
  expect(table('Bộ từ của lớp').getAllByRole('row')).toHaveLength(3);
});

it('hub: a learner without a class is not told about "your class"; the exam lists stay one click away', async () => {
  replies['/api/vocabulary-sets'] = { sets: [], courses: [], cohorts: [], sessions: [] };
  replies['/api/flashcards/due/count'] = { count: 0 };
  await open('/vocabulary/hub');
  expect(await screen.findByText(/^Hôm nay không còn từ nào đến hạn ôn\. .* trong Thư viện từ bên dưới\.$/)).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Bộ từ của lớp' })).toBeNull();
  expect(screen.queryByText('Lớp của bạn chưa có bộ từ nào')).toBeNull();
  expect(screen.getAllByRole('link').filter((link) => link.getAttribute('href') === '/vocabulary/exam')).toHaveLength(1);
});

it('hub: the class block stays for a class without sets, for open sets without a class and for a failed read', async () => {
  const cohort = { id: 'h1', name: 'Lớp tối', course_id: 'k1' };
  replies['/api/vocabulary-sets'] = { sets: [], courses: [], cohorts: [cohort], sessions: [] };
  await open('/vocabulary/hub');
  expect(await screen.findByText('Lớp của bạn chưa có bộ từ nào')).toBeTruthy();
  cleanup();

  replies['/api/vocabulary-sets'] = { sets: [{ ...SET, library: true, course_ids: [] }], courses: [], cohorts: [], sessions: [] };
  await open('/vocabulary/hub');
  expect(await screen.findByRole('link', { name: 'Mở bộ từ: Giáo dục' })).toBeTruthy();
  cleanup();

  replies['/api/vocabulary-sets'] = new Error('500');
  await open('/vocabulary/hub');
  expect(await screen.findByText('Chưa tải được bộ từ của lớp.')).toBeTruthy();
});

it('hub: the course filter narrows the class sets', async () => {
  await open('/vocabulary/hub');
  fireEvent.change(await screen.findByRole('combobox', { name: 'Khoá học' }), { target: { value: 'k2' } });
  const sets = table('Bộ từ của lớp');
  expect(sets.getByText('Môi trường')).toBeTruthy();
  expect(sets.queryByText('Giáo dục')).toBeNull();
});

it('hub: the old lookup tab link opens the library; otherwise it is read on demand', async () => {
  const first = await open('/vocabulary/hub?view=lookup');
  expect(await screen.findByRole('link', { name: 'Tra từ: Giáo dục' })).toBeTruthy();
  first.unmount();
  calls = [];
  await open('/vocabulary/hub');
  fireEvent.click(await screen.findByRole('button', { name: 'Xem theo chủ đề' }));
  expect((await screen.findByRole('link', { name: 'Tra từ: Giáo dục' })).getAttribute('href')).toBe('/vocabulary?cat=education');
  expect(calls.filter((path) => path === '/api/vocabulary/categories')).toHaveLength(1);
});

it('set: words say how they are known; a way to study without content has no button', async () => {
  await open('/vocabulary/sets/s1');
  await screen.findByText('Tự đánh giá nhớ · Đã trả lời đúng');
  expect(screen.getByText('Đến hạn ôn')).toBeTruthy();
  expect(screen.getByText('Chưa học')).toBeTruthy();
  expect(screen.getByText('Bộ này chưa đủ nội dung cho cách học này.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bắt đầu điền từ theo ngữ cảnh' })).toBeNull();
});

it('set: a start whose answer is lost is retried as the same start, and focus goes to the message', async () => {
  await open('/vocabulary/sets/s1');
  postReply = () => new TypeError('Failed to fetch');
  fireEvent.click(await screen.findByRole('button', { name: 'Ôn 2 từ đến hạn' }));
  const alert = await screen.findByRole('alert');
  expect(document.activeElement?.contains(alert)).toBe(true);
  postReply = () => session('new', 'flashcards');
  fireEvent.click(button('Thử lại'));
  await waitFor(() => expect(router.push).toHaveBeenCalledWith('/vocabulary/study/new'));
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  expect(posts[0].body).toMatchObject({ mode: 'flashcards', review_only: true });
});

it('study: a slow profile draws neither tree, so nothing can be typed and then lost; one session read', async () => {
  let release = () => {};
  holdProfile = new Promise((resolve) => { release = resolve; });
  const { container } = await open('/vocabulary/study/l');
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(container.querySelector('aver-chrome')).toBeNull();
  expect(calls.filter((path) => path.startsWith('/api/'))).toEqual([]);
  await act(async () => { release(); });
  expect(await screen.findByRole('textbox', { name: /ghi danh/ })).toBeTruthy();
  expect(calls.filter((path) => path === '/api/vocabulary-sets/sessions/l')).toHaveLength(1);
});

it('study: a profile that arrives after the wait never replaces the tree the learner is typing in', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    let release = () => {};
    holdProfile = new Promise((resolve) => { release = resolve; });
    const { container } = await open('/vocabulary/study/l');
    await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_TREE_WAIT_MS + 50); });
    expect(container.querySelector('aver-chrome')).toBeTruthy();
    const box = await screen.findByRole('textbox') as HTMLInputElement;
    fireEvent.change(box, { target: { value: 'enr' } });
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(500); });
    expect(screen.getByRole('textbox')).toBe(box);
    expect(box.value).toBe('enr');
  } finally { vi.useRealTimers(); }
});

it('study: leaving half way and coming back opens the same card with the typed text', async () => {
  const first = await open('/vocabulary/study/l');
  fireEvent.change(await screen.findByRole('textbox', { name: /ghi danh/ }), { target: { value: 'enro' } });
  first.unmount();
  await open('/vocabulary/study/l');
  const box = await screen.findByRole('textbox', { name: /ghi danh/ }) as HTMLInputElement;
  expect(screen.getByRole('heading', { level: 2, name: 'Câu 2 trên 3' })).toBeTruthy();
  await waitFor(() => expect(box.value).toBe('enro'));
});

it('study: another account on the same tab never sees the typed text', async () => {
  const view = await open('/vocabulary/study/l');
  fireEvent.change(await screen.findByRole('textbox', { name: /ghi danh/ }), { target: { value: 'enro' } });
  mocks.auth = { status: 'signed-in', user: { id: 'learner-2', email: 'b@example.test' } };
  setAuthMeAccount('learner-2');
  view.rerender(await routeFor('/vocabulary/study/l'));
  await waitFor(() => expect(calls.filter((path) => path === '/api/vocabulary-sets/sessions/l')).toHaveLength(2));
  expect((await screen.findByRole('textbox', { name: /ghi danh/ }) as HTMLInputElement).value).toBe('');
});

it('study: a typed answer is checked once, shows the key, then moves on with focus in the next box', async () => {
  await open('/vocabulary/study/l');
  const box = await screen.findByRole('textbox', { name: /ghi danh/ }) as HTMLInputElement;
  expect(button('Kiểm tra và lưu').disabled).toBe(true);
  fireEvent.change(box, { target: { value: 'enroll' } });
  postReply = () => session('l', 'learn', { answers: [answer(0, true, 'acquire'), answer(1, false, 'enroll')] });
  fireEvent.click(button('Kiểm tra và lưu'));
  expect(await screen.findByText('Chưa đúng.')).toBeTruthy();
  expect(posts).toEqual([{ path: '/api/vocabulary-sets/sessions/l/answers', body: { client_id: expect.any(String), index: 1, answer: 'enroll', rating: null } }]);
  const next = button('Câu tiếp theo');
  await waitFor(() => expect(document.activeElement).toBe(next));
  fireEvent.click(next);
  const box3 = await screen.findByRole('textbox', { name: /ôn tập/ });
  await waitFor(() => expect(document.activeElement).toBe(box3));
});

it('study: a lost save keeps the answer, moves focus to the message and resends the same request', async () => {
  await open('/vocabulary/study/l');
  const box = await screen.findByRole('textbox', { name: /ghi danh/ }) as HTMLInputElement;
  fireEvent.change(box, { target: { value: 'enrol' } });
  postReply = () => new Error('HTTP 502');
  fireEvent.click(button('Kiểm tra và lưu'));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).not.toContain('502');
  expect(document.activeElement?.contains(alert)).toBe(true);
  expect(box.value).toBe('enrol');
  postReply = () => session('l', 'learn', { answers: [answer(0, true, 'acquire'), answer(1, true, 'enrol')] });
  fireEvent.click(button('Lưu lại'));
  expect(await screen.findByText('Đúng.')).toBeTruthy();
  expect(posts[1]).toEqual(posts[0]);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('study: a card is rated only after it is turned, once per card', async () => {
  await open('/vocabulary/study/f');
  await screen.findByRole('heading', { level: 2, name: 'Thẻ 1 trên 3' });
  expect(button('Nhớ').disabled).toBe(true);
  fireEvent.click(button('Lật thẻ xem nghĩa'));
  expect(button('Xem mặt từ').textContent).toContain('tiếp thu');
  let release = (_: unknown) => {};
  postReply = () => new Promise((resolve) => { release = resolve; });
  fireEvent.click(button('Nhớ'));
  fireEvent.click(button('Nhớ'));
  await act(async () => { release(session('f', 'flashcards', { answers: [answer(0, null, '', 'good')] })); });
  expect(await screen.findByRole('heading', { level: 2, name: 'Thẻ 2 trên 3' })).toBeTruthy();
  expect(posts).toHaveLength(1);
  expect(posts[0].body).toMatchObject({ index: 0, rating: 'good' });
  expect(document.activeElement).toBe(button('Lật thẻ xem nghĩa'));
});

it('study: a test is sent once with every answer, then shows the score, the wrong words and a drill on them', async () => {
  await open('/vocabulary/study/t');
  fireEvent.change(await screen.findByRole('textbox', { name: /tiếp thu/ }), { target: { value: 'acquire' } });
  expect(screen.getByText('Đã điền 1 trên 3 câu')).toBeTruthy();
  postReply = () => session('t', 'test', { completed: true, correct: 1, answers: [answer(0, true, 'acquire'), answer(1, false), answer(2, false, 'revize')] });
  fireEvent.click(button('Nộp bài kiểm tra'));
  expect(await screen.findByText('Đúng 1 trên 3 câu')).toBeTruthy();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ path: '/api/vocabulary-sets/sessions/t/submit', body: { answers: ['acquire', '', ''] } });
  expect(headings()).toEqual(['Đã xong phiên học', 'Từ trả lời sai']);
  expect(screen.getByText('Bạn trả lời: bỏ trống')).toBeTruthy();
  expect(screen.getByText('Bạn trả lời: revize')).toBeTruthy();

  postReply = () => new Error('HTTP 500');
  fireEvent.click(button('Luyện 2 từ sai'));
  expect(await screen.findByText('Chưa mở được phiên học.')).toBeTruthy();
  postReply = () => session('again', 'learn');
  fireEvent.click(button('Thử lại'));
  await waitFor(() => expect(router.push).toHaveBeenCalledWith('/vocabulary/study/again'));
  expect(posts[2]).toEqual(posts[1]);
  expect(posts[2].body).toMatchObject({ mode: 'learn', card_ids: ['c2', 'c3'] });
});

const MARKED = { ...CARDS[1], example: 'Many **enrol** in a **night class**.' };

it('set: an example shows its bold words, not the marks', async () => {
  replies['/api/vocabulary-sets/s1'] = { ...SET, cards: [CARDS[0], MARKED] };
  await open('/vocabulary/sets/s1');
  expect((await screen.findByText('night class')).tagName).toBe('STRONG');
  expect(document.body.textContent).toContain('Many enrol in a night class.');
  expect(document.body.textContent).not.toContain('**');
});

it('study: the turned card and the missed-word list show bold words, not the marks', async () => {
  const items = [{ card_id: 'c2', prompt: 'ghi danh', card: MARKED }];
  replies['/api/vocabulary-sets/sessions/f'] = session('f', 'flashcards', { items });
  const card = await open('/vocabulary/study/f');
  fireEvent.click(await screen.findByRole('button', { name: 'Lật thẻ xem nghĩa' }));
  expect(screen.getByText('night class').tagName).toBe('STRONG');
  expect(document.body.textContent).not.toContain('**');
  card.unmount();
  replies['/api/vocabulary-sets/sessions/f'] = session('f', 'flashcards', {
    items, completed: true, answers: [{ index: 0, answer: '', expected: 'enrol', correct: null, rating: 'again' }],
  });
  await open('/vocabulary/study/f');
  await screen.findByRole('heading', { name: 'Thẻ chưa nhớ' });
  expect(screen.getByText('night class').tagName).toBe('STRONG');
  expect(document.body.textContent).not.toContain('**');
});
