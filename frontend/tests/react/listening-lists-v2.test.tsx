// UIBASE-0056 lane B1 (item 485): the five Listening lists choose the old or
// the v2 tree, and the v2 tree shows the same server facts with URL filters.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/listening/tests',
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
// One object: a new user on every render would restart every effect that depends on it.
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'a@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import ListeningAnalyticsPage from '@/app/(authed-listening)/listening/analytics/page';
import ListeningBrowsePage from '@/app/(authed-listening)/listening/browse/page';
import ListeningMiniTestPage from '@/app/(authed-listening)/listening/mini-test/page';
import ListeningPracticePage from '@/app/(authed-listening)/listening/practice/page';
import ListeningTestsPage from '@/app/(authed-listening)/listening/tests/page';
import { LEARNER_V2_HINT_PREFIX } from '@/components/learner/skill-hub/use-learner-v2';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

type Reply = unknown | ((url: URL) => unknown);
let replies: Record<string, Reply>;
let calls: string[];
let learnerV2: boolean;

const apiCalls = () => calls.filter((path) => path.startsWith('/api/listening/'));

// Compile the lazily loaded trees first, so no test races their first import.
beforeAll(async () => {
  await Promise.all([
    import('@/components/learner/learner-v2-waiting-frame'),
    import('@/components/learner/practice-list/listening-test-list-v2'),
    import('@/components/learner/practice-list/listening-practice-v2'),
    import('@/components/learner/practice-list/listening-browse-v2'),
    import('@/components/learner/practice-list/listening-analytics-v2'),
  ]);
}, 30_000);

beforeEach(() => {
  calls = [];
  learnerV2 = true;
  replies = {};
  setAuthMeAccount('learner-1');
  (window as { getSupabase?: unknown }).getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 'tok' } } }) },
  });
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom has no modal dialogs.
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => {
        calls.push(path);
        if (path === '/auth/me') {
          return {
            id: 'learner-1', email: 'a@example.test', display_name: 'Minh Anh', avatar_url: null, role: 'student', is_active: true,
            onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
            vocab_bank_enabled: true, d1_enabled: true, d3_enabled: true, flashcard_enabled: true, vocab_curated_enabled: true,
            learner_v2_enabled: learnerV2, flags: { learner_v2: learnerV2 },
          };
        }
        const url = new URL(path, 'http://x');
        const reply = replies[url.pathname];
        const value = typeof reply === 'function' ? await (reply as (u: URL) => unknown)(url) : reply;
        if (value instanceof Error) throw value;
        return value ?? {};
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

/** With a remembered v2 hint the switch asks /auth/me itself (the old header does it otherwise). */
function open(Page: ComponentType, url: string) {
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
  window.history.replaceState(null, '', url);
  return render(<Page />);
}

const heading = (name: string) => screen.findByRole('heading', { level: 1, name });
const rowOf = (title: string) => screen.getByText(title).closest('[role="row"]') as HTMLElement;
const titles = (table: string) => within(screen.getByRole('table', { name: table }))
  .getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[0].querySelector('a, span')?.textContent);

const FULL_TESTS = [
  { id: 't-done', title: 'Đề đã nộp', source_item_count: 40, user_best_score: 30, max_score: 40, user_attempt_count: 2, user_submitted_attempt_count: 2, user_latest_attempt_id: 'att-9' },
  { id: 't-new', title: 'Đề địa lý', source_item_count: 40, themes: { a: 'Geography' } },
  { id: 't-open', title: 'Đề đang làm', source_item_count: 40, user_attempt_count: 1, user_has_resumable_attempt: true },
];
const FULL_LIST = 'Danh sách đề Listening đầy đủ';

const PAGES: Array<[string, ComponentType, string]> = [
  ['/listening/tests', ListeningTestsPage, 'Đề Listening đầy đủ'],
  ['/listening/mini-test', ListeningMiniTestPage, 'Mini test Listening'],
  ['/listening/practice', ListeningPracticePage, 'Luyện nhanh'],
  ['/listening/browse', ListeningBrowsePage, 'Kho bài nghe'],
  ['/listening/analytics', ListeningAnalyticsPage, 'Thống kê Listening'],
];

it.each(PAGES)('%s: flag on shows one h1, one main, no old header, and a way back to the old view', async (url, Page, title) => {
  const { container } = open(Page, url);
  await heading(title);
  expect(container.querySelectorAll('h1')).toHaveLength(1);
  expect(container.querySelectorAll('main')).toHaveLength(1);
  expect(container.querySelector('aver-chrome')).toBeNull();
  expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toBe(`${url}?view=all`);
});

it.each(PAGES)('%s: flag off, and ?view=all with the flag on, keep the old tree', async (url, Page) => {
  learnerV2 = false;
  const off = open(Page, url);
  await waitFor(() => expect(calls).toContain('/auth/me'));
  await waitFor(() => expect(apiCalls().length).toBeGreaterThan(0));
  expect(off.container.querySelector('aver-chrome')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Giao diện cũ' })).toBeNull();
  off.unmount();

  learnerV2 = true;
  const classic = open(Page, `${url}?view=all`);
  await waitFor(() => expect(apiCalls().length).toBeGreaterThan(1));
  expect(classic.container.querySelector('aver-chrome')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Giao diện cũ' })).toBeNull();
});

it.each(PAGES)('%s: a failed read says so and "Thử lại" reads again', async (url, Page) => {
  const paths = ['/api/listening/tests', '/api/listening/overview', '/api/listening/content', '/api/listening/analytics'];
  paths.forEach((path) => { replies[path] = new Error('HTTP 500 secret detail'); });
  open(Page, url);
  const retry = await screen.findByRole('button', { name: 'Thử lại' });
  expect(document.body.textContent).not.toContain('secret detail');
  paths.forEach((path) => { delete replies[path]; });
  fireEvent.click(retry);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull());
  expect(await screen.findByRole('heading', { name: /^Chưa có/ })).toBeTruthy();
});

it('full tests: open first, then new, then done; each row says what the click does', async () => {
  replies['/api/listening/tests'] = { items: FULL_TESTS };
  open(ListeningTestsPage, '/listening/tests');
  await screen.findByText('Đề đang làm');
  expect(titles(FULL_LIST)).toEqual(['Đề đang làm', 'Đề địa lý', 'Đề đã nộp']);

  const openRow = within(rowOf('Đề đang làm'));
  expect(openRow.getByText('Đang dở')).toBeTruthy();
  const go = openRow.getByRole('link', { name: 'Làm tiếp: Đề đang làm' });
  expect(go.getAttribute('href')).toContain('id=t-open');

  expect(openRow.getByRole('link', { name: 'Chép chính tả: Đề đang làm' }).getAttribute('href')).toBe('/core-player/launch?surface=listening_dictation&test_id=t-open&from=full');

  const doneRow = within(rowOf('Đề đã nộp'));
  expect(doneRow.getByRole('link', { name: 'Làm lại: Đề đã nộp' })).toBeTruthy();
  expect(doneRow.getAllByRole('cell').some((cell) => cell.textContent?.includes('30/40'))).toBe(true);
  expect(doneRow.getByRole('link', { name: 'Xem chữa bài: Đề đã nộp' }).getAttribute('href')).toBe('/listening/review?attempt_id=att-9&from=full');
  expect(within(rowOf('Đề địa lý')).getByRole('link', { name: 'Làm bài: Đề địa lý' })).toBeTruthy();
});

it('full tests: filters and search live on the URL, survive a reload, and can be cleared', async () => {
  replies['/api/listening/tests'] = { items: FULL_TESTS };
  const first = open(ListeningTestsPage, '/listening/tests');
  await screen.findByText('Đề đang làm');
  fireEvent.click(screen.getByRole('button', { name: 'Chưa làm' }));
  expect(window.location.search).toBe('?status=todo');
  expect(titles(FULL_LIST)).toEqual(['Đề địa lý']);
  const box = screen.getByRole('searchbox', { name: 'Tìm theo tên đề' });
  fireEvent.change(box, { target: { value: 'khong co' } });
  fireEvent.submit(box.closest('form') ?? box);
  await screen.findByText('Không có đề nào khớp bộ lọc.');
  expect(new URLSearchParams(window.location.search).get('q')).toBe('khong co');
  first.unmount();

  render(<ListeningTestsPage />);
  await screen.findByText('Không có đề nào khớp bộ lọc.');
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('khong co');
  fireEvent.click(screen.getAllByRole('button', { name: 'Xoá bộ lọc' })[0]);
  expect(window.location.search).toBe('');
  expect(titles(FULL_LIST)).toHaveLength(3);
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
});

it('full tests: ten per page; a page is a history entry, so Back returns to it', async () => {
  replies['/api/listening/tests'] = { items: Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, title: `Đề ${i + 1}` })) };
  open(ListeningTestsPage, '/listening/tests');
  await screen.findByText('Đề 1');
  expect(titles(FULL_LIST)).toHaveLength(10);
  const next = screen.getAllByRole('link').find((a) => a.getAttribute('href') === '/listening/tests?page=2');
  fireEvent.click(next as HTMLElement);
  expect(titles(FULL_LIST)).toEqual(['Đề 11', 'Đề 12']);
  expect(window.location.search).toBe('?page=2');
  window.history.back();
  await waitFor(() => expect(titles(FULL_LIST)).toHaveLength(10));
});

it('full tests: when history could not be read, no row claims a status or a score', async () => {
  replies['/api/listening/tests'] = { items: FULL_TESTS, attempts_lookup_failed: true };
  open(ListeningTestsPage, '/listening/tests?status=done');
  await screen.findByText('Đề đã nộp');
  expect(screen.getByText(/Chưa tải được lịch sử làm bài/)).toBeTruthy();
  expect(titles(FULL_LIST)).toHaveLength(3);
  expect(screen.queryByText('Chưa làm')).toBeNull();
  expect(screen.queryByText('Đang dở')).toBeNull();
  expect(screen.queryByRole('link', { name: /Xem chữa bài/ })).toBeNull();
  expect(screen.getByRole('link', { name: 'Vào bài: Đề đã nộp' })).toBeTruthy();
});

const PRACTICE = {
  trap: [
    { id: 'p1', title: 'Bẫy số', trap: 'Số', user_attempt_count: 1, user_has_resumable_attempt: true },
    { id: 'p2', title: 'Bẫy tên', trap: 'Tên', user_attempt_count: 3, user_submitted_attempt_count: 2, user_best_score: 8 },
    { id: 'p3', title: 'Bẫy số 2', trap: 'Số', user_attempt_count: 2 },
  ],
  curated: [{ id: 'c1', title: 'Bản đồ' }],
};
function practiceReplies() {
  replies['/api/listening/overview'] = { practice_groups: { trap: 3, section: 0, curated: 1 } };
  replies['/api/listening/tests'] = (url: URL) => ({ items: PRACTICE[url.searchParams.get('practice_group') as 'trap' | 'curated'] });
}

it('quick practice: only groups with exercises; trap filter, status words and links', async () => {
  practiceReplies();
  open(ListeningPracticePage, '/listening/practice');
  await screen.findByText('Bẫy tên');
  const groups = within(screen.getByRole('group', { name: 'Nhóm bài' })).getAllByRole('button').map((b) => b.textContent);
  expect(groups).toEqual(['Theo bẫy (3)', 'Bài soạn riêng (1)']);
  expect(within(rowOf('Bẫy số')).getByRole('link', { name: 'Làm tiếp: Bẫy số' }).getAttribute('href')).toBe('/listening/practice-run?id=p1');
  expect(within(rowOf('Bẫy tên')).getByText('Điểm tốt nhất 8')).toBeTruthy();
  expect(within(rowOf('Bẫy số 2')).getByText('đã mở 2 lượt, chưa nộp')).toBeTruthy();

  fireEvent.change(screen.getByRole('combobox', { name: 'Loại bẫy' }), { target: { value: 'Số' } });
  expect(titles('Bài luyện nhanh, nhóm Theo bẫy')).toEqual(['Bẫy số', 'Bẫy số 2']);

  fireEvent.click(screen.getByRole('button', { name: 'Bài soạn riêng (1)' }));
  await screen.findByText('Bản đồ');
  expect(window.location.search).toBe('?group=curated');
  expect(screen.queryByRole('combobox', { name: 'Loại bẫy' })).toBeNull();

  const before = apiCalls().length;
  fireEvent.click(screen.getByRole('button', { name: 'Theo bẫy (3)' }));
  await screen.findByText('Bẫy tên');
  expect(apiCalls().length).toBe(before);
});

it('quick practice: a #curated link opens that group; an empty group in the URL falls back', async () => {
  practiceReplies();
  const first = open(ListeningPracticePage, '/listening/practice#curated');
  await screen.findByText('Bản đồ');
  first.unmount();
  open(ListeningPracticePage, '/listening/practice?group=section');
  await screen.findByText('Bẫy tên');
});

const CONTENT = Array.from({ length: 23 }, (_, i) => ({
  id: `a${i + 1}`,
  title: `Bài nghe ${i + 1}`,
  accent_tag: 'uk_rp',
  cefr_level: 'B2',
  ielts_section: 1,
  audio_duration_seconds: 120,
  available_modes: i === 20 ? ['dictation', 'mcq'] : i === 1 ? null : [],
  ...(i === 2 ? { practice_test_id: 'pt', practice_test_type: 'mini' } : {}),
}));
const contentReply = (url: URL) => {
  const offset = Number(url.searchParams.get('offset'));
  const limit = Number(url.searchParams.get('limit'));
  return { items: CONTENT.slice(offset, offset + limit), total: CONTENT.length };
};

it('browse: one server page at a time, server filters, and honest words when no mode is known', async () => {
  replies['/api/listening/content'] = contentReply;
  open(ListeningBrowsePage, '/listening/browse?cefr=B2&page=2');
  await screen.findByText('Bài nghe 11');
  const v2Calls = apiCalls().filter((path) => path.includes('limit=10&'));
  expect(v2Calls).toEqual(['/api/listening/content?cefr_level=B2&limit=10&offset=10']);
  expect(screen.getByText('23 bài khớp')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Xoá bộ lọc' }));
  await screen.findByText('Bài nghe 2');
  expect(within(rowOf('Bài nghe 2')).getByText('Chưa đồng bộ được dạng luyện.')).toBeTruthy();
  expect(within(rowOf('Bài nghe 3')).getByRole('link', { name: 'Mở mini test: Bài nghe 3' }).getAttribute('href')).toContain('id=pt');
  expect(within(rowOf('Bài nghe 1')).getByText('Chưa có dạng luyện nào cho bài này.')).toBeTruthy();
});

it('browse: turning a page keeps the list, its count and the keyboard focus while the next page loads or fails', async () => {
  let release = () => {};
  replies['/api/listening/content'] = (url: URL) => {
    const offset = Number(url.searchParams.get('offset'));
    if (offset === 10) return new Promise((resolve) => { release = () => resolve(contentReply(url)); });
    return offset === 20 ? new Error('offline') : contentReply(url);
  };
  open(ListeningBrowsePage, '/listening/browse');
  const list = (await screen.findByRole('table', { name: 'Kho bài nghe' })).parentElement as HTMLElement;
  fireEvent.click(screen.getByRole('link', { name: 'Trang sau' }));
  expect(within(list).getByText('Đang tải kho bài nghe')).toBeTruthy();
  expect(document.activeElement).toBe(list);
  expect(screen.getByText('23 bài')).toBeTruthy();
  await waitFor(() => expect(apiCalls().at(-1)).toContain('offset=10'));
  release();
  await within(list).findByRole('table', { name: 'Kho bài nghe' });
  expect(document.activeElement).toBe(list);
  fireEvent.click(screen.getByRole('link', { name: 'Trang sau' }));
  expect(await within(list).findByText('Chưa tải được kho bài nghe.')).toBeTruthy();
  expect(document.activeElement).toBe(list);
});

it('clearing the filters moves the focus to the filter bar, not to the top of the document', async () => {
  replies['/api/listening/content'] = { items: [], total: 0 };
  open(ListeningBrowsePage, '/listening/browse?cefr=B2');
  await screen.findByText('Không có bài nghe nào khớp bộ lọc.');
  const buttons = await screen.findAllByRole('button', { name: 'Xoá bộ lọc' });
  expect(buttons.length).toBe(2);
  buttons[1].focus();
  fireEvent.click(buttons[1]);
  await screen.findByText('Chưa có bài nghe nào');
  expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Bộ lọc' }));
});

it('browse: ?mode= counts the whole catalogue, not only the first page', async () => {
  replies['/api/listening/content'] = contentReply;
  open(ListeningBrowsePage, '/listening/browse?mode=dictation');
  await screen.findByText('Bài nghe 21');
  expect(screen.getByText('1 bài khớp')).toBeTruthy();
  expect(titles('Kho bài nghe')).toEqual(['Bài nghe 21']);
  expect(within(rowOf('Bài nghe 21')).getByRole('link', { name: 'Trắc nghiệm: Bài nghe 21' }).getAttribute('href')).toBe('/listening/mcq?content_id=a21');
});

it('browse: ?mode= with a failed mode lookup in one of the reads says so and reads again', async () => {
  let failing = true;
  const many = Array.from({ length: 130 }, (_, i) => ({ ...CONTENT[0], id: `b${i}`, title: `Bài dài ${i}`, available_modes: ['dictation'] }));
  replies['/api/listening/content'] = (url: URL) => {
    const offset = Number(url.searchParams.get('offset'));
    const failed = failing && offset === 0;
    return {
      items: many.slice(offset, offset + Number(url.searchParams.get('limit'))).map((row) => (failed ? { ...row, available_modes: null } : row)),
      total: many.length, modes_lookup_failed: failed,
    };
  };
  open(ListeningBrowsePage, '/listening/browse?mode=dictation');
  await screen.findByText('Chưa lọc được theo dạng luyện.');
  expect(screen.queryByText('Không có bài nghe nào khớp bộ lọc.')).toBeNull();
  expect(screen.queryByText(/bài khớp/)).toBeNull();
  failing = false;
  fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
  expect(await screen.findByText('130 bài khớp')).toBeTruthy();
  expect(screen.queryByText('Chưa lọc được theo dạng luyện.')).toBeNull();
});

it('browse: a failed mode lookup leaves the list and the title search as they are when no mode is chosen', async () => {
  replies['/api/listening/content'] = (url: URL) => {
    const page = contentReply(url);
    return { ...page, items: page.items.map((row) => ({ ...row, available_modes: null })), modes_lookup_failed: true };
  };
  open(ListeningBrowsePage, '/listening/browse?q=nghe 21');
  await screen.findByText('Bài nghe 21');
  expect(screen.getByText('1 bài khớp')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Xoá bộ lọc' }));
  await screen.findByText('Bài nghe 1');
  expect(screen.getByText('23 bài')).toBeTruthy();
  expect(screen.queryByText('Chưa lọc được theo dạng luyện.')).toBeNull();
});

it('browse: a page past the end opens the last page', async () => {
  replies['/api/listening/content'] = contentReply;
  open(ListeningBrowsePage, '/listening/browse?page=99');
  await screen.findByText('Bài nghe 23');
  expect(window.location.search).toBe('?page=3');
});

// ── phone: the filters behind "Bộ lọc" (item 561) ─────────────────────────────

/** `turn(false)` is the phone rotated to 768px or more. */
function phone() {
  let matches = true;
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return query === '(max-width: 767px)' && matches; },
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  }));
  return (value: boolean) => act(() => { matches = value; listeners.forEach((fn) => fn()); });
}
const filterButton = () => screen.getByRole('button', { name: /^Bộ lọc/ });
const sheet = () => within(screen.getByRole('dialog', { name: 'Bộ lọc' }));
const WAYS_OUT: Array<[string, () => void]> = [
  ['the "Xem" button', () => fireEvent.click(sheet().getByRole('button', { name: /^Xem \d+ bài$/ }))],
  ['the ✕ button', () => fireEvent.click(sheet().getByRole('button', { name: 'Đóng bộ lọc' }))],
  ['Escape', () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })],
];

it.each(WAYS_OUT)('phone, quick practice: the trap is counted, the group and status are not, and %s keeps the choice', async (_, close) => {
  phone();
  practiceReplies();
  open(ListeningPracticePage, '/listening/practice');
  await screen.findByText('Bẫy tên');
  expect(screen.queryByRole('group', { name: 'Nhóm bài' })).toBeNull();
  expect(filterButton().textContent).toBe('Bộ lọc');
  fireEvent.change(screen.getByRole('combobox', { name: 'Trạng thái' }), { target: { value: 'doing' } });
  expect(filterButton().textContent).toBe('Bộ lọc');
  fireEvent.click(filterButton());
  fireEvent.change(sheet().getByRole('combobox', { name: 'Loại bẫy' }), { target: { value: 'Số' } });
  expect(sheet().getByRole('button', { name: 'Xem 1 bài' })).toBeTruthy();
  close();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(document.activeElement).toBe(filterButton());
  expect(filterButton().textContent).toBe('Bộ lọc · 1 đang chọn');
  expect(titles('Bài luyện nhanh, nhóm Theo bẫy')).toEqual(['Bẫy số']);
  const params = new URLSearchParams(window.location.search);
  expect([params.get('trap'), params.get('status')]).toEqual(['Số', 'doing']);
});

it('phone, quick practice: another group loads behind the open sheet, and the page names the group', async () => {
  phone();
  practiceReplies();
  let release = () => {};
  const answer = replies['/api/listening/tests'] as (url: URL) => unknown;
  replies['/api/listening/tests'] = (url: URL) => (url.searchParams.get('practice_group') === 'curated'
    ? new Promise((resolve) => { release = () => resolve(answer(url)); })
    : answer(url));
  open(ListeningPracticePage, '/listening/practice');
  await screen.findByText('Bẫy tên');
  fireEvent.click(filterButton());
  fireEvent.click(sheet().getByRole('button', { name: 'Bài soạn riêng (1)' }));
  // Not read yet: neither "0" nor "Không có bài nào khớp".
  expect(sheet().getByRole('button', { name: 'Xem kết quả' })).toBeTruthy();
  expect(sheet().queryByText('Không có bài nào khớp.')).toBeNull();
  await waitFor(() => expect(apiCalls().at(-1)).toContain('practice_group=curated'));
  release();
  fireEvent.click(await sheet().findByRole('button', { name: 'Xem 1 bài' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(titles('Bài luyện nhanh, nhóm Bài soạn riêng')).toEqual(['Bản đồ']);
  expect(screen.getByText('Bài soạn riêng:')).toBeTruthy();
});

it('phone, browse: every choice is counted and named; clearing in the sheet keeps the search', async () => {
  phone();
  replies['/api/listening/content'] = contentReply;
  open(ListeningBrowsePage, '/listening/browse?mode=dictation&accent=uk_rp&cefr=B2&section=1&q=nghe');
  await screen.findByText('Bài nghe 21');
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(filterButton().textContent).toBe('Bộ lọc · 4 đang chọn');
  expect(screen.getByText(/· UK RP · B2 · Section 1$/)).toBeTruthy();
  fireEvent.click(filterButton());
  fireEvent.click(sheet().getByRole('button', { name: 'Xoá bộ lọc' }));
  expect(await sheet().findByRole('button', { name: 'Xem 23 bài' })).toBeTruthy();
  expect(window.location.search).toBe('?q=nghe');
});

it('phone, browse: with no match the sheet says so and its button only closes', async () => {
  phone();
  replies['/api/listening/content'] = contentReply;
  open(ListeningBrowsePage, '/listening/browse?q=zzz');
  await screen.findByText('Không có bài nghe nào khớp bộ lọc.');
  fireEvent.click(filterButton());
  expect(sheet().getByRole('status').textContent).toBe('Không có bài nào khớp.');
  expect(sheet().getByRole('button', { name: 'Đóng' })).toBeTruthy();
});

it('phone, browse: a failed read behind the sheet does not say that nothing matches', async () => {
  phone();
  replies['/api/listening/content'] = (url: URL) => (url.searchParams.get('cefr_level') ? new Error('offline') : contentReply(url));
  open(ListeningBrowsePage, '/listening/browse');
  await screen.findByText('Bài nghe 1');
  fireEvent.click(filterButton());
  fireEvent.change(sheet().getByRole('combobox', { name: 'Trình độ' }), { target: { value: 'C1' } });
  await screen.findByText('Chưa tải được kho bài nghe.');
  expect(sheet().getByRole('status').textContent).toBe('');
  expect(sheet().getByRole('button', { name: 'Xem kết quả' })).toBeTruthy();
});

it('turning the phone to 768px or more closes the sheet and puts the filters back', async () => {
  const turn = phone();
  replies['/api/listening/content'] = contentReply;
  open(ListeningBrowsePage, '/listening/browse');
  await screen.findByText('Bài nghe 1');
  fireEvent.click(filterButton());
  turn(false);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: /^Bộ lọc/ })).toBeNull();
  expect(screen.getAllByRole('combobox')).toHaveLength(4);
});

it('phone: full tests keep their status buttons on the page', async () => {
  phone();
  replies['/api/listening/tests'] = { items: FULL_TESTS };
  open(ListeningTestsPage, '/listening/tests');
  await screen.findByText('Đề đang làm');
  expect(screen.queryByRole('button', { name: /^Bộ lọc/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Chưa làm' })).toBeTruthy();
});

const ANALYTICS = {
  total_attempts: 5,
  weakest_mode: 'mini',
  by_mode: { mini: { count: 3, scored_count: 2, attempts_count: 3, avg_score: 0.4, completion: 0.67 } },
  by_day: [{ date: '2026-12-20', count: 2, avg_score: 0.4 }, { date: '2026-12-21', count: 0, avg_score: null }],
  recent_attempts: [
    { id: 'r1', title: 'Mini 4', type: 'mini', status: 'submitted', accuracy: 0.5, created_at: '2026-12-20T03:00:00Z' },
    { id: 'r2', title: 'Mini 5', type: 'mini', status: 'in_progress', created_at: '2026-12-20T04:00:00Z' },
  ],
  report_only: {},
};

it('analytics: figures, weakest kind with its link, and review links only for submitted attempts', async () => {
  replies['/api/listening/analytics'] = ANALYTICS;
  open(ListeningAnalyticsPage, '/listening/analytics#recent-list');
  await screen.findByRole('heading', { name: 'Hoạt động gần đây' });
  expect(screen.getByRole('link', { name: 'Chọn mini test' }).getAttribute('href')).toBe('/listening/mini-test');
  expect(screen.getByText('2 lượt làm trong 1 ngày có luyện')).toBeTruthy();
  // The average counts the first submission of each test, not every submission.
  expect(screen.getByText('trong 2 đề, tính lượt nộp đầu của mỗi đề trong khoảng đang xem')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Xem chữa bài: Mini 4' }).getAttribute('href')).toBe('/listening/review?attempt_id=r1');
  expect(screen.queryByRole('link', { name: 'Xem chữa bài: Mini 5' })).toBeNull();
  // The jump runs in an effect, which a busy machine can leave for after the heading is on the page.
  await waitFor(() => expect(document.getElementById('recent-list')?.scrollIntoView).toHaveBeenCalled());
});

const TYPES = { window_days: 90, tentative_questions: 0, degraded: false, items: [
  { type: 'map_labelling', questions: 24, tests: 4, accuracy: 0.41, enough_data: true, weak: true, practice_skill: 'map' },
  { type: 'matching', questions: 5, tests: 1, accuracy: null, enough_data: false },
] };

it.each([['phone', true], ['wide screen', false]] as const)('analytics on a %s: every figure of both tables can be read', async (_name, phone) => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: phone && query === '(max-width: 767px)', addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  try {
    replies['/api/listening/analytics'] = { ...ANALYTICS, by_question_type: TYPES };
    open(ListeningAnalyticsPage, '/listening/analytics');
    const modes = await screen.findByRole('region', { name: 'Theo loại bài' });
    const types = screen.getByRole('region', { name: 'Theo dạng câu' });
    for (const region of [modes, types]) expect(within(region).queryAllByRole('table')).toHaveLength(phone ? 0 : 1);
    const row = (region: HTMLElement, name: string) => within(region).getAllByRole(phone ? 'listitem' : 'row')
      .find((item) => item.textContent?.includes(name))!;
    const mini = row(modes, 'Mini').textContent!;
    for (const figure of ['3', '40%', '67%']) expect(mini).toContain(figure);
    const links = within(types).getAllByRole('link');
    expect(links).toHaveLength(1);
    const weak = links[0].closest(phone ? 'li' : 'tr')!.textContent!;
    for (const figure of ['24', '41%', 'Hay sai']) expect(weak).toContain(figure);
    const few = within(types).getByText('Chưa đủ bài').closest(phone ? 'li' : 'tr')!.textContent!;
    expect(few).toContain('5');
    expect(few).toContain('chưa có');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('analytics: the range is on the URL and reads that range', async () => {
  replies['/api/listening/analytics'] = ANALYTICS;
  open(ListeningAnalyticsPage, '/listening/analytics');
  await screen.findByRole('heading', { name: 'Hoạt động gần đây' });
  fireEvent.click(screen.getByRole('button', { name: '7 ngày' }));
  expect(window.location.search).toBe('?range=7d');
  await waitFor(() => expect(apiCalls().at(-1)).toBe('/api/listening/analytics?range=7d'));
  await screen.findByRole('heading', { name: 'Hoạt động gần đây' });
});
