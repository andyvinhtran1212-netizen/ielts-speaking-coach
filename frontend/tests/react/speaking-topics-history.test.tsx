// SKILL-HUB-VIEW-ALL-V2-1 (item 554): the v2 Speaking topic picker and history.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
const ME = '550e8400-e29b-41d4-a716-446655440001';
const profile = vi.hoisted(() => ({ value: {} as any }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: any) => <main>{children}</main>,
  useLearnerMe: () => profile.value,
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const drafts = vi.hoisted(() => ({ ready: true, listeners: new Set<() => void>(), saved: null as any, save: vi.fn() }));
vi.mock('@/lib/use-learner-tab-drafts-ready', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => { drafts.listeners.add(listener); return () => { drafts.listeners.delete(listener); }; };
  return { useLearnerTabDraftsReady: () => useSyncExternalStore(subscribe, () => drafts.ready) };
});
const draftsOpen = () => act(() => { drafts.ready = true; drafts.listeners.forEach((listener) => listener()); });
vi.mock('@/lib/learner-tab-drafts.mjs', () => ({
  createLearnerTabDrafts: () => ({
    read: () => ({ value: drafts.saved, restored: Boolean(drafts.saved), status: 'ready', reason: '' }),
    save: (value: any) => { drafts.save(value); return { value, restored: false, status: 'ready', reason: '' }; },
    discard: vi.fn(), dispose: vi.fn(),
  }),
}));

import { validOwnTopic } from '@/components/learner/speaking-setup/own-topic-dialog';
import { SpeakingHistory } from '@/components/learner/speaking-setup/speaking-history';
import { SpeakingTopics } from '@/components/learner/speaking-setup/speaking-topics';

const topic = (n: number, part: number, category: string | null, title = `Topic ${n}`) => ({ id: `t${n}`, title, category, part });
const TOPICS = [
  ...Array.from({ length: 11 }, (_, i) => topic(i + 1, 1, i % 2 ? 'Work' : 'Home')),
  topic(20, 2, 'People', 'A person you admire'),
  topic(30, 3, null, 'Địa lý'),
];
const KEPT = { days_until_audio_purge: 60, days_until_content_purge: null, is_audio_purged: false, is_content_purged: false, is_hidden: false };
const session = (id: string, { retention, ...extra }: any = {}) => ({
  retention: { ...KEPT, ...retention }, id, status: 'completed', mode: 'practice', part: 1, topic: `Topic of ${id}`, started_at: '2026-12-20T03:00:00Z', overall_band: 6.24, ...extra,
});
const post = vi.fn();
const getWith = vi.fn();
const assign = vi.fn();
let topics: any;
let history: { sessions: any[]; total: number } | Error;
let requests: URLSearchParams[];

beforeAll(async () => {
  // The parser is a classic script on this page; run the real one.
  await import('../../public/js/cue-card-detector.js' as string);
  await import('../../public/js/retention-warning.js' as string);
});
beforeEach(() => {
  profile.value = { status: 'ready', me: { permissions: ['practice_part', 'practice_single'] } };
  topics = TOPICS; history = { sessions: [], total: 0 }; requests = []; drafts.saved = null; drafts.ready = true;
  window.sessionStorage.clear();
  getWith.mockImplementation(async (path: string) => {
    const url = new URL(path, 'http://x');
    if (url.pathname === '/topics') { if (topics instanceof Error) throw topics; return topics; }
    if (url.pathname === '/sessions') {
      requests.push(url.searchParams);
      if (history instanceof Error) throw history;
      const page = Number(url.searchParams.get('page'));
      return { ...history, page, page_size: 10, total_pages: Math.ceil(history.total / 10) };
    }
    throw new Error(path);
  });
  post.mockImplementation(async (_p: string, body: any) => ({ id: body.client_session_id, session_id: body.client_session_id, questions: body.questions }));
  (window as any).api = { get: getWith, getWith, postWith: post, post };
  (window as any).getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: ME }, access_token: 'tok' } }, error: null }) },
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

/** The real address, with only leaving the page replaced. */
const stubAssign = () => {
  const real = window.location;
  vi.stubGlobal('location', new Proxy({}, { get: (_t, key) => (key === 'assign' ? assign : (real as any)[key]) }));
};
const openTopics = async (search = '') => {
  window.history.replaceState(null, '', `/speaking${search}`);
  stubAssign();
  render(<SpeakingTopics accountId={ME} />);
  await act(async () => {});
};
const openHistory = async (search = '?tab=history') => {
  window.history.replaceState(null, '', `/speaking${search}`);
  render(<SpeakingHistory accountId={ME} />);
  await act(async () => {});
};
const mode = (name: RegExp) => screen.getByRole('radio', { name }) as HTMLInputElement;
const rows = () => screen.getAllByRole('row').slice(1);
const sessionBodies = () => post.mock.calls.filter(([path]) => path === '/sessions').map(([, body]) => body);
const press = async (name: string | RegExp) => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); }); };

describe('Chọn chủ đề Speaking', () => {
  it.each([
    ['?tab=practice', /Từng câu/], ['?tab=partbpart&part=2', /Theo Part/], ['?view=all', /Theo Part/],
  ])('opens %s on the way of practising it always meant', async (search, chosen) => {
    await openTopics(search);
    expect(mode(chosen).checked).toBe(true);
  });

  it('with one permission only, chooses the allowed way and closes the other', async () => {
    profile.value = { status: 'ready', me: { permissions: ['practice_single'] } };
    await openTopics('?tab=partbpart');
    expect(mode(/Từng câu/).checked).toBe(true);
    expect(mode(/Theo Part/).disabled).toBe(true);
    await press('Bắt đầu: Topic 1');
    expect(sessionBodies()[0]).toMatchObject({ mode: 'practice' });
  });

  it('with neither permission, says so and starts nothing', async () => {
    profile.value = { status: 'ready', me: { permissions: ['practice_full'] } };
    await openTopics('?tab=practice');
    expect(screen.getByText('Luyện Speaking theo chủ đề chưa mở cho bạn')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Bắt đầu/ })).toBeNull();
  });

  it('starts the row that was pressed, with the chosen way of practising', async () => {
    await openTopics('?tab=partbpart&part=2');
    expect(rows()).toHaveLength(1);
    await press('Bắt đầu: A person you admire');
    expect(sessionBodies()).toEqual([expect.objectContaining({ mode: 'test_part', part: 2, topic: 'A person you admire' })]);
    const id = sessionBodies()[0].client_session_id;
    expect(assign).toHaveBeenCalledWith(expect.stringContaining(`session_id=${id}`));
  });

  it('changing the way keeps the filters and the page, and is written on the address', async () => {
    await openTopics('?view=all&part=1&page=2');
    expect(rows()).toHaveLength(1);
    fireEvent.click(mode(/Từng câu/));
    const params = new URLSearchParams(window.location.search);
    expect([params.get('tab'), params.get('part'), params.get('page'), params.get('view')]).toEqual(['practice', '1', '2', null]);
    await press('Bắt đầu: Topic 11');
    expect(sessionBodies()[0]).toMatchObject({ mode: 'practice', part: 1, topic: 'Topic 11' });
  });

  it('filters by Part, group and name without marks, ten rows a page', async () => {
    await openTopics();
    expect(rows()).toHaveLength(10);
    fireEvent.click(screen.getByRole('button', { name: 'Part 1' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Nhóm' }), { target: { value: 'Work' } });
    expect(rows()).toHaveLength(5);
    // Another Part has other groups: the group goes with the old Part.
    fireEvent.click(screen.getByRole('button', { name: 'Part 3' }));
    expect(new URLSearchParams(window.location.search).get('group')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Tất cả' }));
    const box = screen.getByRole('searchbox', { name: 'Tìm chủ đề' });
    fireEvent.change(box, { target: { value: 'dia ly' } });
    fireEvent.submit(box);
    expect(rows().map((row) => within(row).getByRole('button').getAttribute('aria-label'))).toEqual(['Bắt đầu: Địa lý']);
    expect(screen.getByText('1 chủ đề khớp')).toBeTruthy();
  });

  it('finds a topic by its words in any order; Part and group filter after the search', async () => {
    const names = () => rows().map((row) => within(row).getByRole('button').getAttribute('aria-label'));
    topics = [topic(1, 1, 'Home', 'Food at home'), topic(2, 2, 'Home', 'A home with good food')];
    await openTopics('?q=home+food');
    expect(names()).toEqual(['Bắt đầu: Food at home', 'Bắt đầu: A home with good food']);
    cleanup();
    // The whole phrase is in Part 1 only, so Part 2 has no match instead of a looser one.
    await openTopics('?q=food+at+home&part=2');
    expect(screen.getByText('Không có chủ đề nào khớp.')).toBeTruthy();
  });

  it('a failed start is told in that row, and pressing again resends the same run', async () => {
    post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await openTopics();
    await press('Bắt đầu: Topic 3');
    expect(within(rows()[2]).getByRole('alert').textContent).toContain('Chưa bắt đầu được.');
    expect(within(rows()[0]).queryByRole('alert')).toBeNull();
    await press('Bắt đầu: Topic 3');
    const [first, second] = sessionBodies();
    expect(second.client_session_id).toBe(first.client_session_id);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it('a list that did not load offers a retry, never "no topics"', async () => {
    topics = new Error('down');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await openTopics();
    expect(screen.queryByText('Chưa có chủ đề nào')).toBeNull();
    topics = TOPICS;
    await press('Thử lại');
    expect(rows()).toHaveLength(10);
  });
});

describe('Dùng đề của bạn', () => {
  const openOwn = async (search = '') => { await openTopics(search); await press('Dùng đề của bạn'); return screen.getByRole('dialog', { hidden: true }); };
  const go = async (box: HTMLElement) => { await act(async () => { fireEvent.click(within(box).getByRole('button', { name: 'Bắt đầu luyện', hidden: true })); }); };
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function show() { this.open = true; };
    HTMLDialogElement.prototype.close = function close() { this.open = false; };
  });

  it.each([['?tab=practice', 'practice'], ['?tab=partbpart', 'test_part']])('a typed topic starts in %s mode, from the filtered Part', async (search, wanted) => {
    const box = await openOwn(`${search}&part=3`);
    await go(box);
    expect(within(box).getByText('Nhập chủ đề trước khi bắt đầu.')).toBeTruthy();
    fireEvent.change(within(box).getByLabelText('Chủ đề'), { target: { value: '  Work-life balance ' } });
    await go(box);
    expect(sessionBodies()).toEqual([expect.objectContaining({ mode: wanted, part: 3, topic: 'Work-life balance' })]);
    expect(drafts.save).toHaveBeenLastCalledWith(expect.objectContaining({ part: 3, topic: '  Work-life balance ' }));
  });

  it.each([['?tab=practice', 'practice'], ['?tab=partbpart', 'test_part']])('pasted questions go with the run in %s mode', async (search, wanted) => {
    const box = await openOwn(search);
    fireEvent.click(within(box).getByRole('tab', { name: 'Dán câu hỏi', hidden: true }));
    fireEvent.change(within(box).getByLabelText('Câu hỏi của bạn'), { target: { value: 'Do you cook?\n\nWho taught you?' } });
    await go(box);
    expect(sessionBodies()).toEqual([expect.objectContaining({ mode: wanted, part: 1, topic: 'Custom questions' })]);
    const sent = post.mock.calls.find(([path]) => String(path).endsWith('/questions/custom'));
    expect(sent?.[1].questions).toEqual(['Do you cook?', 'Who taught you?']);
  });

  it('a saved draft comes back, and one of another shape is refused', async () => {
    drafts.saved = { kind: 'questions', part: 2, topic: '', questions: 'Describe a trip.' };
    const box = await openOwn('?part=1');
    expect((within(box).getByLabelText('Câu hỏi của bạn') as HTMLTextAreaElement).value).toBe('Describe a trip.');
    expect((within(box).getByRole('radio', { name: 'Part 2', hidden: true }) as HTMLInputElement).checked).toBe(true);
    expect(validOwnTopic(drafts.saved)).toBe(true);
    for (const bad of [null, {}, { ...drafts.saved, part: 4 }, { ...drafts.saved, topic: 'x'.repeat(121) }, { ...drafts.saved, more: 1 }]) {
      expect(validOwnTopic(bad)).toBe(false);
    }
  });

  it('keeps what was typed before the tab draft can be read, takes the rest from the draft and saves the result', async () => {
    drafts.ready = false; drafts.save.mockClear();
    drafts.saved = { kind: 'topic', part: 1, topic: 'Old topic', questions: 'Old question?' };
    const box = await openOwn('?part=1');
    fireEvent.change(within(box).getByLabelText('Chủ đề'), { target: { value: 'New topic' } });
    expect(drafts.save).not.toHaveBeenCalled();
    expect(within(box).queryByText(/chưa lưu được nháp/)).toBeNull();
    draftsOpen();
    expect((within(box).getByLabelText('Chủ đề') as HTMLInputElement).value).toBe('New topic');
    expect(drafts.save).toHaveBeenLastCalledWith({ kind: 'topic', part: 1, topic: 'New topic', questions: 'Old question?' });
    expect(within(box).getByText('Nháp đã được lưu trong tab này.')).toBeTruthy();
  });
});

describe('Bài nói đã làm', () => {
  const rowOf = (title: string) => screen.getAllByRole('row').find((row) => row.textContent?.includes(title))!;

  it('each state of a run leads where the shared rule says, and in-progress ones stay out', async () => {
    const full = { mode: 'test_full', full_test_attempt_id: 'a1', full_test_complete: true, full_test_p1_id: 'p1' };
    history = {
      total: 7,
      sessions: [
        session('s1'), session('p3', { ...full, part: 3 }), session('old', { mode: 'test_full', part: 2, full_test_complete: false }),
        session('fail', { status: 'analysis_failed', overall_band: null }), session('wait', { status: 'submitted', overall_band: null }),
        session('seal', { results_sealed: true, sitting_id: 'sit1', overall_band: 8 }), session('open', { status: 'in_progress' }),
      ],
    };
    await openHistory();
    const link = (id: string) => within(rowOf(`Topic of ${id}`)).queryAllByRole('link').map((a) => a.getAttribute('href'));
    expect(new Set(link('s1'))).toEqual(new Set(['/result?id=s1']));
    expect(new Set(link('p3'))).toEqual(new Set(['/speaking/full-test/result?session_id=p1']));
    expect(rowOf('Topic of p3').textContent).toContain('Thi thử · Part 3');
    expect(new Set(link('old'))).toEqual(new Set(['/result?id=old']));
    expect(link('fail')).toEqual(['/help#cham-loi-mat-luot']);
    expect(rowOf('Topic of fail').textContent).toContain('Chấm lỗi');
    expect(link('wait')).toEqual([]);
    expect(rowOf('Topic of wait').textContent).toContain('Chờ kết quả');
    expect(link('seal')).toEqual(['/tests/mock/result?sitting=sit1']);
    expect(rowOf('Topic of seal').textContent).not.toContain('Band');
    expect(rowOf('Topic of s1').textContent).toContain('Band 6.0');
    expect(rowOf('Topic of open')).toBeUndefined();
  });

  it('asks the server for the page, Part, order and topic on the address', async () => {
    history = { total: 25, sessions: [session('s1')] };
    await openHistory('?tab=history&part=2&sort=score_desc&q=trip&page=2#history');
    expect(Object.fromEntries(requests.at(-1)!)).toEqual({ page: '2', page_size: '10', part: '2', sort: 'score_desc', search: 'trip' });
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: 'Trang sau' })); });
    await waitFor(() => expect(requests.at(-1)!.get('page')).toBe('3'));
    expect(new URLSearchParams(window.location.search).get('tab')).toBe('history');
    await press('Xoá bộ lọc');
    expect(Object.fromEntries(requests.at(-1)!)).toEqual({ page: '1', page_size: '10', sort: 'score_desc' });
  });

  it('an address past the last page opens the last page', async () => {
    history = { total: 12, sessions: [session('s1')] };
    await openHistory('?tab=history&page=9');
    await waitFor(() => expect(requests.at(-1)!.get('page')).toBe('2'));
    expect(screen.getByText(/Trang 2 trên 2/)).toBeTruthy();
  });

  it('warns about a report or recording that is about to be deleted', async () => {
    history = {
      total: 3,
      sessions: [
        session('r1', { retention: { days_until_audio_purge: 0, days_until_content_purge: 5, is_audio_purged: true, is_content_purged: false } }),
        session('r2', { retention: { days_until_audio_purge: 2, days_until_content_purge: 40, is_audio_purged: false, is_content_purged: false } }),
        session('r3', { retention: { days_until_audio_purge: 12, days_until_content_purge: 50, is_audio_purged: false, is_content_purged: false } }),
      ],
    };
    await openHistory();
    expect(rowOf('Topic of r1').textContent).toContain('Báo cáo sẽ bị xoá trong 5 ngày');
    expect(rowOf('Topic of r2').textContent).toContain('Bản ghi âm sẽ bị xoá trong 2 ngày');
    expect(rowOf('Topic of r3').textContent).not.toContain('xoá');
    expect(screen.getByText(/2 bài trong trang này/)).toBeTruthy();
  });

  it('tells no runs, no match and not loaded apart', async () => {
    await openHistory();
    expect(screen.getByText('Bạn chưa có bài nói nào')).toBeTruthy();
    cleanup();
    await openHistory('?tab=history&q=zzz');
    expect(screen.getByText('Không có bài nào khớp.')).toBeTruthy();
    cleanup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    history = new Error('down');
    await openHistory();
    expect(screen.getByText(/Bài của bạn không bị mất/)).toBeTruthy();
    expect(screen.queryByText('Bạn chưa có bài nói nào')).toBeNull();
  });
});
