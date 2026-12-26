// UIBASE-0056 lane B8 (item 488): /vocabulary/learn, /learn/[unitSlug],
// /practice and /exam choose the old or the v2 tree. The lesson has answer
// fields, so its tree is latched before the learner can type.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/vocabulary/learn',
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
// One object: a new user on every render would restart every effect that depends on it.
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'a@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import VocabUnitPage from '@/app/(authed-vocab-curated)/vocabulary/learn/[unitSlug]/page';
import VocabCuratedPage from '@/app/(authed-vocab-curated)/vocabulary/learn/page';
import VocabExamPage from '@/app/(authed-vocab-exam)/vocabulary/exam/page';
import VocabPracticePage from '@/app/(authed-vocab-practice)/vocabulary/practice/page';
import { LEARNER_TREE_WAIT_MS } from '@/components/learner/latched-learner-tree';
import { LEARNER_V2_HINT_PREFIX } from '@/components/learner/skill-hub/use-learner-v2';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

let replies: Record<string, unknown>;
let calls: string[];
let learnerV2: boolean;
let curated: boolean;
let holdProfile: Promise<void> | null;
let posts: Array<{ path: string; body: any }>;
let postReply: (path: string, body: any) => unknown;

const apiCalls = () => calls.filter((path) => path.startsWith('/api/'));

// Compile the lazily loaded trees first, so no test races their first import.
beforeAll(async () => {
  await Promise.all([
    import('@/components/learner/learner-v2-waiting-frame'),
    import('@/components/learner/vocabulary/vocab-learn-v2'),
    import('@/components/learner/vocabulary/vocab-unit-v2'),
    import('@/components/learner/vocabulary/vocab-practice-v2'),
    import('@/components/learner/vocabulary/vocab-exam-v2'),
  ]);
}, 30_000);

const unit = (slug: string, extra = {}) => ({
  id: slug, unit_slug: slug, display_headword: slug, unit_type: 'learning_unit', target_level: 'B1',
  title_vi: `Bài ${slug}`, learning_goal_vi: `Mục tiêu ${slug}`, estimated_minutes: 8, problem_tags: [], ...extra,
});
const LESSON = {
  unit_slug: 'depend-on', display_headword: 'depend on', target_level: 'B1', title_vi: 'Phụ thuộc vào',
  learning_goal_vi: 'Dùng đúng giới từ on.',
  content: { meaning_vi: 'phụ thuộc vào', construction: 'depend on + noun', examples: [{ en: 'It depends on the weather.', vi: 'Tuỳ thời tiết.' }] },
  sources: [{ title: 'Từ điển', url: 'https://example.test/d' }, { title: 'Xấu', url: 'javascript:alert(1)' }],
  tasks: [
    { id: 'k1', sequence: 1, task_type: 'choice', dimension: 'recognition', prompt: 'Chọn giới từ đúng', options: ['on', 'of'] },
    { id: 'k2', sequence: 2, task_type: 'cloze', dimension: 'recall', prompt: 'Điền cụm từ', options: [] },
  ],
};

beforeEach(() => {
  calls = [];
  posts = [];
  postReply = () => ({ correct: true, score: 1, duplicate: false, feedback_vi: 'Chuẩn.' });
  learnerV2 = true;
  curated = true;
  holdProfile = null;
  replies = {
    '/api/me/vocabulary/today': {
      due: [{ dimension: 'recall', state: 'learning', unit: unit('due-one') }],
      recommendations: [{ id: 'rec-1', reason_vi: 'Bạn nói depend of.', unit: unit('depend-on') }],
      discover: [unit('new-one')],
    },
    '/api/vocabulary/pathways': { pathways: [{
      id: 'p', pathway_slug: 'p', title_vi: 'Giới từ', description_vi: 'Các cụm hay sai', target_level: 'B1',
      units: Array.from({ length: 6 }, (_, i) => ({ sequence: i, unit: unit(`path-${i}`) })),
    }] },
    '/api/vocabulary/units/depend-on': LESSON,
    '/api/quiz/banks': [
      { id: 'b1', code: 'V1', title: 'Môi trường', words_count: 20 },
      { id: 'b2', code: 'V2', title: 'Giáo dục', words_count: 10 },
      { id: 'b3', code: 'V3', title: 'Sức khoẻ', words_count: 5 },
    ],
    '/api/quiz/progress': {
      totals: { words_mastered: 11 },
      banks: [{ bank_id: 'b2', words_count: 10, mastered: 4, in_progress: 3 }, { bank_id: 'b3', words_count: 5, mastered: 5 }],
    },
    '/api/vocabulary/exam': [{ family: 'awl', title: 'Academic Word List', lists: [
      { slug: 'awl/1', title: 'AWL 1', count: 60 }, { slug: 'awl-0', title: 'Rỗng', count: 0 },
    ] }],
  };
  setAuthMeAccount('learner-1');
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
  (window as { getSupabase?: unknown }).getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 'tok' } } }) },
  });
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => {
        calls.push(path);
        if (path === '/auth/me') {
          if (holdProfile) await holdProfile;
          return {
            id: 'learner-1', email: 'a@example.test', display_name: 'Minh Anh', avatar_url: null, role: 'student', is_active: true,
            onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
            vocab_bank_enabled: true, d1_enabled: true, d3_enabled: true, flashcard_enabled: true, vocab_curated_enabled: curated,
            learner_v2_enabled: learnerV2, flags: { learner_v2: learnerV2 },
          };
        }
        const value = replies[path.split('?')[0]];
        if (value instanceof Error) throw value;
        return value ?? {};
      }),
      post: vi.fn(async (path: string, body: unknown) => {
        posts.push({ path, body });
        const value = postReply(path, body);
        if (value instanceof Error) throw value;
        return value;
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

async function open(url: string) {
  window.history.replaceState(null, '', url);
  const path = url.split('?')[0];
  const page: ReactElement = path === '/vocabulary/practice' ? <VocabPracticePage />
    : path === '/vocabulary/exam' ? <VocabExamPage />
      : path === '/vocabulary/learn' ? <VocabCuratedPage />
        : await VocabUnitPage({ params: Promise.resolve({ unitSlug: path.split('/').pop() as string }) });
  return render(page);
}

const rowOf = (title: string) => screen.getByText(title).closest('[role="row"]') as HTMLElement;
const titles = (table: string) => within(screen.getByRole('table', { name: table }))
  .getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[0].querySelector('a')?.textContent);
const attempts = () => posts.filter((post) => post.path.includes('/attempt'));

const PAGES: Array<[string, string, string, string]> = [
  ['/vocabulary/learn', 'Học từ có chủ đích', '/api/me/vocabulary/today', 'Lộ trình theo vấn đề'],
  ['/vocabulary/learn/depend-on', 'Phụ thuộc vào', '/api/vocabulary/units/depend-on', 'Điền cụm từ'],
  ['/vocabulary/practice', 'Luyện tập từ vựng', '/api/quiz/banks', 'Môi trường'],
  ['/vocabulary/exam', 'Từ vựng luyện thi', '/api/vocabulary/exam', 'AWL 1'],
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

it.each(PAGES)('%s: a failed read says so without technical detail, and "Thử lại" reads again', async (url, _title, path, content) => {
  const good = replies[path];
  replies[path] = new Error('HTTP 500 secret detail');
  await open(url);
  const retry = await screen.findByRole('button', { name: 'Thử lại' });
  expect(document.body.textContent).not.toContain('secret detail');
  replies[path] = good;
  fireEvent.click(retry);
  expect(await screen.findByText(content)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
});

it('learn: due first, then suggestions with their recommendation id, then new lessons and the whole pathway', async () => {
  await open('/vocabulary/learn');
  await screen.findByRole('heading', { level: 2, name: 'Đến hạn ôn' });
  const sections = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
  expect(sections).toEqual(['Đến hạn ôn', 'Gợi ý từ bài nói của bạn', 'Bài học mới', 'Lộ trình theo vấn đề']);
  expect(screen.getByRole('link', { name: 'Học bài: Bài depend-on' }).getAttribute('href')).toBe('/vocabulary/learn/depend-on?recommendation=rec-1');
  expect(screen.getByText('Bạn nói depend of.')).toBeTruthy();
  expect(screen.getByText('Xem 2 bài còn lại')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'path-5', hidden: true }).getAttribute('href')).toBe('/vocabulary/learn/path-5');
});

it.each(['/vocabulary/learn', '/vocabulary/learn/depend-on'])('%s: an account without the feature sees "chưa mở", never the content', async (url) => {
  curated = false;
  await open(url);
  expect(await screen.findByText('Chưa mở')).toBeTruthy();
  expect(screen.queryByText('Phụ thuộc vào')).toBeNull();
  expect(calls).not.toContain('/api/me/vocabulary/today');
});

it('lesson: a slow profile draws neither tree, so nothing can be typed and then lost; one lesson read', async () => {
  let release = () => {};
  holdProfile = new Promise((resolve) => { release = resolve; });
  const { container } = await open('/vocabulary/learn/depend-on?recommendation=11111111-1111-4111-8111-111111111111');
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(container.querySelector('aver-chrome')).toBeNull();
  expect(apiCalls()).toEqual([]);

  await act(async () => { release(); });
  expect(await screen.findByRole('textbox', { name: 'Điền cụm từ' })).toBeTruthy();
  expect(calls.filter((path) => path === '/api/vocabulary/units/depend-on')).toHaveLength(1);
  expect(posts.filter((post) => post.path.endsWith('/open'))).toHaveLength(1);
});

it('lesson: a profile that arrives after the wait never replaces the tree the learner is typing in', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    let release = () => {};
    holdProfile = new Promise((resolve) => { release = resolve; });
    const { container } = await open('/vocabulary/learn/depend-on');
    await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_TREE_WAIT_MS + 50); });
    expect(container.querySelector('aver-chrome')).toBeTruthy();
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(50); });
    const box = await screen.findByRole('textbox', { name: 'Điền cụm từ' }) as HTMLInputElement;
    fireEvent.change(box, { target: { value: 'depend on' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(screen.getByRole('textbox', { name: 'Điền cụm từ' })).toBe(box);
    expect(box.value).toBe('depend on');
    expect(screen.queryByRole('link', { name: 'Giao diện cũ' })).toBeNull();
    expect(calls.filter((path) => path === '/api/vocabulary/units/depend-on')).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it('lesson: a failed save keeps the answer and retries with the same attempt id', async () => {
  await open('/vocabulary/learn/depend-on');
  const box = await screen.findByRole('textbox', { name: 'Điền cụm từ' }) as HTMLInputElement;
  const task = within(box.closest('li') as HTMLElement);
  expect((task.getByRole('button', { name: 'Kiểm tra' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(box, { target: { value: ' depend of ' } });
  postReply = () => new Error('network');
  fireEvent.click(task.getByRole('button', { name: 'Kiểm tra' }));
  expect((await task.findByRole('alert')).textContent).toContain('Chưa lưu được câu trả lời');
  expect(box.value).toBe(' depend of ');

  postReply = () => ({ correct: false, score: 0, duplicate: false, feedback_vi: 'Giới từ là on.', model_answer: 'depend on' });
  fireEvent.click(task.getByRole('button', { name: 'Kiểm tra' }));
  expect(await task.findByText('Chưa đúng.')).toBeTruthy();
  expect(task.getByText('depend on')).toBeTruthy();
  expect(attempts()).toHaveLength(2);
  expect(attempts()[1].body).toEqual(attempts()[0].body);
  expect(attempts()[0].body.response).toEqual({ answer: 'depend of' });
});

it('lesson: a choice exercise is radios under the question; only https sources are linked', async () => {
  await open('/vocabulary/learn/depend-on');
  const group = await screen.findByRole('group', { name: 'Chọn giới từ đúng' });
  fireEvent.click(within(group).getByRole('radio', { name: 'on' }));
  fireEvent.click(within(group.closest('li') as HTMLElement).getByRole('button', { name: 'Kiểm tra' }));
  expect(await screen.findByText('Đúng.')).toBeTruthy();
  expect(attempts()[0].path).toBe('/api/vocabulary/tasks/k1/attempt');
  expect(screen.getByRole('link', { name: 'Từ điển' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Xấu' })).toBeNull();
});

it('practice: numbers and states as in the old list, learning banks first, filter on the URL', async () => {
  await open('/vocabulary/practice');
  await screen.findByText('Giáo dục');
  expect(titles('Các bộ từ')).toEqual(['Giáo dục', 'Môi trường', 'Sức khoẻ']);
  expect(within(rowOf('Giáo dục')).getByText('thuộc 4 trên 10 từ')).toBeTruthy();
  expect(within(rowOf('Giáo dục')).getByRole('link', { name: 'Luyện tiếp: Giáo dục' }).getAttribute('href')).toBe('/quiz?bank=b2');
  expect(within(rowOf('Môi trường')).getByRole('link', { name: 'Bắt đầu luyện: Môi trường' })).toBeTruthy();
  expect(screen.getByText('11')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Đã thuộc' }));
  expect(window.location.search).toBe('?status=done');
  expect(titles('Các bộ từ')).toEqual(['Sức khoẻ']);
});

it('practice: without progress the banks still open and no state or number is claimed', async () => {
  replies['/api/quiz/progress'] = new Error('500');
  await open('/vocabulary/practice');
  await screen.findByText('Giáo dục');
  expect(screen.getByText(/Chưa tải được tiến độ của bạn/)).toBeTruthy();
  expect(screen.queryByText('Chưa bắt đầu')).toBeNull();
  expect(screen.queryByText('Từ đã thuộc')).toBeNull();
  expect(screen.getByRole('link', { name: 'Vào luyện: Giáo dục' })).toBeTruthy();
});

it('exam: each list opens its own cards; empty lists are not offered', async () => {
  await open('/vocabulary/exam');
  const go = await screen.findByRole('link', { name: 'Lật thẻ: AWL 1' });
  expect(go.getAttribute('href')).toBe('/vocabulary/flashcards/study?stack=examlist:awl%2F1');
  expect(screen.queryByText('Rỗng')).toBeNull();
});
