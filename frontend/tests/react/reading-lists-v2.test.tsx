// UIBASE-0056 lane B2 (item 495): the three Reading lists and the vocabulary
// reading choose the old or the v2 tree; the reading latches it before the
// learner can answer, and keeps drafts, checks and accounts apart.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/reading/test',
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/learner-tab-draft-support.mjs', () => ({ isLearnerTabPersistenceSupported: () => true }));
// One object: a new user on every render would restart every effect that depends on it.
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'a@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import ReadingMiniTestPage from '@/app/(authed-reading)/reading/mini-test/page';
import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';
import ReadingTestPage from '@/app/(authed-reading)/reading/test/page';
import ReadingVocabPage from '@/app/(authed-reading)/reading/vocab/page';
import { LEARNER_TREE_WAIT_MS } from '@/components/learner/latched-learner-tree';
import { ReadingDetailSwitch } from '@/components/learner/reading-practice/reading-detail-switch';
import { LEARNER_V2_HINT_PREFIX } from '@/components/learner/skill-hub/use-learner-v2';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';
import { LEARNER_DRAFT_KEY } from '@/lib/learner-tab-drafts.mjs';

const ARTICLE_URL = '/reading/vocab/tidal-mills';
const ARTICLE_API = '/api/reading/vocab/tidal-mills';
const SHA = 'a'.repeat(64);

let learnerV2: boolean;
let holdProfile: Promise<void> | null;
let replies: Record<string, unknown>;
let reads: string[];
let writes: Array<{ path: string; body: any }>;
let check: (body: any) => unknown;

const article = {
  id: 'p1', slug: 'tidal-mills', title: 'Milling with the Tide', difficulty_level: 'intermediate', topic_tags: ['history'],
  word_count: 320, estimated_minutes: 5, body_markdown: 'A tidal mill trapped the tide.', source_sha256: SHA,
  glossary: [{ term: 'tide', definition: 'thuỷ triều', ipa: '/taɪd/', pos: 'danh từ', example: 'The tide came in.', synonyms: ['flow'] }],
  translation_vi: 'Cối xay thuỷ triều giữ nước lại.',
  grammar_focus: [{ point: 'Thì quá khứ đơn', example: 'It **trapped** the tide.', analysis: 'Việc đã xong.' }],
  questions: [
    { q_num: 1, question_type: 'mcq_single', prompt: 'What moved the wheel?', payload: { options: [{ label: 'A', text: 'Wind' }, { label: 'B', text: 'Water' }] } },
    { q_num: 2, question_type: 'short_answer', prompt: 'What held the tide?', payload: {} },
  ],
};
const verdict = (qNum: number, correct: boolean, extra = {}) => ({
  results: [{ q_num: qNum, correct, expected: 'B', explanation: 'Đoạn A nói nước làm quay bánh xe.', skill_tag: 'detail', ...extra }],
});
const checks = () => writes.filter((write) => write.path.endsWith('/check'));
const libraryReads = () => reads.filter((path) => path.startsWith('/api/reading/'));

// Compile the lazily loaded trees first, so no test races their first import.
beforeAll(async () => {
  await Promise.all([
    import('@/components/learner/learner-v2-waiting-frame'),
    import('@/components/learner/practice-list/reading-test-list-v2'),
    import('@/components/learner/practice-list/reading-vocab-list-v2'),
    import('@/components/learner/reading-practice/reading-detail-v2'),
  ]);
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = function showModal(this: HTMLDialogElement) { this.setAttribute('open', ''); };
  proto.close = function close(this: HTMLDialogElement) { this.removeAttribute('open'); };
}, 30_000);

function useAccount(id: string) {
  auth.user = { id, email: `${id}@example.test` };
  setAuthMeAccount(id);
  const session = { access_token: `tok-${id}`, user: { id } };
  (window as { getSupabase?: unknown }).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session } }) } });
}

beforeEach(() => {
  learnerV2 = true;
  holdProfile = null;
  reads = [];
  writes = [];
  check = (body) => verdict(body.answers[0].q_num, true);
  replies = {
    [ARTICLE_API]: article,
    '/api/reading/test': {
      total: 2,
      items: [
        { id: 'a', test_id: 'T1', title: 'Tidal Mills', module: 'academic', passage_count: 3, total_questions: 40, time_limit_minutes: 60 },
        { id: 'b', test_id: 'ILR-RDG-LSN-L03', title: 'Skimming', passage_count: 1, total_questions: 13, time_limit_minutes: 20 },
      ],
    },
    '/api/student/skill-hub': {
      resume: [{ title: 'Đề đang làm', href: '/reading/exam?test_id=T9', updated_at: '2026-12-21T09:10:00Z' }],
      history: [{ title: 'Đề đã nộp', kind: 'Đề đầy đủ', submitted_at: '2026-12-18T02:00:00Z', result: { band: 6.5 }, href: '/reading/review?attempt_id=a1' }],
    },
    '/api/reading/vocab': { total: 30, available_tags: ['history'], items: [{ id: 'p1', slug: 'tidal-mills', title: 'Milling with the Tide', word_count: 320, estimated_minutes: 5, topic_tags: ['history'] }] },
  };
  useAccount('learner-1');
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (text: string) => `<p>${text}</p>` });
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn() } });
  const read = async (path: string) => {
    if (path === '/auth/me') {
      if (holdProfile) await holdProfile;
      return {
        id: auth.user.id, email: auth.user.email, display_name: 'Minh Anh', avatar_url: null, role: 'student', is_active: true,
        onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
        vocab_bank_enabled: true, d1_enabled: true, d3_enabled: true, flashcard_enabled: true, vocab_curated_enabled: true,
        learner_v2_enabled: learnerV2, flags: { learner_v2: learnerV2 },
      };
    }
    // Item 691: the bar's own read, counted apart from what the page asks for.
    if (path === '/api/me/credits/summary') return { status: 'not_metered', remaining: null };
    reads.push(path);
    const value = replies[path.split('?')[0]];
    if (value instanceof Error) throw value;
    return value ?? {};
  };
  const write = async (path: string, body?: any) => {
    writes.push({ path, body });
    if (!path.endsWith('/check')) return { links: [] };
    const value = check(body);
    if (value instanceof Error) throw value;
    return value;
  };
  Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(read), getWith: vi.fn(read), post: vi.fn(write), postWith: vi.fn(write) } });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.name = '';
  window.history.replaceState(null, '', '/');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

/** The page's client part; its async route wrapper only reads `slug`. */
function ArticlePage() {
  return (
    <ReadingDetailSwitch library="vocab" slug="tidal-mills">
      {/* @ts-ignore custom element supplied by the coexistence chrome */}
      <aver-chrome active="reading" />
      <ReadingDetail library="vocab" slug="tidal-mills" />
    </ReadingDetailSwitch>
  );
}

function open(Page: ComponentType, url: string) {
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
  window.history.replaceState(null, '', url);
  return render(<Page />);
}
const openArticle = async (search = '') => {
  const view = open(ArticlePage, ARTICLE_URL + search);
  await screen.findByRole('heading', { level: 1, name: 'Milling with the Tide' });
  return view;
};
const statusError = (status: number) => Object.assign(new Error('x'), { status });
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const answerBox = () => screen.getByRole('textbox', { name: '2. What held the tide?' }) as HTMLInputElement;

const PAGES: Array<[string, ComponentType, string]> = [
  ['/reading/test', ReadingTestPage, 'Đề Reading đầy đủ'],
  ['/reading/mini-test', ReadingMiniTestPage, 'Đề Reading ngắn'],
  ['/reading/vocab', ReadingVocabPage, 'Đọc theo từ vựng'],
  [ARTICLE_URL, ArticlePage, 'Milling with the Tide'],
];

it.each(PAGES)('%s: flag on draws one v2 page with one h1, one main and no old chrome', async (url, Page, title) => {
  const { container } = open(Page, url);
  await screen.findByRole('heading', { level: 1, name: title });
  expect(container.querySelectorAll('main')).toHaveLength(1);
  expect(container.querySelectorAll('h1')).toHaveLength(1);
  expect(container.querySelector('aver-chrome')).toBeNull();
  expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toBe(`${url}?view=all`);
});

it.each(PAGES)('%s: ?view=all keeps the old page and asks the server for the same things', async (url, Page, title) => {
  const next = open(Page, url);
  await screen.findByRole('heading', { level: 1, name: title });
  await waitFor(() => expect(libraryReads()).toHaveLength(1));
  const wanted = [...reads].sort();
  next.unmount();
  reads = [];
  const old = open(Page, `${url}?view=all`);
  await waitFor(() => expect([...reads].sort()).toEqual(wanted));
  expect(old.container.querySelector('aver-chrome')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Giao diện cũ' })).toBeNull();
});

it('full tests: open attempts, tests and last submissions each lead to their own place; no row claims a test is new', async () => {
  open(ReadingTestPage, '/reading/test');
  const row = (await screen.findByRole('link', { name: 'Tidal Mills' })).closest('[role="row"]') as HTMLElement;
  expect(row.textContent).toContain('40 câu');
  expect(within(row).getByRole('link', { name: 'Làm bài: Tidal Mills' }).getAttribute('href')).toContain('test_id=T1');
  expect((await screen.findByRole('link', { name: 'Làm tiếp: Đề đang làm' })).getAttribute('href')).toBe('/reading/exam?test_id=T9');
  expect(screen.getByRole('link', { name: 'Xem lại: Đề đã nộp' }).getAttribute('href')).toBe('/reading/review?attempt_id=a1');
  expect(screen.getByText('Band 6.5')).toBeTruthy();
  expect(screen.queryByText(/chưa làm/i)).toBeNull();
});

it('full tests: a failed history says so and is retried without asking for the tests again', async () => {
  const good = replies['/api/student/skill-hub'];
  replies['/api/student/skill-hub'] = statusError(500);
  open(ReadingTestPage, '/reading/test');
  await screen.findByText('Chưa tải được bài đang làm và lịch sử.');
  replies['/api/student/skill-hub'] = good;
  press('Thử lại');
  await screen.findByText('Đề đang làm');
  expect(libraryReads()).toHaveLength(1);
});

// The hub answers 200 with the failed parts named in `degraded` (student_home.py).
it.each(['resume', 'history'] as const)('full tests: an unread %s says so, keeps the other part and is retried', async (part) => {
  const good = replies['/api/student/skill-hub'] as Record<string, unknown>;
  replies['/api/student/skill-hub'] = { ...good, [part]: [], degraded: [part] };
  open(ReadingTestPage, '/reading/test');
  await screen.findByText('Chưa tải được bài đang làm và lịch sử.');
  expect(await screen.findByText(part === 'resume' ? 'Đề đã nộp' : 'Đề đang làm')).toBeTruthy();
  replies['/api/student/skill-hub'] = good;
  press('Thử lại');
  await screen.findByText(part === 'resume' ? 'Đề đang làm' : 'Đề đã nộp');
  expect(screen.queryByText('Chưa tải được bài đang làm và lịch sử.')).toBeNull();
});

it('full tests: an unread block this page does not show says nothing', async () => {
  const good = replies['/api/student/skill-hub'] as Record<string, unknown>;
  replies['/api/student/skill-hub'] = { ...good, degraded: ['suggestions', 'catalog', 'credits'] };
  open(ReadingTestPage, '/reading/test');
  expect(await screen.findByText('Đề đang làm')).toBeTruthy();
  expect(screen.queryByText('Chưa tải được bài đang làm và lịch sử.')).toBeNull();
});

it.each([PAGES[0], PAGES[1], PAGES[2]])('%s: a failed list keeps the page and is retried in place; an empty one says so', async (url, Page) => {
  const path = url === '/reading/vocab' ? '/api/reading/vocab' : '/api/reading/test';
  replies[path] = statusError(500);
  open(Page, url);
  const alert = await screen.findByRole('alert');
  replies[path] = { items: [], total: 0 };
  fireEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
  expect(await screen.findByText(/^Chưa có (đề|bài đọc) nào$/)).toBeTruthy();
});

it('mini tests: the group on the URL filters lessons, and clearing it shows every test', async () => {
  open(ReadingMiniTestPage, '/reading/mini-test?group=lesson');
  expect(await screen.findByRole('link', { name: 'Skimming' })).toBeTruthy();
  expect(screen.getByText('1 đề khớp')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Tidal Mills' })).toBeNull();
  press('Xoá bộ lọc');
  expect(await screen.findByRole('link', { name: 'Tidal Mills' })).toBeTruthy();
});

it('mini tests: words in any order find a test, and the group filters after the search', async () => {
  open(ReadingMiniTestPage, '/reading/mini-test?q=mills+tidal');
  expect(await screen.findByRole('link', { name: 'Tidal Mills' })).toBeTruthy();
  expect(screen.getByText('1 đề khớp')).toBeTruthy();
  cleanup();
  replies['/api/reading/test'] = { total: 2, items: [
    { id: 'a', test_id: 'T1', title: 'Mini Tidal Mills' }, { id: 'b', test_id: 'ILR-RDG-LSN-L03', title: 'Mills, tidal and mini' },
  ] };
  open(ReadingMiniTestPage, '/reading/mini-test?group=lesson&q=tidal+mills');
  expect(await screen.findByText('0 đề khớp')).toBeTruthy();
});

it('vocabulary readings: filters go to the server, stay on the URL and follow the learner into the reading and back', async () => {
  const list = open(ReadingVocabPage, '/reading/vocab?tag=history');
  const link = await screen.findByRole('link', { name: 'Milling with the Tide' });
  expect(libraryReads()[0]).toContain('tag=history');
  fireEvent.change(screen.getByRole('combobox', { name: 'Trình độ' }), { target: { value: 'advanced' } });
  expect(window.location.search).toContain('difficulty=advanced');
  const href = new URL((link as HTMLAnchorElement).href);
  list.unmount();
  await openArticle(href.search);
  expect(screen.getAllByRole('link', { name: 'Đọc theo từ vựng' })[0].getAttribute('href')).toContain('tag=history');
});

it('a profile that arrives after the wait never swaps the tree: typed text stays, one check is sent', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let release = () => {};
  holdProfile = new Promise<void>((resolve) => { release = resolve; });
  open(ArticlePage, ARTICLE_URL);
  expect(screen.queryByRole('textbox')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_TREE_WAIT_MS); });
  const field = await screen.findByRole('textbox', { name: 'Câu 2' }) as HTMLInputElement;
  fireEvent.change(field, { target: { value: 'a dam' } });
  await act(async () => { release(); await vi.advanceTimersByTimeAsync(50); });
  expect(screen.getByRole('textbox', { name: 'Câu 2' })).toBe(field);
  expect(field.value).toBe('a dam');
  fireEvent.click(within(document.getElementById('rq-card-2')!).getByRole('button', { name: 'Kiểm tra' }));
  await waitFor(() => expect(checks()).toHaveLength(1));
  expect(reads.filter((path) => path === ARTICLE_API)).toHaveLength(1);
});

it('a double press sends one check; the verdict is in words, takes the lost focus and locks the answer', async () => {
  check = (body) => verdict(body.answers[0].q_num, false);
  await openArticle();
  fireEvent.click(screen.getByRole('radio', { name: 'A. Wind' }));
  const send = button('Kiểm tra câu 1');
  send.focus();
  fireEvent.click(send);
  fireEvent.click(send);
  const result = (await screen.findByText('Chưa đúng.')).closest('[role="status"]') as HTMLElement;
  expect(result.textContent).toContain('Đáp án: B');
  expect(result.textContent).toContain('Vì sao: Đoạn A nói nước làm quay bánh xe.');
  await waitFor(() => expect(document.activeElement).toBe(result));
  expect((screen.getByRole('radio', { name: 'B. Water' }) as HTMLInputElement).disabled).toBe(true);
  expect(checks()).toEqual([{ path: `${ARTICLE_API}/check`, body: { answers: [{ q_num: 1, user_answer: 'A' }], source_sha256: SHA } }]);
  expect((window as any).AverFeedback.attachCardFlag).toHaveBeenCalledWith(expect.objectContaining({ passageSlug: 'tidal-mills', qNum: 1 }));
});

it('a failed check keeps the answer and can be sent again; a changed reading asks for a reload', async () => {
  check = () => statusError(500);
  await openArticle();
  fireEvent.change(answerBox(), { target: { value: 'a dam' } });
  press('Kiểm tra câu 2');
  await screen.findByText('Chưa kiểm tra được câu này.');
  expect(answerBox().value).toBe('a dam');
  check = () => statusError(409);
  press('Kiểm tra câu 2');
  expect(await screen.findByRole('button', { name: 'Tải lại bài' })).toBeTruthy();
});

it('an unchecked answer comes back in this tab, and can be thrown away', async () => {
  const first = await openArticle();
  fireEvent.change(answerBox(), { target: { value: 'a low dam' } });
  first.unmount();
  await openArticle();
  await screen.findByText('Đã khôi phục câu trả lời chưa kiểm tra.');
  expect(answerBox().value).toBe('a low dam');
  press('Xoá câu trả lời chưa kiểm tra');
  expect(answerBox().value).toBe('');
  expect(checks()).toHaveLength(0);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'A. Wind' })));
});

it.each([[true, '2. What held the tide?'], [false, 'Câu 2']])('v2 tree %s: another account never sees or inherits the previous draft', async (flag, label) => {
  learnerV2 = flag;
  const view = open(ArticlePage, ARTICLE_URL);
  fireEvent.change(await screen.findByRole('textbox', { name: label }), { target: { value: 'câu của người trước' } });
  expect(window.sessionStorage.getItem(LEARNER_DRAFT_KEY)).toContain('câu của người trước');
  useAccount('learner-2');
  view.rerender(<ArticlePage />);
  await waitFor(() => expect(reads.filter((path) => path === ARTICLE_API)).toHaveLength(2));
  expect((await screen.findByRole('textbox', { name: label }) as HTMLInputElement).value).toBe('');
  expect(window.sessionStorage.getItem(LEARNER_DRAFT_KEY) ?? '').not.toContain('câu của người trước');
});

it('the word note, the translation and the grammar notes each open in the reading', async () => {
  await openArticle();
  const word = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('.glossary-term');
    if (!found) throw new Error('no annotated word yet');
    return found;
  });
  fireEvent.click(word);
  expect(within(screen.getByRole('dialog', { name: 'tide' })).getByText('thuỷ triều')).toBeTruthy();
  fireEvent.click(within(screen.getByRole('dialog', { name: 'tide' })).getByRole('button', { name: 'Đóng' }));
  fireEvent.click(screen.getByRole('tab', { name: 'Bản dịch' }));
  expect(screen.getByRole('tabpanel').textContent).toContain('Cối xay thuỷ triều giữ nước lại.');
  fireEvent.click(screen.getByRole('tab', { name: 'Ngữ pháp trong bài' }));
  expect(within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Thì quá khứ đơn' })).toBeTruthy();
});

it('evidence shows the passage, and the way back shows and focuses its question', async () => {
  check = () => verdict(1, true, { evidence: { source: 'trapped the tide', source_sha256: SHA, precision: 'quote', illustrations: [] } });
  await openArticle();
  press(/^Câu hỏi/);
  fireEvent.click(screen.getByRole('radio', { name: 'B. Water' }));
  press('Kiểm tra câu 1');
  fireEvent.click(await screen.findByRole('button', { name: 'Xem căn cứ trong bài' }));
  expect(button('Bài đọc').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(await screen.findByRole('button', { name: 'Trở lại câu 1' }));
  expect(button(/^Câu hỏi/).getAttribute('aria-pressed')).toBe('true');
  expect(document.activeElement).toBe(document.getElementById('rq-card-1'));
});

it('checking every question names the score and the next reading; doing it again clears the answers', async () => {
  replies['/api/reading/vocab'] = { total: 2, items: [{ slug: 'tidal-mills', title: 'Milling with the Tide' }, { slug: 'glass', title: 'The Story of Glass' }] };
  await openArticle();
  fireEvent.click(screen.getByRole('radio', { name: 'B. Water' }));
  press('Kiểm tra câu 1');
  fireEvent.change(answerBox(), { target: { value: 'a dam' } });
  press('Kiểm tra câu 2');
  const done = await screen.findByRole('region', { name: 'Làm xong bài' });
  expect(done.textContent).toContain('Đúng 2 trên 2 câu.');
  expect((await within(done).findByRole('link', { name: 'Bài tiếp theo: The Story of Glass' })).getAttribute('href')).toContain('/reading/vocab/glass');
  press('Làm lại');
  expect(answerBox().value).toBe('');
  expect(answerBox().disabled).toBe(false);
  expect(screen.queryByRole('region', { name: 'Làm xong bài' })).toBeNull();
});

it('a reading that fails to open is asked for again in place; a missing or closed one says why', async () => {
  replies[ARTICLE_API] = statusError(500);
  const failed = open(ArticlePage, ARTICLE_URL);
  await screen.findByText('Chưa mở được bài đọc.');
  replies[ARTICLE_API] = article;
  press('Thử lại');
  expect(await screen.findByRole('heading', { level: 1, name: 'Milling with the Tide' })).toBeTruthy();
  failed.unmount();
  replies[ARTICLE_API] = statusError(404);
  const missing = open(ArticlePage, ARTICLE_URL);
  await screen.findByText('Không tìm thấy bài đọc này');
  missing.unmount();
  replies[ARTICLE_API] = Object.assign(statusError(403), { detail: 'Đề Cambridge chỉ dành cho học viên đang thuộc lớp.' });
  open(ArticlePage, ARTICLE_URL);
  expect(await screen.findByText('Bài này chưa mở cho bạn')).toBeTruthy();
});
