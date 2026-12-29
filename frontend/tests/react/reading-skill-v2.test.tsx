// UIBASE-0056 lane B6 (item 497): the Reading skill library and its drills
// choose the old or the v2 tree; the drill latches it before the learner can
// answer, and the skimming clock folds the text without losing work or focus.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', async () => {
  // Next keeps useSearchParams in step with history.replaceState; so does this one.
  const { useSyncExternalStore } = await import('react');
  const listeners = new Set<() => void>();
  const replace = window.history.replaceState.bind(window.history);
  window.history.replaceState = (...args) => { replace(...args); listeners.forEach((listener) => listener()); };
  return {
    useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
    usePathname: () => '/reading/skill',
    useSearchParams: () => new URLSearchParams(useSyncExternalStore(
      (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
      () => window.location.search,
    )),
  };
});
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
// One object: a new user on every render would restart every effect that depends on it.
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'a@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';
import ReadingSkillPage from '@/app/(authed-reading)/reading/skill/page';
import { LEARNER_TREE_WAIT_MS } from '@/components/learner/latched-learner-tree';
import { ReadingDetailSwitch } from '@/components/learner/reading-practice/reading-detail-switch';
import { LEARNER_V2_HINT_PREFIX } from '@/components/learner/skill-hub/use-learner-v2';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

const LIST_API = '/api/reading/skill';
const DRILL_URL = '/reading/skill/city-farms';
const DRILL_API = '/api/reading/skill/city-farms';
const SHA = 'a'.repeat(64);
const FOLDED = 'Đã hết giờ đọc lướt. Trả lời theo ý chính bạn nhớ.';

let learnerV2: boolean;
let holdProfile: Promise<void> | null;
let replies: Record<string, unknown>;
let reads: string[];
let writes: Array<{ path: string; body: any }>;

const drill = {
  id: 's1', slug: 'city-farms', title: 'City Farms', difficulty_level: 'intermediate', topic_tags: ['environment'],
  skill_focus: 'skimming', word_count: 280, estimated_minutes: 6, body_markdown: 'City farms grow food near homes.', source_sha256: SHA,
  glossary: [{ term: 'farms', definition: 'nông trại' }],
  questions: [
    { q_num: 1, question_type: 'mcq_single', prompt: 'What is the main idea?', payload: { options: [{ label: 'A', text: 'Food' }, { label: 'B', text: 'Water' }] } },
    { q_num: 2, question_type: 'short_answer', prompt: 'Where do they grow it?', payload: {} },
  ],
};
const item = (n: number) => ({ id: `s${n}`, slug: `drill-${n}`, title: `Skimming · Drill ${n}`, skill_focus: 'skimming', difficulty_level: 'foundation', word_count: 200, estimated_minutes: 4 });
const checks = () => writes.filter((write) => write.path.endsWith('/check'));
const libraryReads = () => reads.filter((path) => path.startsWith('/api/reading/'));
const statusError = (status: number) => Object.assign(new Error('x'), { status });

// Compile the lazily loaded trees first, so no test races their first import.
beforeAll(async () => {
  await Promise.all([
    import('@/components/learner/learner-v2-waiting-frame'),
    import('@/components/learner/practice-list/reading-skill-list-v2'),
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
  replies = { [DRILL_API]: drill, [LIST_API]: { total: 1, items: [item(1)] } };
  useAccount('learner-1');
  Element.prototype.scrollIntoView = vi.fn();
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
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
    const reply = replies[path.split('?')[0]];
    const value = typeof reply === 'function' ? reply(new URLSearchParams(path.split('?')[1])) : reply;
    if (value instanceof Error) throw value;
    return value ?? {};
  };
  const write = async (path: string, body?: any) => {
    writes.push({ path, body });
    if (!path.endsWith('/check')) return { links: [] };
    return {
      results: [{
        q_num: body.answers[0].q_num, correct: true, expected: 'A', explanation: 'Đoạn A nói vậy.', skill_tag: 'skimming',
        evidence: { source: 'grow food', source_sha256: SHA, precision: 'quote', illustrations: [] },
      }],
    };
  };
  Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(read), getWith: vi.fn(read), post: vi.fn(write), postWith: vi.fn(write) } });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

/** The page's client part; its async route wrapper only reads `slug`. */
function DrillPage() {
  return (
    <ReadingDetailSwitch library="skill" slug="city-farms">
      {/* @ts-ignore custom element supplied by the coexistence chrome */}
      <aver-chrome active="reading" />
      <ReadingDetail library="skill" slug="city-farms" />
    </ReadingDetailSwitch>
  );
}

function open(Page: ComponentType, url: string) {
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
  window.history.replaceState(null, '', url);
  return render(<Page />);
}
const openDrill = async (search = '') => {
  const view = open(DrillPage, DRILL_URL + search);
  await screen.findByRole('heading', { level: 1, name: 'City Farms' });
  return view;
};
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const answerBox = () => screen.getByRole('textbox', { name: '2. Where do they grow it?' }) as HTMLInputElement;
const clock = () => screen.getByRole('switch', { name: 'Đọc lướt có giờ · 1 phút' });

describe('both pages', () => {
  const PAGES: Array<[string, ComponentType, string]> = [
    ['/reading/skill', ReadingSkillPage, 'Luyện theo dạng'],
    [DRILL_URL, DrillPage, 'City Farms'],
  ];

  it.each(PAGES)('%s: flag on draws one v2 page with one h1, one main and no old chrome', async (url, Page, title) => {
    const { container } = open(Page, url);
    await screen.findByRole('heading', { level: 1, name: title });
    expect(container.querySelectorAll('main')).toHaveLength(1);
    expect(container.querySelectorAll('h1')).toHaveLength(1);
    expect(container.querySelector('aver-chrome')).toBeNull();
    expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toBe(`${url}?view=all`);
  });

  it.each(PAGES)('%s: ?view=all and flag off both keep the old page and ask the server for the same things', async (url, Page, title) => {
    const next = open(Page, url);
    await screen.findByRole('heading', { level: 1, name: title });
    await waitFor(() => expect(libraryReads()).toHaveLength(1));
    const wanted = [...reads].sort();
    next.unmount();
    for (const [flag, search] of [[true, '?view=all'], [false, '']] as const) {
      learnerV2 = flag;
      delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
      useAccount(flag ? 'learner-1' : 'learner-off');
      reads = [];
      const old = open(Page, url + search);
      await waitFor(() => expect([...reads].sort()).toEqual(wanted));
      expect(old.container.querySelector('aver-chrome')).toBeTruthy();
      expect(old.container.querySelectorAll('main')).toHaveLength(1);
      expect(screen.queryByRole('link', { name: 'Giao diện cũ' })).toBeNull();
      old.unmount();
    }
  });
});

describe('skill library', () => {
  it('filters go to the server, stay on the URL and follow the learner into the drill and back', async () => {
    const list = open(ReadingSkillPage, '/reading/skill?skill=skimming');
    const link = await screen.findByRole('link', { name: 'Drill 1' });
    expect(libraryReads()[0]).toContain('skill=skimming');
    expect(link.closest('[role="row"]')!.textContent).toMatch(/Skimming.*Foundation.*4 phút.*200 từ/);
    fireEvent.change(screen.getByRole('combobox', { name: 'Trình độ' }), { target: { value: 'foundation' } });
    await waitFor(() => expect(libraryReads().at(-1)).toContain('difficulty=foundation'));
    const href = new URL((await screen.findByRole('link', { name: 'Drill 1' }) as HTMLAnchorElement).href);
    expect(href.pathname).toBe('/reading/skill/drill-1');
    list.unmount();
    await openDrill(href.search);
    expect(screen.getByRole('link', { name: 'Luyện theo dạng' }).getAttribute('href')).toBe('/reading/skill?difficulty=foundation&skill=skimming');
  });

  it('a failed list is retried in place; an empty library and an empty filter say different things', async () => {
    replies[LIST_API] = statusError(500);
    open(ReadingSkillPage, '/reading/skill');
    const alert = await screen.findByRole('alert');
    replies[LIST_API] = { items: [], total: 0 };
    fireEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Chưa có bài luyện nào');
    fireEvent.change(screen.getByRole('combobox', { name: 'Kỹ năng' }), { target: { value: 'detail' } });
    const none = (await screen.findByText('Không có bài luyện nào khớp bộ lọc.')).parentElement!;
    fireEvent.click(within(none).getByRole('button', { name: 'Xoá bộ lọc' }));
    await screen.findByText('Chưa có bài luyện nào');
    expect(window.location.search).toBe('');
  });

  it('a failed next batch keeps the rows already shown and can be asked for again', async () => {
    let broken = true;
    replies[LIST_API] = (query: URLSearchParams) => {
      if (query.get('offset') === '0') return { total: 25, items: Array.from({ length: 24 }, (_, n) => item(n + 1)) };
      return broken ? statusError(500) : { total: 25, items: [item(25)] };
    };
    open(ReadingSkillPage, '/reading/skill');
    fireEvent.click(await screen.findByRole('button', { name: 'Xem thêm (24/25)' }));
    await screen.findByText('Chưa tải được phần tiếp theo.');
    expect(screen.getByRole('link', { name: 'Drill 24' })).toBeTruthy();
    broken = false;
    press('Thử lại');
    expect(await screen.findByRole('link', { name: 'Drill 25' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Xem thêm/ })).toBeNull();
    expect(window.location.search).toBe('?batches=2');
  });
});

describe('skill drill', () => {
  it('a profile that arrives after the wait never swaps the tree: typed text stays, one check is sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let release = () => {};
    holdProfile = new Promise<void>((resolve) => { release = resolve; });
    open(DrillPage, DRILL_URL);
    expect(screen.queryByRole('textbox')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_TREE_WAIT_MS); });
    const field = await screen.findByRole('textbox', { name: 'Câu 2' }) as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'near homes' } });
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(50); });
    expect(screen.getByRole('textbox', { name: 'Câu 2' })).toBe(field);
    expect(field.value).toBe('near homes');
    fireEvent.click(within(document.getElementById('rq-card-2')!).getByRole('button', { name: 'Kiểm tra' }));
    await waitFor(() => expect(checks()).toHaveLength(1));
    expect(libraryReads()).toEqual([DRILL_API]);
  });

  it('a double press sends one check to the skill library', async () => {
    await openDrill();
    fireEvent.click(screen.getByRole('radio', { name: 'A. Food' }));
    const send = button('Kiểm tra câu 1');
    fireEvent.click(send);
    fireEvent.click(send);
    await screen.findByText('Đúng.');
    expect(checks()).toEqual([{ path: `${DRILL_API}/check`, body: { answers: [{ q_num: 1, user_answer: 'A' }], source_sha256: SHA } }]);
  });

  it('another account starts with an empty drill', async () => {
    const view = await openDrill();
    fireEvent.change(answerBox(), { target: { value: 'câu của người trước' } });
    useAccount('learner-2');
    view.rerender(<DrillPage />);
    await waitFor(() => expect(libraryReads()).toHaveLength(2));
    expect((await screen.findByRole('textbox', { name: '2. Where do they grow it?' }) as HTMLInputElement).value).toBe('');
  });

  it('the skimming clock is the learner’s choice, and only a skimming drill has it', async () => {
    const first = await openDrill();
    expect(clock().getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('timer')).toBeNull();
    fireEvent.click(clock());
    expect(clock().getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('timer').textContent).toBe('Còn 1:00');
    fireEvent.click(clock());
    expect(screen.queryByRole('timer')).toBeNull();
    first.unmount();
    replies[DRILL_API] = { ...drill, skill_focus: 'scanning' };
    await openDrill();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('time up folds the text, closes the word note and moves the lost focus; the answer stays; the text can be opened again', async () => {
    await openDrill();
    fireEvent.change(answerBox(), { target: { value: 'near homes' } });
    const word = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.glossary-term');
      if (!found) throw new Error('no annotated word yet');
      return found;
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    fireEvent.click(clock());
    word.focus();
    fireEvent.click(word);
    within(screen.getByRole('dialog', { name: 'farms' })).getByRole('button', { name: 'Đóng' }).focus();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByText(FOLDED)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(word.closest('[hidden]')).toBeTruthy();
    expect(document.activeElement).toBe(button('Mở lại bài'));
    expect(answerBox().value).toBe('near homes');
    press('Mở lại bài');
    expect(screen.queryByText(FOLDED)).toBeNull();
    expect(word.closest('[hidden]')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(clock());
    expect(answerBox().value).toBe('near homes');
  });

  it('time up while typing leaves the focus in the answer; evidence opens the folded text', async () => {
    await openDrill();
    press(/^Câu hỏi/);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    fireEvent.click(clock());
    answerBox().focus();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(document.activeElement).toBe(answerBox());
    expect(button(/^Câu hỏi/).getAttribute('aria-pressed')).toBe('true');
    vi.useRealTimers();
    fireEvent.change(answerBox(), { target: { value: 'near homes' } });
    press('Kiểm tra câu 2');
    fireEvent.click(await screen.findByRole('button', { name: 'Xem căn cứ trong bài' }));
    expect(screen.queryByText(FOLDED)).toBeNull();
    expect(button('Bài đọc').getAttribute('aria-pressed')).toBe('true');
  });

  it('a drill that is missing or fails to open says so in words and leads back to the same filtered list', async () => {
    replies[DRILL_API] = statusError(500);
    const failed = open(DrillPage, `${DRILL_URL}?skill=skimming&from=skill`);
    await screen.findByText('Chưa mở được bài luyện.');
    expect(document.body.textContent).not.toContain('500');
    expect(screen.getByRole('link', { name: 'Về danh sách bài luyện' }).getAttribute('href')).toBe('/reading/skill?skill=skimming');
    replies[DRILL_API] = drill;
    press('Thử lại');
    await screen.findByRole('heading', { level: 1, name: 'City Farms' });
    failed.unmount();
    replies[DRILL_API] = statusError(404);
    open(DrillPage, DRILL_URL);
    expect(await screen.findByText('Không tìm thấy bài luyện này')).toBeTruthy();
  });
});
