// LEARNERCORE-0063 T14: the new Today page (`today-v2.tsx`) and the /home
// switch. Cases from plan.md "T14": the four states, the three banners, one
// broken block, N = 0, overdue first, legacy class code without credits, goal
// without an exam date, every null source hides its block, and the seen call
// only after the last row of "Vừa có kết quả" was on screen.
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TodayV2 } from '@/app/(authed-home)/home/today-v2';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: ReactNode }) => <div data-testid="learner-frame">{children}</div>,
}));
vi.mock('@/app/(authed-home)/home/home-behavior', () => ({ HomeBehavior: () => null }));
vi.mock('@/app/(authed-home)/home/page-shell', () => ({ HomeShell: () => <p>legacy shell</p> }));

const NOW = Date.parse('2026-11-23T03:00:00Z');

function row(id: string, { due, missing = false, skill = 'reading' }: { due: string | null; missing?: boolean; skill?: string }) {
  return {
    item_id: id, state: 'assigned', submitted_at: null, score: null, passed_at: null,
    is_late: false, is_missing: missing, writing_expected: null,
    assignment: { id: `a-${id}`, cohort_id: 'c1', title: `Bài ${id}`, skill, due_at: due, content_config: {} },
  };
}

function payload(over: Record<string, unknown> = {}) {
  return {
    student: { name: 'Minh Anh' },
    next_lesson: null,
    assigned: [], assigned_total_open: 0, assigned_due_soon: 0, assigned_due_later: 0,
    resume: [], state: 'learning', banner: null, access: [], credits: null, orders_open: [],
    goal: null, new_results: [], new_results_cursor: null, repeat_error: null,
    trial_today_left: null, open_surveys: [], mock_exams: [], degraded: [],
    ...over,
  };
}

let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;

function mount(body: unknown) {
  get = vi.fn(async () => body);
  post = vi.fn(async () => undefined);
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
  return render(<TodayV2 accountId="learner-1" />);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  push.mockReset();
  // /home now remembers the learner_v2 hint (HOME-V2-NO-FLASH-1); start each test without one.
  window.localStorage.clear();
});

it('reads /api/student/today exactly once and writes nothing on load', async () => {
  mount(payload());
  await screen.findByRole('heading', { level: 1 });
  expect(get).toHaveBeenCalledTimes(1);
  expect(get.mock.calls[0][0]).toBe('/api/student/today');
  expect(post).not.toHaveBeenCalled();
});

it('N = 0 says there is nothing due, never "0 việc" (FR-020)', async () => {
  mount(payload());
  expect(await screen.findByRole('heading', { name: 'Hôm nay không có bài đến hạn.' })).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/0 việc/);
});

const LESSON = { title: 'Bài 3: Mở bài Task 2', href: '/course/lesson?id=l3', course_name: 'IELTS 6.5',
  stage_no: 1, lesson_no: 3, lesson_count: 24, video_seconds: 720, practice_items: 8, resume_seconds: null };

// TODAY-V2-DEGRADED-HEADING-1 (D-631): work that failed to load is never "nothing due" or a short count.
it.each([
  ['assigned failed, nothing counted', { degraded: ['assigned'] }],
  ['assigned failed, a next lesson known', { degraded: ['assigned'], next_lesson: LESSON }],
  ['course read failed, no next lesson', { degraded: ['course_state'] }],
  ['course read failed, no next lesson, work due', { degraded: ['course_state'], assigned_due_soon: 2 }],
])('the heading only greets when %s', async (_label, over) => {
  mount(payload(over));
  expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Chào Minh Anh.');
});

it('a failed course read with a known next lesson, or another failed part, keeps the usual heading', async () => {
  mount(payload({ degraded: ['course_state', 'credits'], next_lesson: LESSON }));
  expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Chào Minh Anh. Hôm nay bạn có 1 việc.');
  cleanup();
  mount(payload({ degraded: ['credits'] }));
  expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Hôm nay không có bài đến hạn.');
});

it('N counts due-soon work before the cap plus the next lesson (FR-020, FR-021)', async () => {
  mount(payload({
    assigned_due_soon: 7, assigned: [row('x', { due: '2026-11-23T10:00:00Z' })],
    next_lesson: { title: 'Bài 3: Mở bài Task 2', href: '/course/lesson?id=l3', course_name: 'IELTS 6.5',
      stage_no: 1, lesson_no: 3, lesson_count: 24, video_seconds: 720, practice_items: 8, resume_seconds: 250 },
  }));
  expect(await screen.findByRole('heading', { name: 'Chào Minh Anh. Hôm nay bạn có 8 việc.' })).toBeTruthy();
  const lesson = screen.getByRole('region', { name: 'Bài tiếp theo trong lộ trình' });
  expect(within(lesson).getByRole('link', { name: 'Học tiếp từ phút 4' }).getAttribute('href')).toBe('/course/lesson?id=l3');
  expect(within(lesson).getByText('IELTS 6.5 · Chặng 1 · Bài 3 trên 24')).toBeTruthy();
  expect(within(lesson).getByText('Video 12 phút · 8 câu luyện')).toBeTruthy();
});

it('next_lesson hides practice item count when practice_items is null', async () => {
  mount(payload({
    assigned_due_soon: 1, assigned: [row('x', { due: '2026-11-23T10:00:00Z' })],
    next_lesson: { title: 'Bài 4: Đọc hiểu', href: '/course/learn/C1/B04', course_name: 'IELTS 6.5',
      stage_no: 1, lesson_no: 4, lesson_count: 24, video_seconds: 720, practice_items: null, resume_seconds: 0 },
  }));
  const lesson = await screen.findByRole('region', { name: 'Bài tiếp theo trong lộ trình' });
  expect(within(lesson).getByText('Video 12 phút')).toBeTruthy();
  expect(within(lesson).queryByText(/câu luyện/)).toBeNull();
});

it('next_lesson null hides the lesson card (FR-021)', async () => {
  mount(payload());
  await screen.findByRole('heading', { level: 1 });
  expect(screen.getByTestId('learner-frame')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Bài tiếp theo trong lộ trình' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Hoàn thành khoá học' })).toBeNull();
});

it('repeat_error renders distinct-session frequency, review link, and hides when null (K-G12-A1)', async () => {
  const view = mount(payload({
    repeat_error: {
      label: 'Hiện tại hoàn thành vs Quá khứ đơn',
      count: 1,
      of: 4,
      review_href: '/grammar/tenses/present-perfect-vs-past',
      total_errors: 2,
    },
  }));
  const block = await screen.findByRole('region', { name: 'Lỗi đang lặp lại' });
  expect(within(block).getByText('Hiện tại hoàn thành vs Quá khứ đơn')).toBeTruthy();
  expect(within(block).getByText('Gặp ở 1 trên 4 bài gần đây.')).toBeTruthy();
  expect(within(block).getByRole('link', { name: 'Ôn 10 phút' }).getAttribute('href')).toBe('/grammar/tenses/present-perfect-vs-past');
  expect(within(block).getByRole('link', { name: 'Xem cả 2 lỗi' }).getAttribute('href')).toBe('/grammar?mode=learning#diem-can-cung-co');
  view.unmount();

  mount(payload({ repeat_error: null }));
  await screen.findByRole('heading', { level: 1 });
  expect(screen.queryByRole('region', { name: 'Lỗi đang lặp lại' })).toBeNull();
});

it('completed_course renders completion line and links when next_lesson is null', async () => {
  mount(payload({
    completed_course: { course_code: 'W1', course_name: 'Khoá Writing nền tảng', lesson_count: 12, href: '/course?course=W1' },
  }));
  const doneBlock = await screen.findByRole('region', { name: 'Hoàn thành khoá học' });
  expect(doneBlock.textContent).toContain('Đã học xong Khoá Writing nền tảng.');
  expect(within(doneBlock).getByRole('link', { name: 'Thi thử' }).getAttribute('href')).toBe('/tests');
  expect(within(doneBlock).getByRole('link', { name: 'Về Lộ trình' }).getAttribute('href')).toBe('/course?course=W1');
});

it('assigned: overdue first with a text label, later count, exact item opened (FR-022)', async () => {
  mount(payload({
    assigned_due_soon: 2, assigned_due_later: 3,
    assigned: [row('late', { due: '2026-11-22T10:00:00Z', missing: true }), row('soon', { due: '2026-11-24T10:00:00Z' })],
  }));
  const block = await screen.findByRole('region', { name: 'Bài được giao, hạn hôm nay và ngày mai' });
  const items = within(block).getAllByRole('listitem');
  expect(items[0].textContent).toMatch(/Bài late/);
  expect(within(items[0]).getByText('Quá hạn')).toBeTruthy();
  expect(within(items[1]).queryByText('Quá hạn')).toBeNull();
  expect(within(block).getByText(/Còn 3 bài hạn sau ngày mai hoặc không có hạn, không tính vào việc hôm nay\./)).toBeTruthy();

  post.mockImplementation(async (url: string) => {
    expect(url).toBe('/api/class/assignments/soon/start');
    return { item_id: 'soon', assignment_id: 'a-soon', skill: 'reading', player_surface: 'reading_exam',
      player_query: { test_id: 'cam18-t1', class_item: 'soon' },
      open_url: '/core-player/launch?surface=reading_exam&test_id=cam18-t1&class_item=soon' };
  });
  const assign = vi.fn();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, assign } });
  fireEvent.click(within(items[1]).getByRole('button', { name: 'Làm bài' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/api/class/assignments/soon/start'));
});

// TODAY-DUE-HOUR-1 (item 1326): work that closes in the middle of the day says at what hour.
describe('due and closing times', () => {
  const zone = process.env.TZ;
  afterEach(() => { process.env.TZ = zone; if (zone === undefined) delete process.env.TZ; });

  it.each(['Asia/Ho_Chi_Minh', 'America/Los_Angeles'])('show the Vietnam hour on a device set to %s; the year only when it is another one', async (device) => {
    process.env.TZ = device;
    mount(payload({
      assigned_due_soon: 2,
      assigned: [row('today', { due: '2026-11-23T12:43:00Z' }), row('newyear', { due: '2026-12-31T17:30:00Z' })],
      mock_exams: [{ title: 'Kỳ thi tối', href: '/mock-exam?exam=e1', closes_at: '2026-11-23T12:43:00Z' }],
    }));
    const [today, newYear, exam] = within(await screen.findByRole('region', { name: 'Bài được giao, hạn hôm nay và ngày mai' })).getAllByRole('listitem');
    expect(within(today).getByText('Hạn 19:43, 23/11')).toBeTruthy();
    expect(within(newYear).getByText('Hạn 00:30, 01/01/2027')).toBeTruthy();
    expect(within(exam).getByText('Đóng 19:43, 23/11')).toBeTruthy();
  });

  it('a missing or unreadable time shows no due line', async () => {
    mount(payload({
      assigned_due_soon: 1,
      assigned: [row('none', { due: null })],
      mock_exams: [
        { title: 'Kỳ thi tối', href: '/mock-exam?exam=e1', closes_at: null },
        { title: 'Kỳ thi sáng', href: '/mock-exam?exam=e2', closes_at: 'soon' },
      ],
    }));
    const block = await screen.findByRole('region', { name: 'Bài được giao, hạn hôm nay và ngày mai' });
    expect(within(block).getAllByRole('listitem')).toHaveLength(3);
    expect(within(block).queryByText(/^(Hạn|Đóng)/)).toBeNull();
  });
});

it('assigned renders Bài quá hạn cũ: N link to /course/assigned when overdue > 14d exist and hides when 0 (TODAY-OVERDUE-OLD-1)', async () => {
  const view = mount(payload({ assigned_overdue_old: 3 }));
  const block = await screen.findByRole('region', { name: 'Bài được giao, hạn hôm nay và ngày mai' });
  const link = within(block).getByRole('link', { name: 'Bài quá hạn cũ: 3' });
  expect(link.getAttribute('href')).toBe('/course/assigned');
  expect(document.body.textContent).not.toMatch(/0 việc/);
  view.unmount();

  mount(payload({ assigned_overdue_old: 0 }));
  await screen.findByRole('heading', { level: 1 });
  expect(screen.queryByRole('link', { name: /Bài quá hạn cũ/ })).toBeNull();
});

it('a broken part fails only its own block (FR-026)', async () => {
  mount(payload({
    degraded: ['assigned'],
    resume: [{ kind: 'listening', title: 'Test 2', href: '/core-player/launch?surface=listening_test&id=lt1', progress: null }],
  }));
  const assigned = await screen.findByRole('region', { name: 'Bài được giao, hạn hôm nay và ngày mai' });
  expect(within(assigned).getByText('Phần này chưa tải được. Các phần khác vẫn dùng được.')).toBeTruthy();
  const resume = screen.getByRole('region', { name: 'Làm tiếp khi rảnh' });
  expect(within(resume).getByRole('link', { name: 'Làm tiếp' }).getAttribute('href')).toBe('/core-player/launch?surface=listening_test&id=lt1');
});

it('D-153: "Làm tiếp khi rảnh" lists an assigned Writing draft with its own label', async () => {
  const href = '/writing/dashboard?view=all&assignment_id=wa-1';
  mount(payload({ resume: [{ kind: 'writing', title: 'Cities and cars', href, progress: null }] }));
  const block = await screen.findByRole('region', { name: 'Làm tiếp khi rảnh' });
  expect(within(block).getByText('Cities and cars')).toBeTruthy();
  expect(within(block).getByText('Writing · bản nháp')).toBeTruthy();
  expect(within(block).getByRole('link', { name: 'Làm tiếp' }).getAttribute('href')).toBe(href);
});

it('credits: one total, two rows by kind, hidden for a legacy class code (FR-024)', async () => {
  const view = mount(payload({ credits: { total: 5, by_kind: { online: 3, class: 2 } } }));
  const block = await screen.findByRole('region', { name: 'Lượt chấm AI' });
  expect(within(block).getByText('Lượt chấm AI lớp cấp cho bạn · cấp kèm mã lớp')).toBeTruthy();
  expect(within(block).getByText('Lượt chấm AI của khoá')).toBeTruthy();
  expect(within(block).getByText('Hết lượt thì liên hệ giáo viên để được cấp thêm.')).toBeTruthy();
  view.unmount();

  mount(payload({ credits: null }));
  await screen.findByRole('heading', { level: 1 });
  expect(screen.queryByRole('region', { name: 'Lượt chấm AI' })).toBeNull();
  expect(document.body.textContent).not.toMatch(/0\/0/);
});

it('goal without an exam date shows only the target (FR-070)', async () => {
  mount(payload({ goal: { target_band: 6.5, exam_date: null, weeks_left: null } }));
  expect(await screen.findByText('Mục tiêu 6.5')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/tuần tới ngày thi/);
});

it('every null source hides its block (FR-026, FR-077)', async () => {
  mount(payload());
  await screen.findByRole('heading', { level: 1 });
  for (const name of ['Bài được giao, hạn hôm nay và ngày mai', 'Làm tiếp khi rảnh', 'Lượt chấm AI',
    'Vừa có kết quả', 'Lỗi đang lặp lại', 'Bài tiếp theo trong lộ trình']) {
    expect(screen.queryByRole('region', { name })).toBeNull();
  }
  expect(document.body.textContent).not.toMatch(/(^|\s)—(\s|$)/);
});

// Scenario 5 (D-633): a stand-in for the browser's viewport watcher.
class FakeObserver {
  static live: FakeObserver[] = [];
  watched: Element[] = [];
  off = false;
  constructor(private readonly notify: (entries: unknown[], self: unknown) => void, readonly options?: IntersectionObserverInit) { FakeObserver.live.push(this); }
  observe(target: Element) { this.watched.push(target); }
  unobserve() {}
  disconnect() { this.off = true; }
  show(target: Element, intersectionRatio: number) {
    if (this.off || !this.watched.includes(target)) return;
    act(() => this.notify([{ target, isIntersecting: intersectionRatio > 0, intersectionRatio }], this));
  }
}
/** `row` is on screen by `ratio`: every live observer that watches it is told. */
const scrollTo = (row: Element, ratio = 1) => FakeObserver.live.forEach((observer) => observer.show(row, ratio));
function watchViewport() {
  FakeObserver.live = [];
  vi.stubGlobal('IntersectionObserver', FakeObserver);
}

const TWO_RESULTS = payload({
  new_results: [
    { kind: 'writing', title: 'Writing Task 2', returned_at: '2026-11-23T01:00:00Z', key: 'writing:e2', href: '/writing/result?essay_id=e2' },
    { kind: 'writing', title: 'Writing Task 1', returned_at: '2026-11-22T01:00:00Z', key: 'writing:e1', href: '/writing/result?essay_id=e1' },
  ],
  new_results_cursor: { seen_until: '2026-11-23T01:00:00Z', seen_key: 'writing:e2' },
});
const resultRows = async () => {
  const rows = within(await screen.findByRole('region', { name: 'Vừa có kết quả' })).getAllByRole('listitem');
  // The rows are drawn before the effect that watches them runs.
  if (window.IntersectionObserver as unknown === FakeObserver) {
    await waitFor(() => expect(FakeObserver.live.some((o) => !o.off && o.watched.some((el) => rows.includes(el as HTMLElement)))).toBe(true));
  }
  return rows;
};

it('sends the seen cursor once, only when the last result has been on screen (FR-078, Scenario 5)', async () => {
  watchViewport();
  mount(TWO_RESULTS);
  const [first, last] = await resultRows();
  expect(post).not.toHaveBeenCalled();
  scrollTo(first);
  scrollTo(last, 0.3);
  expect(post).not.toHaveBeenCalled();
  scrollTo(last, 0.5);
  scrollTo(last);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/student/today/seen',
    { seen_until: '2026-11-23T01:00:00Z', seen_key: 'writing:e2' });
});

it('turning the device to phone width watches again above the bottom bar; what was seen is sent once', async () => {
  let phone = false;
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return query === '(max-width: 767px)' && phone; },
    media: query,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
  const turn = (toPhone: boolean) => act(() => { phone = toPhone; listeners.forEach((listener) => listener()); });
  const watching = () => FakeObserver.live.filter((observer) => !observer.off);
  watchViewport();
  mount(TWO_RESULTS);
  const [, last] = await resultRows();
  // jsdom does not inherit custom properties: the shell's value goes on the row itself.
  last.style.setProperty('--av2-bottombar-h', '64px');
  expect(watching().map((observer) => observer.options?.rootMargin)).toEqual(['0px 0px -0px 0px']);
  turn(true);
  expect(watching().map((observer) => observer.options?.rootMargin)).toEqual(['0px 0px -64px 0px']);
  expect(post).not.toHaveBeenCalled();
  scrollTo(last);
  turn(false);
  scrollTo(last);
  expect(post).toHaveBeenCalledTimes(1);
});

it('a browser that cannot watch the viewport marks the results seen at once', async () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  mount(TWO_RESULTS);
  await resultRows();
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
});

it('a row of the account that left never marks its results seen, and the next account marks its own', async () => {
  watchViewport();
  const view = mount(TWO_RESULTS);
  const [, oldLast] = await resultRows();
  get.mockResolvedValue(payload({
    new_results: [{ kind: 'speaking', title: 'Speaking Part 2', returned_at: '2026-11-23T02:00:00Z', key: 'speaking:s9', href: '/result?id=s9' }],
    new_results_cursor: { seen_until: '2026-11-23T02:00:00Z', seen_key: 'speaking:s9' },
  }));
  view.rerender(<TodayV2 accountId="learner-2" />);
  scrollTo(oldLast);
  await screen.findByText('Speaking Part 2');
  scrollTo(oldLast);
  expect(post).not.toHaveBeenCalled();
  scrollTo((await resultRows())[0]);
  expect(post.mock.calls.map((call) => call[1])).toEqual([{ seen_until: '2026-11-23T02:00:00Z', seen_key: 'speaking:s9' }]);
});

it('no new results: no seen call', async () => {
  mount(payload({ new_results_cursor: null }));
  await screen.findByRole('heading', { level: 1 });
  await act(async () => { await Promise.resolve(); });
  expect(post).not.toHaveBeenCalled();
});

it('a failed seen call is not shown to the learner', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  mount(payload({
    new_results: [{ kind: 'speaking', title: 'Speaking Part 2', returned_at: '2026-11-23T01:00:00Z',
      key: 'speaking:s1', href: '/result?id=s1' }],
    new_results_cursor: { seen_until: '2026-11-23T01:00:00Z', seen_key: 'speaking:s1' },
  }));
  post.mockRejectedValueOnce(new Error('HTTP 503'));
  await screen.findByRole('region', { name: 'Vừa có kết quả' });
  await waitFor(() => expect(warn).toHaveBeenCalled());
  expect(screen.queryByRole('alert')).toBeNull();
});

it('three banners: out of credits, expiring, expired (FR-029)', async () => {
  for (const [banner, title] of [
    ['out_of_credits', 'Bạn đã dùng hết lượt chấm AI.'],
    ['expiring', 'Khoá học của bạn sắp hết hạn.'],
    ['expired', 'Khoá học của bạn đã hết hạn.'],
  ] as const) {
    const view = mount(payload({ banner }));
    expect(await screen.findByText(title)).toBeTruthy();
    view.unmount();
  }
});

it('D-325: the out-of-credits banner keeps its words and links to /account', async () => {
  mount(payload({ banner: 'out_of_credits' }));
  expect(await screen.findByText('Bạn đã dùng hết lượt chấm AI.')).toBeTruthy();
  const body = document.body.textContent ?? '';
  expect(body).toContain('Bài Writing và Speaking mới chưa được chấm cho tới khi có thêm lượt.');
  expect(body).toContain('Luyện Listening, Reading, từ vựng và ngữ pháp vẫn không tính lượt.');
  expect(screen.getByRole('link', { name: 'Xem khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
});

it('D-325: the expiring and expired banners get no /account credits link', async () => {
  for (const banner of ['expiring', 'expired'] as const) {
    const view = mount(payload({ banner }));
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByRole('link', { name: 'Xem khoá học và lượt AI' })).toBeNull();
    view.unmount();
  }
});

it('TODAY-ACCESS-RENEW-1: expiring & expired banners show course title, VN dd/mm date, +N courses, and Đăng ký lại CTA', async () => {
  // 1) Expiring banner with 17:30Z (-> 29/11 VN next day), backend days_left, soonest course + "và 1 khoá khác", and renew link.
  const expiringView = mount(payload({
    state: 'learning',
    banner: 'expiring',
    access: [
      {
        kind: 'online', state: 'active', title: 'Speaking 7.0', product_slug: 'speaking-70',
        expires_at: '2026-12-02T10:00:00Z', days_left: 9, can_renew: true,
      },
      {
        kind: 'online', state: 'active', title: 'Writing 6.5', product_slug: 'writing-65',
        expires_at: '2026-11-28T17:30:00Z', days_left: 6, can_renew: true,
      },
      {
        kind: 'online', state: 'revoked', title: 'Khoá hoàn tiền', product_slug: 'refunded',
        expires_at: '2026-11-24T05:00:00Z', days_left: 1, can_renew: true,
      },
    ],
  }));
  expect(
    await screen.findByText('Khoá Writing 6.5 hết hạn ngày 29/11 (còn 6 ngày) và 1 khoá khác.'),
  ).toBeTruthy();
  const expiringRenew = screen.getByRole('link', { name: 'Đăng ký lại' });
  expect(expiringRenew.getAttribute('href')).toBe('/courses/writing-65/enroll');
  expiringView.unmount();

  // 2) Expired banner under state='no_course' (online-only learner whose course expired) shows title, VN date, and renew link.
  const expiredView = mount(payload({
    state: 'no_course',
    banner: 'expired',
    access: [
      {
        kind: 'online', state: 'expired', title: 'IELTS 6.0', product_slug: 'ielts-6',
        expires_at: '2026-11-20T17:30:00Z', days_left: 0, can_renew: true,
      },
    ],
  }));
  expect(await screen.findByText('Khoá IELTS 6.0 đã hết hạn ngày 21/11.')).toBeTruthy();
  const expiredRenew = screen.getByRole('link', { name: 'Đăng ký lại' });
  expect(expiredRenew.getAttribute('href')).toBe('/courses/ielts-6/enroll');
  expiredView.unmount();

  // 3) Missing product_slug -> omits button while keeping the banner copy.
  const noSlugView = mount(payload({
    state: 'learning',
    banner: 'expiring',
    access: [
      {
        kind: 'online', state: 'active', title: 'Ngữ pháp nền tảng', product_slug: null,
        expires_at: '2026-11-27T08:00:00Z', days_left: 4, can_renew: true,
      },
    ],
  }));
  expect(await screen.findByText('Khoá Ngữ pháp nền tảng hết hạn ngày 27/11 (còn 4 ngày).')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Đăng ký lại' })).toBeNull();
  noSlugView.unmount();

  // COURSE-LABEL-NO-DOUBLE-1 (D-362): a title that already starts with "Khoá" is not doubled.
  const prefixedView = mount(payload({
    state: 'learning',
    banner: 'expiring',
    access: [
      {
        kind: 'online', state: 'active', title: 'Khóa Speaking cấp tốc', product_slug: null,
        expires_at: '2026-11-27T08:00:00Z', days_left: 4, can_renew: true,
      },
    ],
  }));
  expect(await screen.findByText('Khóa Speaking cấp tốc hết hạn ngày 27/11 (còn 4 ngày).')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/Kho[áa]\s+Kh[oó]/);
  prefixedView.unmount();

  // 4) Revoked or can_renew=false -> omits renew button.
  const revokedOnlyView = mount(payload({
    state: 'no_course',
    banner: 'expired',
    access: [
      {
        kind: 'online', state: 'revoked', title: 'Khoá đã thu hồi', product_slug: 'revoked-slug',
        expires_at: '2026-11-20T08:00:00Z', days_left: 0, can_renew: true,
      },
    ],
  }));
  await screen.findByText('Khoá học của bạn đã hết hạn.');
  expect(screen.queryByRole('link', { name: 'Đăng ký lại' })).toBeNull();
  expect(screen.queryByText(/Khoá đã thu hồi/)).toBeNull();
  revokedOnlyView.unmount();

  // 5) 'access' in degraded -> hides banner completely without page error.
  mount(payload({
    state: 'learning',
    banner: 'expiring',
    degraded: ['access'],
    access: [
      {
        kind: 'online', state: 'active', title: 'Writing 6.5', product_slug: 'writing-65',
        expires_at: '2026-11-28T17:30:00Z', days_left: 6, can_renew: true,
      },
    ],
  }));
  expect(await screen.findByRole('heading', { name: 'Hôm nay không có bài đến hạn.' })).toBeTruthy();
  expect(screen.queryByText(/hết hạn/)).toBeNull();
  expect(screen.queryByRole('link', { name: 'Đăng ký lại' })).toBeNull();
  expect(screen.queryByText('Chưa tải được việc hôm nay')).toBeNull();
});

it('RENEW-CREDITS-USABLE-FROM-1: credits_upcoming banner prints VN usable date, links to /account, and shows no renew CTA', async () => {
  const view = mount(payload({
    state: 'learning',
    banner: 'credits_upcoming',
    credits: {
      total: 0,
      by_kind: { online: 0 },
      upcoming_balance: 10,
      upcoming_from: '2026-11-28T17:30:00Z', // 29/11 in Asia/Ho_Chi_Minh
    },
  }));
  expect(await screen.findByText('Lượt của kỳ mới (10) dùng được từ 29/11.')).toBeTruthy();
  const accountLink = screen.getByRole('link', { name: 'Xem tài khoản' });
  expect(accountLink.getAttribute('href')).toBe('/account');
  expect(screen.queryByRole('link', { name: 'Đăng ký lại' })).toBeNull();
  expect(screen.queryByText('Bạn đã dùng hết lượt chấm AI.')).toBeNull();
  view.unmount();

  mount(payload({
    state: 'learning',
    banner: 'credits_upcoming',
    degraded: ['access'],
    credits: { total: 0, by_kind: { online: 0 }, upcoming_balance: 10, upcoming_from: '2026-11-28T17:30:00Z' },
  }));
  expect(await screen.findByRole('heading', { name: 'Hôm nay không có bài đến hạn.' })).toBeTruthy();
  expect(screen.queryByText(/Lượt của kỳ mới/)).toBeNull();
});

it('first_day renders the FirstDay block with primary CTA to next_lesson.href, while learning keeps NextLesson (FR-019, TODAY-FIRST-DAY-1)', async () => {
  const lesson = {
    title: 'Bốn tiêu chí chấm Writing',
    href: '/course/learn/W1/B01',
    course_name: 'Writing for IELTS',
    stage_no: 1,
    lesson_no: 1,
    lesson_count: 24,
    video_seconds: 720,
    practice_items: 3,
    resume_seconds: 0,
  };

  const firstDayView = mount(payload({ state: 'first_day', next_lesson: lesson }));
  expect(await screen.findByRole('heading', { name: 'Chào Minh Anh. Hôm nay bạn có 1 việc.' })).toBeTruthy();
  const firstBlock = screen.getByRole('region', { name: 'Bài đầu tiên' });
  expect(within(firstBlock).getByText('Khoá Writing for IELTS đã mở.')).toBeTruthy();
  expect(within(firstBlock).getByText('Chặng 1 · Bài 1 trên 24')).toBeTruthy();
  expect(within(firstBlock).getByText('Bốn tiêu chí chấm Writing')).toBeTruthy();
  expect(within(firstBlock).getByText('Video 12 phút · 3 câu luyện')).toBeTruthy();
  const startLink = within(firstBlock).getByRole('link', { name: 'Bắt đầu bài 1' });
  expect(startLink.getAttribute('href')).toBe('/course/learn/W1/B01');
  expect(within(firstBlock).getByRole('link', { name: 'Xem cả lộ trình' }).getAttribute('href')).toBe('/course');
  expect(screen.queryByRole('region', { name: 'Bài tiếp theo trong lộ trình' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Chưa có bài nào được giao' })).toBeNull();
  firstDayView.unmount();

  const learningView = mount(payload({ state: 'learning', next_lesson: lesson }));
  const nextBlock = await screen.findByRole('region', { name: 'Bài tiếp theo trong lộ trình' });
  expect(within(nextBlock).getByRole('link', { name: 'Bắt đầu bài' }).getAttribute('href')).toBe('/course/learn/W1/B01');
  expect(screen.queryByRole('region', { name: 'Bài đầu tiên' })).toBeNull();
  learningView.unmount();

  mount(payload({ state: 'first_day' }));
  expect(await screen.findByRole('heading', { name: 'Hôm nay không có bài đến hạn.' })).toBeTruthy();
});

it('no_course: course and activation paths only when live, trial line when known (FR-027)', async () => {
  const view = mount(payload({ state: 'no_course', trial_today_left: 2 }));
  const block = await screen.findByRole('region', { name: 'Bạn chưa có khoá học' });
  expect(within(block).getByText('Chấm thử hôm nay còn 2 bài.')).toBeTruthy();
  expect(
    within(block).getByText('Trong lúc này, bạn vẫn luyện tập được và đọc thư viện miễn phí.'),
  ).toBeTruthy();
  expect(within(block).queryByText(/nhập mã/i)).toBeNull();
  // /courses and /activate are planned/flagged off: no link to a 404, Luyện tập leads as primary.
  expect(within(block).queryByRole('link', { name: 'Xem các khoá' })).toBeNull();
  expect(within(block).queryByRole('link', { name: 'Nhập mã kích hoạt của lớp' })).toBeNull();
  const practiceLink = within(block).getByRole('link', { name: 'Luyện tập' });
  expect(practiceLink.getAttribute('href')).toBe('/practice');
  expect(practiceLink.className).toMatch(/primary/);
  expect(within(block).getByRole('link', { name: 'Đọc thư viện miễn phí' }).getAttribute('href')).toBe('/library');
  view.unmount();

  mount(payload({ state: 'no_course', trial_today_left: null }));
  await screen.findByRole('region', { name: 'Bạn chưa có khoá học' });
  expect(screen.queryByText(/Chấm thử hôm nay/)).toBeNull();
});

it('no_course: when commerce flag is on, Xem các khoá is primary and Luyện tập is secondary (K-D52-S033)', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  vi.resetModules();
  try {
    const { TodayV2: TodayWithCommerce } = await import('@/app/(authed-home)/home/today-v2');
    get = vi.fn(async () => payload({ state: 'no_course', trial_today_left: null }));
    post = vi.fn(async () => undefined);
    Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
    render(<TodayWithCommerce accountId="learner-1" />);
    const block = await screen.findByRole('region', { name: 'Bạn chưa có khoá học' });
    expect(within(block).getByText('Bắt đầu một khoá để có lộ trình và lượt chấm AI.')).toBeTruthy();
    expect(within(block).queryByText(/nhập mã/i)).toBeNull();
    const coursesLink = within(block).getByRole('link', { name: 'Xem các khoá' });
    const practiceLink = within(block).getByRole('link', { name: 'Luyện tập' });
    expect(coursesLink.getAttribute('href')).toBe('/courses');
    expect(coursesLink.className).toMatch(/primary/);
    expect(practiceLink.getAttribute('href')).toBe('/practice');
    expect(practiceLink.className).toMatch(/secondary/);
    expect(within(block).getByRole('link', { name: 'Đọc thư viện miễn phí' }).getAttribute('href')).toBe('/library');
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});

it('no_course: when /activate is live, lead copy mentions activation code with or without /courses (TODAY-NOCOURSE-COPY-1)', async () => {
  vi.resetModules();
  try {
    vi.doMock('@/components/ui/shell/learner-sections', async () => {
      const actual = await vi.importActual<typeof import('@/components/ui/shell/learner-sections')>(
        '@/components/ui/shell/learner-sections',
      );
      return {
        ...actual,
        liveHref: (link: { href: string; today: string | null }) =>
          link.href === '/activate' ? '/activate' : actual.liveHref(link),
      };
    });
    const { TodayV2: TodayWithActivate } = await import('@/app/(authed-home)/home/today-v2');
    get = vi.fn(async () => payload({ state: 'no_course', trial_today_left: null }));
    post = vi.fn(async () => undefined);
    Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
    const view = render(<TodayWithActivate accountId="learner-1" />);
    const block = await screen.findByRole('region', { name: 'Bạn chưa có khoá học' });
    expect(
      within(block).getByText('Nếu giáo viên đã gửi mã kích hoạt, nhập mã để mở khoá học của lớp.'),
    ).toBeTruthy();
    expect(within(block).getByRole('link', { name: 'Nhập mã kích hoạt của lớp' }).getAttribute('href')).toBe('/activate');
    view.unmount();

    vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
    vi.resetModules();
    const { TodayV2: TodayWithBoth } = await import('@/app/(authed-home)/home/today-v2');
    render(<TodayWithBoth accountId="learner-1" />);
    const bothBlock = await screen.findByRole('region', { name: 'Bạn chưa có khoá học' });
    expect(
      within(bothBlock).getByText(
        'Bắt đầu một khoá để có lộ trình và lượt chấm AI, hoặc nhập mã kích hoạt nếu giáo viên đã gửi cho bạn.',
      ),
    ).toBeTruthy();
  } finally {
    vi.unstubAllEnvs();
    vi.doUnmock('@/components/ui/shell/learner-sections');
    vi.resetModules();
  }
});

it('order_pending: order card with a warning and supplement date for needs_info (FR-028)', async () => {
  mount(payload({
    state: 'order_pending',
    orders_open: [{ order_code: 'AV-1029', status: 'needs_info', product_title: 'IELTS 6.5 online', supplement_by: '2026-11-25T10:00:00Z' }],
  }));
  const block = await screen.findByRole('region', { name: 'Đơn đăng ký của bạn' });
  expect(within(block).getByText('Mã đơn AV-1029 · Cần bổ sung thông tin')).toBeTruthy();
  expect(within(block).getByText('Bổ sung trước 25/11/2026 để đơn được xác nhận.')).toBeTruthy();
  expect(within(block).getByText('Cảnh báo')).toBeTruthy();
  expect(screen.queryByText(/Lượt chấm AI/)).toBeNull();
});

it('order_pending with a failed order list shows the order block error, not "no course"', async () => {
  mount(payload({ state: 'order_pending', orders_open: [], degraded: ['orders_open'] }));
  const block = await screen.findByRole('region', { name: 'Đơn đăng ký của bạn' });
  expect(within(block).getByText('Đơn đăng ký')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Bạn chưa có khoá học' })).toBeNull();
});

it('a failed load shows one notice with a retry that calls the API again', async () => {
  get = vi.fn().mockRejectedValueOnce(Object.assign(new Error('HTTP 500'), { status: 500 }))
    .mockResolvedValueOnce(payload());
  post = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
  render(<TodayV2 accountId="learner-1" />);
  expect(await screen.findByText('Chưa tải được việc hôm nay')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  expect(await screen.findByRole('heading', { name: 'Hôm nay không có bài đến hạn.' })).toBeTruthy();
  expect(get).toHaveBeenCalledTimes(2);
});

it.each([
  ['a failed load', Object.assign(new Error('HTTP 500'), { status: 500 }), 'Chưa tải được việc hôm nay'],
  ['a session open on another device', Object.assign(new Error('HTTP 409'), { status: 409, code: 'session_not_current' }),
    'Tài khoản đang mở ở một thiết bị khác.'],
])('%s keeps the page heading "Hôm nay"', async (_name, error, notice) => {
  get = vi.fn().mockRejectedValue(error);
  post = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
  render(<TodayV2 accountId="learner-1" />);
  // Still loading: the page has no name yet, so nothing is announced too early.
  expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  expect((await screen.findByRole('alert')).textContent).toContain(notice);
  expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Hôm nay']);
});

it('a response outside the contract is an error, not a blank page', async () => {
  mount({ state: 'unknown' });
  expect(await screen.findByText('Chưa tải được việc hôm nay')).toBeTruthy();
});

it('a failed class read under no_course shows the assigned warning, not only "no course"', async () => {
  mount(payload({ state: 'no_course', degraded: ['assigned'] }));
  const block = await screen.findByRole('region', { name: 'Bài được giao, hạn hôm nay và ngày mai' });
  expect(within(block).getByText('Bài được giao')).toBeTruthy();
});

it('settles owed Speaking reports after an authenticated read, never after a failed one', async () => {
  const retryAll = vi.fn();
  Object.defineProperty(window, 'SpeakingDebt', { configurable: true, value: { retryAll } });
  mount(payload());
  await screen.findByRole('heading', { level: 1 });
  expect(retryAll).toHaveBeenCalledTimes(1);
  cleanup();
  retryAll.mockReset();
  get = vi.fn().mockRejectedValue(Object.assign(new Error('HTTP 500'), { status: 500 }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
  render(<TodayV2 accountId="learner-1" />);
  await screen.findByText('Chưa tải được việc hôm nay');
  expect(retryAll).not.toHaveBeenCalled();
  Reflect.deleteProperty(window, 'SpeakingDebt');
});

it('switching between two opted-in accounts never shows or marks the old account\'s data', async () => {
  const resultsA = payload({
    student: { name: 'Tài khoản A' },
    new_results: [{ kind: 'writing', title: 'Bài của A', returned_at: '2026-11-23T01:00:00Z',
      key: 'writing:a1', href: '/writing/result?essay_id=a1' }],
    new_results_cursor: { seen_until: '2026-11-23T01:00:00Z', seen_key: 'writing:a1' },
  });
  let releaseA: (value: unknown) => void = () => {};
  let releaseB: (value: unknown) => void = () => {};
  const signals: AbortSignal[] = [];
  get = vi.fn((_path: string, _q: unknown, opts?: { signal?: AbortSignal }) => {
    if (opts?.signal) signals.push(opts.signal);
    return new Promise((resolve) => {
      if (get.mock.calls.length === 1) releaseA = resolve; else releaseB = resolve;
    });
  });
  post = vi.fn(async () => undefined);
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
  const view = render(<TodayV2 accountId="account-a" />);
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  view.rerender(<TodayV2 accountId="account-b" />);
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  expect(signals[0]?.aborted).toBe(true);
  await act(async () => { releaseA(resultsA); });
  expect(screen.queryByText('Bài của A')).toBeNull();
  expect(screen.queryByText(/Tài khoản A/)).toBeNull();
  await act(async () => { releaseB(payload({ student: { name: 'Tài khoản B' } })); });
  expect(await screen.findByRole('heading', { level: 1 })).toBeTruthy();
  expect(screen.queryByText('Bài của A')).toBeNull();
  expect(post).not.toHaveBeenCalledWith('/api/student/today/seen', expect.objectContaining({ seen_key: 'writing:a1' }));
});

it('unmount aborts the pending Today read', async () => {
  let signal: AbortSignal | undefined;
  get = vi.fn((_p: string, _q: unknown, opts?: { signal?: AbortSignal }) => { signal = opts?.signal; return new Promise(() => {}); });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post: vi.fn() } });
  const view = render(<TodayV2 accountId="learner-1" />);
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  view.unmount();
  expect(signal?.aborted).toBe(true);
});

it('TODAY-EMPTY-DAY-ACTIONS-1: shows EmptyDay actions for empty class, hides when assigned/degraded, and demotes Luyện tập when resume exists', async () => {
  const view = mount(payload());
  const block = await screen.findByRole('region', { name: 'Chưa có bài nào được giao' });
  expect(within(block).getByText('Trong lúc chờ, bạn vẫn luyện tập được.')).toBeTruthy();
  const practice = within(block).getByRole('link', { name: 'Luyện tập' });
  expect(practice.getAttribute('href')).toBe('/practice');
  expect(practice.className).toMatch(/primary/);
  expect(within(block).getByRole('link', { name: 'Bài được giao' }).getAttribute('href')).toBe('/course/assigned');
  expect(within(block).getByRole('link', { name: 'Đọc thư viện miễn phí' }).getAttribute('href')).toBe('/library');
  view.unmount();

  const assignedView = mount(payload({ assigned_due_soon: 1, assigned: [row('a1', { due: '2026-11-23T10:00:00Z' })] }));
  await screen.findByRole('region', { name: 'Bài được giao, hạn hôm nay và ngày mai' });
  expect(screen.queryByRole('region', { name: 'Chưa có bài nào được giao' })).toBeNull();
  assignedView.unmount();

  const degradedView = mount(payload({ degraded: ['assigned'] }));
  await screen.findByRole('region', { name: 'Bài được giao, hạn hôm nay và ngày mai' });
  expect(screen.queryByRole('region', { name: 'Chưa có bài nào được giao' })).toBeNull();
  degradedView.unmount();

  mount(payload({
    resume: [{ kind: 'reading', title: 'Đọc hiểu bài 2', href: '/reading?id=r2', progress: { done: 2, total: 10 } }],
  }));
  const resumeEmptyBlock = await screen.findByRole('region', { name: 'Chưa có bài nào được giao' });
  const secondaryPractice = within(resumeEmptyBlock).getByRole('link', { name: 'Luyện tập' });
  expect(secondaryPractice.className).toMatch(/secondary/);
});

// TODAY-ONLINE-NO-LESSONS-1 (D-337): copy chosen by `has_class` plus a live
// online course, never by `access.kind` alone.
const ONLINE_LIVE = { kind: 'online', state: 'active', title: 'IELTS 6.5', product_slug: 'ielts-65', expires_at: '2027-01-30T00:00:00Z', days_left: 42 };

it('TODAY-ONLINE-NO-LESSONS-1: an online-only buyer with an empty day sees course copy and no "Bài được giao"', async () => {
  mount(payload({ has_class: false, access: [ONLINE_LIVE] }));
  const block = await screen.findByRole('region', { name: 'Khoá của bạn chưa có bài mới' });
  expect(within(block).getByText('Trong lúc chờ, bạn vẫn luyện tập được.')).toBeTruthy();
  expect(within(block).getByRole('link', { name: 'Luyện tập' }).getAttribute('href')).toBe('/practice');
  expect(within(block).queryByRole('link', { name: 'Bài được giao' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Chưa có bài nào được giao' })).toBeNull();
});

it('TODAY-ONLINE-NO-LESSONS-1: a failed lesson read shows a retry state, never "chưa có bài mới"', async () => {
  mount(payload({ has_class: false, access: [ONLINE_LIVE], degraded: ['course_state'] }));
  const block = await screen.findByRole('region', { name: 'Bài tiếp theo trong lộ trình' });
  expect(within(block).getByText(/Phần này chưa tải được/)).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Khoá của bạn chưa có bài mới' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Chưa có bài nào được giao' })).toBeNull();
});

it.each([
  ['a class learner', { has_class: true, access: [] }],
  ['a learner with both a class and an online course', { has_class: true, access: [ONLINE_LIVE] }],
  ['an older backend without has_class', { access: [ONLINE_LIVE] }],
  ['an online course that has expired', { has_class: false, access: [{ ...ONLINE_LIVE, state: 'expired' }] }],
])('TODAY-ONLINE-NO-LESSONS-1: %s keeps the class copy and "Bài được giao"', async (_name, over) => {
  mount(payload(over));
  const block = await screen.findByRole('region', { name: 'Chưa có bài nào được giao' });
  expect(within(block).getByRole('link', { name: 'Bài được giao' }).getAttribute('href')).toBe('/course/assigned');
  expect(screen.queryByRole('region', { name: 'Khoá của bạn chưa có bài mới' })).toBeNull();
});

it('TODAY-EMPTY-DAY-ACTIONS-1: hides EmptyDay completely when PRACTICE, ASSIGNED, and LIBRARY are all null', async () => {
  vi.resetModules();
  try {
    vi.doMock('@/components/ui/shell/learner-sections', async () => {
      const actual = await vi.importActual<typeof import('@/components/ui/shell/learner-sections')>(
        '@/components/ui/shell/learner-sections',
      );
      return { ...actual, liveHref: () => null };
    });
    const { TodayV2: TodayNoLiveRoutes } = await import('@/app/(authed-home)/home/today-v2');
    get = vi.fn(async () => payload());
    post = vi.fn(async () => undefined);
    Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
    render(<TodayNoLiveRoutes accountId="learner-1" />);
    await screen.findByRole('heading', { name: 'Hôm nay không có bài đến hạn.' });
    expect(screen.queryByRole('region', { name: 'Chưa có bài nào được giao' })).toBeNull();
  } finally {
    vi.resetModules();
  }
});

// ── /home switch (FR-075) ─────────────────────────────────────────────────────

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: null } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
const profile = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: (id: string | null) => (id && profile.current?.id === id ? profile.current : null),
  subscribeAuthMeProfile: () => () => {},
}));
vi.mock('next/dynamic', () => ({
  default: () => function LazyToday({ accountId }: { accountId: string }) {
    return <p>new tree for {accountId}</p>;
  },
}));

it('flag off or profile not loaded: the legacy tree, unchanged', async () => {
  const { HomeTreeSwitch } = await import('@/app/(authed-home)/home/home-tree-switch');
  profile.current = null;
  const view = render(<HomeTreeSwitch><p>legacy home</p></HomeTreeSwitch>);
  expect(screen.getByText('legacy home')).toBeTruthy();
  view.unmount();
  profile.current = { id: 'learner-1', learner_v2_enabled: false };
  render(<HomeTreeSwitch><p>legacy home</p></HomeTreeSwitch>);
  expect(screen.getByText('legacy home')).toBeTruthy();
  expect(screen.queryByText(/new tree/)).toBeNull();
});

it('flag on for this account: the new tree replaces the legacy one', async () => {
  const { HomeTreeSwitch } = await import('@/app/(authed-home)/home/home-tree-switch');
  profile.current = { id: 'learner-1', learner_v2_enabled: true };
  render(<HomeTreeSwitch><p>legacy home</p></HomeTreeSwitch>);
  expect(screen.getByText('new tree for learner-1')).toBeTruthy();
  expect(screen.queryByText('legacy home')).toBeNull();
});

it("another account's profile never turns the new tree on", async () => {
  const { HomeTreeSwitch } = await import('@/app/(authed-home)/home/home-tree-switch');
  profile.current = { id: 'someone-else', learner_v2_enabled: true };
  render(<HomeTreeSwitch><p>legacy home</p></HomeTreeSwitch>);
  expect(screen.getByText('legacy home')).toBeTruthy();
});

it('a switch to another opted-in account mounts a fresh Today tree', async () => {
  const { HomeTreeSwitch } = await import('@/app/(authed-home)/home/home-tree-switch');
  profile.current = { id: 'learner-1', learner_v2_enabled: true };
  const view = render(<HomeTreeSwitch><p>legacy home</p></HomeTreeSwitch>);
  const first = screen.getByText('new tree for learner-1');
  auth.user = { id: 'learner-2', email: null };
  profile.current = { id: 'learner-2', learner_v2_enabled: true };
  view.rerender(<HomeTreeSwitch><p>legacy home</p></HomeTreeSwitch>);
  const second = screen.getByText('new tree for learner-2');
  expect(second).not.toBe(first);
  expect(first.isConnected).toBe(false);
  auth.user = { id: 'learner-1', email: null };
});

it('HomePage keeps <aver-chrome active="home"> only in legacy fallback when learner_v2 is off', async () => {
  const { default: HomePage } = await import('@/app/(authed-home)/home/page');

  profile.current = { id: 'learner-1', learner_v2_enabled: false };
  const view = render(<HomePage />);
  expect(document.querySelector('aver-chrome[active="home"]')).toBeTruthy();
  expect(screen.getByText('legacy shell')).toBeTruthy();
  view.unmount();

  profile.current = { id: 'learner-1', learner_v2_enabled: true };
  render(<HomePage />);
  expect(document.querySelector('aver-chrome')).toBeNull();
  expect(screen.getByText('new tree for learner-1')).toBeTruthy();
});

// CLASS-OPEN-ERROR-COPY-1 (D-365): a failed open shows learner copy, never the
// raw error; an aborted open shows nothing and the button works again.
const OPEN_FAILURES: Array<[string, () => unknown, string | null]> = [
  ['network', () => new TypeError('Failed to fetch'),
    'Không mở được bài: Không kết nối được máy chủ. Bạn kiểm tra mạng rồi thử lại nhé.'],
  ['502', () => Object.assign(new Error('HTTP 502'), { status: 502 }),
    'Không mở được bài: Máy chủ đang gặp sự cố, bạn thử lại sau ít phút.'],
  ['abort', () => new DOMException('The operation was aborted.', 'AbortError'), null],
];

it.each(OPEN_FAILURES)('assigned: a %s failure on open gives learner copy and frees the button', async (_name, error, toast) => {
  mount(payload({ assigned_due_soon: 1, assigned: [row('soon', { due: '2026-11-24T10:00:00Z' })] }));
  const block = await screen.findByRole('region', { name: 'Bài được giao, hạn hôm nay và ngày mai' });
  post.mockImplementation(async () => { throw error(); });
  fireEvent.click(within(block).getByRole('button', { name: 'Làm bài' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  const button = await within(block).findByRole('button', { name: 'Làm bài' });
  await waitFor(() => expect(button.getAttribute('aria-disabled')).not.toBe('true'));
  if (toast) expect(window.showToast).toHaveBeenCalledWith(toast, 'error', { timeout: 6000 });
  else expect(window.showToast).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
});

// WRITING-PERSONAL-GIVE-HIDDEN-V2-1: work given to one learner belongs to no class.
// What the server answers a paying learner when `entitlements` cannot be read.
it.each([[['access', 'course_state']], [['access']], [['assigned']], [['course_state']]])(
  'no_course with %j unread never says the learner has no course', async (degraded) => {
    mount(payload({ state: 'no_course', degraded }));
    expect(await screen.findByRole('heading', { name: 'Khoá học của bạn' })).toBeTruthy();
    expect(screen.queryByText('Bạn chưa có khoá học')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Xem các khoá' })).toBeNull();
  },
);

it('order_pending with no order in the list and access unread never says the learner has no course', async () => {
  mount(payload({ state: 'order_pending', orders_open: [], degraded: ['access'] }));
  expect(await screen.findByRole('heading', { name: 'Khoá học của bạn' })).toBeTruthy();
  expect(screen.queryByText('Bạn chưa có khoá học')).toBeNull();
});

it.each(['no_course', 'order_pending'])('%s: work given personally shows above the state block', async (state) => {
  mount(payload({ state, assigned_due_soon: 1, assigned: [row('rieng', { due: '2026-11-23T10:00:00Z' })],
    ...(state === 'order_pending' ? { orders_open: [{ order_code: 'AV1', product_name: 'IELTS 6.5', status: 'pending' }] } : {}) }));
  const work = await screen.findByRole('region', { name: 'Bài được giao, hạn hôm nay và ngày mai' });
  expect(within(work).getByText('Bài rieng')).toBeTruthy();
  const all = [...document.querySelectorAll('section')];
  expect(all.indexOf(work as HTMLElement)).toBeLessThan(all.length - 1);
});

// TODAY-RESULTS-NO-COURSE-1 (item 1180): work just returned shows without a course too.
describe.each([
  ['no_course', {}, /Bạn chưa có khoá/],
  ['order_pending', { orders_open: [{ order_code: 'AV-1029', status: 'needs_info', product_title: 'IELTS 6.5 online' }] }, /AV-1029/],
] as const)('1180: %s', (state, over, stateBlock) => {
  const body = (more: Record<string, unknown> = {}) => ({ ...TWO_RESULTS, state, ...over, ...more });

  it('results stand under the given work and above the state block; seen is sent once', async () => {
    watchViewport();
    mount(body({ assigned_due_soon: 1, assigned: [row('rieng', { due: '2026-11-23T10:00:00Z' })] }));
    const [, last] = await resultRows();
    const results = screen.getByRole('region', { name: 'Vừa có kết quả' });
    const work = screen.getByRole('region', { name: 'Bài được giao, hạn hôm nay và ngày mai' });
    const after = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(work.compareDocumentPosition(results) & after).toBeTruthy();
    expect(results.compareDocumentPosition(screen.getAllByText(stateBlock)[0]) & after).toBeTruthy();
    expect(within(results).getAllByRole('link', { name: 'Mở phiếu' }).map((a) => a.getAttribute('href')))
      .toEqual(['/writing/result?essay_id=e2', '/writing/result?essay_id=e1']);
    scrollTo(last);
    scrollTo(last);
    expect(post.mock.calls).toEqual([['/api/student/today/seen', { seen_until: '2026-11-23T01:00:00Z', seen_key: 'writing:e2' }]]);
  });

  it('no result: no block; a failed read: the block says so and the state block stays', async () => {
    mount(body({ new_results: [], new_results_cursor: null }));
    expect((await screen.findAllByText(stateBlock)).length).toBeGreaterThan(0);
    expect(screen.queryByRole('region', { name: 'Vừa có kết quả' })).toBeNull();
    cleanup();
    mount(body({ new_results: [], new_results_cursor: null, degraded: ['new_results'] }));
    expect(await screen.findByRole('region', { name: 'Vừa có kết quả' })).toBeTruthy();
    expect(screen.getAllByText(stateBlock).length).toBeGreaterThan(0);
  });
});

// TODAY-COURSE-BLOCK-RETRY-1 (item 696): "Thử lại" in a failed block.
const ASSIGNED_BLOCK = 'Bài được giao, hạn hôm nay và ngày mai';
const RESUME_ITEM = { kind: 'reading', title: 'Đề đọc số 2', href: '/reading/exam?test_id=r2', progress: null };
const WORK = { assigned_due_soon: 1, assigned: [row('soon', { due: '2026-11-24T10:00:00Z' })] };
const RESULT = { kind: 'writing', key: 'k1', title: 'Phiếu Writing 1', href: '/writing/result?essay_id=e1', returned_at: '2026-11-22T03:00:00Z' };
const retryButton = (name = 'Bài được giao') => screen.getByRole('button', { name: `Thử lại ${name}` });
/** The next read waits for `answer()`. */
function hold(body: unknown) {
  let answer: () => void = () => {};
  const gate = new Promise<void>((resolve) => { answer = resolve; });
  get.mockImplementationOnce(async () => {
    await gate;
    if (body instanceof Error) throw body;
    return body;
  });
  return () => act(async () => { answer(); await gate; await new Promise((r) => setTimeout(r, 0)); });
}

it('696: a retry brings the failed block in, keeps the page up meanwhile, and two clicks send one request', async () => {
  mount(payload({ degraded: ['assigned'], resume: [RESUME_ITEM] }));
  await screen.findByText('Đề đọc số 2');
  const answer = hold(payload({ ...WORK, resume: [RESUME_ITEM] }));
  const button = retryButton();
  button.focus();
  act(() => { button.click(); button.click(); });
  expect(screen.getByRole('button', { name: 'Đang tải Bài được giao' })).toBe(button);
  expect(screen.getByText('Đề đọc số 2')).toBeTruthy();
  fireEvent.click(button);
  await answer();
  expect(get).toHaveBeenCalledTimes(2);
  const block = screen.getByRole('region', { name: ASSIGNED_BLOCK });
  expect(within(block).getByText('Bài soon')).toBeTruthy();
  expect(within(block).queryByRole('button', { name: /Thử lại/ })).toBeNull();
  expect(document.activeElement).toBe(within(block).getByRole('heading', { name: ASSIGNED_BLOCK }));
});

it('696: a block that was fine stays when the new read fails on it', async () => {
  mount(payload({ degraded: ['assigned'], resume: [RESUME_ITEM] }));
  await screen.findByText('Đề đọc số 2');
  const answer = hold(payload({ ...WORK, degraded: ['resume'] }));
  fireEvent.click(retryButton());
  await answer();
  expect(screen.getByText('Bài soon')).toBeTruthy();
  expect(screen.getByText('Đề đọc số 2')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Thử lại/ })).toBeNull();
});

it('696: results just seen stay after a retry and are not marked seen again', async () => {
  mount(payload({ degraded: ['assigned'], new_results: [RESULT],
    new_results_cursor: { seen_until: '2026-11-22T03:00:00Z', seen_key: 'k1' } }));
  await screen.findByText('Phiếu Writing 1');
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  // Item 749: the server keeps sending the latest seen results.
  const answer = hold(payload({ ...WORK, new_results: [{ ...RESULT, seen: true }] }));
  fireEvent.click(retryButton());
  await answer();
  expect(screen.getByText('Bài soon')).toBeTruthy();
  expect(screen.getByText('Phiếu Writing 1')).toBeTruthy();
  expect(post).toHaveBeenCalledTimes(1);
});

it.each([
  ['the request fails', () => Object.assign(new Error('HTTP 500'), { status: 500 })],
  ['the block fails again', () => payload({ degraded: ['assigned', 'resume'] })],
])('696: when %s nothing is lost and the block says so', async (_label, body) => {
  mount(payload({ degraded: ['assigned'], resume: [RESUME_ITEM] }));
  await screen.findByText('Đề đọc số 2');
  const answer = hold(body());
  retryButton().focus();
  fireEvent.click(retryButton());
  await answer();
  expect(screen.getByRole('status').textContent).toBe('Vẫn chưa tải được. Bạn thử lại sau ít phút.');
  expect(screen.getByText('Đề đọc số 2')).toBeTruthy();
  expect(document.activeElement).toBe(retryButton());
  fireEvent.click(retryButton());
  await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
});

it('696: several failed blocks turn busy together on one request', async () => {
  mount(payload({ degraded: ['assigned', 'resume'] }));
  await screen.findByRole('region', { name: 'Làm tiếp khi rảnh' });
  const answer = hold(payload({ degraded: ['resume'], ...WORK }));
  fireEvent.click(retryButton('Làm tiếp khi rảnh'));
  expect(screen.getAllByRole('button', { name: /^Đang tải/ })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Đang tải Bài được giao' }));
  await answer();
  expect(get).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Bài soon')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: /^Thử lại/ })).toHaveLength(1);
});

it('696: the block is gone after the retry: focus goes to the page heading, unless the learner moved on', async () => {
  mount(payload({ degraded: ['resume'], ...WORK }));
  await screen.findByText('Bài soon');
  let answer = hold(payload(WORK));
  retryButton('Làm tiếp khi rảnh').focus();
  fireEvent.click(retryButton('Làm tiếp khi rảnh'));
  await answer();
  expect(screen.queryByRole('region', { name: 'Làm tiếp khi rảnh' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
  cleanup();

  mount(payload({ degraded: ['resume'], ...WORK }));
  await screen.findByText('Bài soon');
  answer = hold(payload(WORK));
  fireEvent.click(retryButton('Làm tiếp khi rảnh'));
  const other = screen.getByRole('button', { name: 'Làm bài' });
  other.focus();
  await answer();
  expect(document.activeElement).toBe(other);
});

it('696: a session taken over by another device still shows its own screen', async () => {
  mount(payload({ degraded: ['assigned'] }));
  await screen.findByRole('region', { name: ASSIGNED_BLOCK });
  const answer = hold(Object.assign(new Error('HTTP 409'), { status: 409, code: 'session_not_current' }));
  fireEvent.click(retryButton());
  await answer();
  expect(screen.getByText('Tài khoản đang mở ở một thiết bị khác.')).toBeTruthy();
});

it('696: an account change drops the late answer and leaves the next account free to retry', async () => {
  const view = mount(payload({ degraded: ['assigned'] }));
  await screen.findByRole('region', { name: ASSIGNED_BLOCK });
  const answer = hold(payload(WORK));
  fireEvent.click(retryButton());
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  view.rerender(<TodayV2 accountId="learner-2" />);
  await screen.findByRole('region', { name: ASSIGNED_BLOCK });
  await answer();
  expect(screen.queryByText('Bài soon')).toBeNull();
  expect(retryButton().getAttribute('aria-disabled')).toBeNull();
});
