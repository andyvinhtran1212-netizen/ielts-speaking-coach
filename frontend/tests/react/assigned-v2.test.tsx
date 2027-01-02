// LEARNERCORE-0063 T30a/T30b: the "Bài được giao" v2 page (`assigned-v2.tsx`)
// and the /course/assigned switch. Cases from plan.md "T30a": order of the four
// groups, empty groups hidden, the overdue strip with its count, the button by
// `action`, filters and "Bỏ lọc", the query keeps the choice, flag off renders
// the legacy tree; plus the T30b button.
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Activity } from 'react';

import { AssignedV2 } from '@/app/(authed-my-class)/course/assigned/assigned-v2';
import { selfPracticeHref } from '@/app/(authed-my-class)/course/assigned/assigned-v2-open';

const push = vi.fn();
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
// The real frame is covered by course-frame-517.test.tsx.
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
const admission = vi.hoisted(() => vi.fn(async (_surface: string, query: Record<string, string>) => `/practice/session?session_id=${query.session_id}`));
vi.mock('@/lib/core-player-affinity.mjs', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveCorePlayerAdmissionForNavigation: admission,
}));

const NOW = Date.parse('2026-11-23T03:00:00Z');
const PAST = '2026-11-20T10:00:00Z';
const SOON = '2026-11-25T10:00:00Z';
const LATER = '2026-11-28T10:00:00Z';

type Over = Record<string, unknown>;

function item(id: string, group: string, action: string, over: Over = {}) {
  const { skill = 'reading', due = SOON, submitted = null, assignment = {}, ...rest } = over as Over & {
    skill?: string; due?: string | null; submitted?: string | null; assignment?: Over;
  };
  return {
    item_id: id, state: 'assigned', submitted_at: submitted, score: null, passed_at: null,
    course_action: skill === 'course' ? 'start' : null,
    is_late: false, is_missing: group === 'overdue', writing_expected: null,
    assignment: { id: `a-${id}`, cohort_id: 'c1', cohort_name: 'Lớp 1', title: `Bài ${id}`, skill, due_at: due,
      instructions: null, content_config: {}, ...assignment },
    group, action, accepting: group === 'todo', self_practice_available: action === 'self_practice',
    ...rest,
  };
}

function payload(items: unknown[], over: Over = {}) {
  return { has_class: true, items, repractice: [], homework_stale: false, degraded: [], ...over };
}

let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
const assign = vi.fn();
const REAL_LOCATION = window.location;

function mount(body: unknown, search = '', page = <AssignedV2 accountId="learner-1" />) {
  get = vi.fn(async () => body);
  post = vi.fn(async () => undefined);
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
  window.history.replaceState(null, '', `/course/assigned${search}`);
  return render(page);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
  // Only `assign` is replaced: `search`, `pathname` stay live for the query tests.
  Object.defineProperty(window, 'location', { configurable: true, value: {
    assign,
    get href() { return REAL_LOCATION.href; },
    get origin() { return REAL_LOCATION.origin; },
    get pathname() { return REAL_LOCATION.pathname; },
    get search() { return REAL_LOCATION.search; },
    get hash() { return REAL_LOCATION.hash; },
  } });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  push.mockReset();
  assign.mockReset();
  sessionStorage.clear();
  admission.mockClear();
  Object.defineProperty(window, 'location', { configurable: true, value: REAL_LOCATION });
});

const MIXED = [
  item('done', 'returned', 'result', { skill: 'speaking', submitted: '2026-11-21T10:00:00Z' }),
  item('wait', 'awaiting_review', 'review_submitted', { skill: 'writing', submitted: '2026-11-22T10:00:00Z',
    review_state: 'graded', band: null, result_path: null }),
  item('later', 'todo', 'start', { due: LATER }),
  item('soon', 'todo', 'resume', { due: SOON, state: 'opened' }),
  item('nodue', 'todo', 'start', { due: null }),
  item('late', 'overdue', 'start', { due: PAST, accepting: true }),
  item('closed', 'overdue', 'self_practice', { skill: 'listening', due: PAST }),
];

it('reads /api/student/assigned exactly once and writes nothing on load (FR-095)', async () => {
  mount(payload(MIXED));
  await screen.findByRole('region', { name: 'Cần làm' });
  expect(get).toHaveBeenCalledTimes(1);
  expect(get.mock.calls[0][0]).toBe('/api/student/assigned');
  expect(post).not.toHaveBeenCalled();
  expect(
    screen.getByText('Bài giáo viên giao cho bạn. Khoá và bài học nằm ở thẻ “Các khoá và bài học”.'),
  ).toBeTruthy();
  expect(screen.queryByText(/thẻ bên cạnh/)).toBeNull();
});

it('four groups in a fixed order, sorted inside, the overdue strip counts (FR-096)', async () => {
  mount(payload(MIXED));
  await screen.findByRole('region', { name: 'Cần làm' });
  const titles = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
  expect(titles.slice(0, 4)).toEqual(['Quá hạn · 2', 'Cần làm · 3', 'Chờ giáo viên duyệt · 1', 'Đã trả · 1']);
  expect(screen.getByText('Quá hạn · 2 bài chưa nộp')).toBeTruthy();
  const todo = within(screen.getByRole('region', { name: 'Cần làm' })).getAllByRole('listitem');
  expect(todo.map((li) => li.textContent?.match(/Bài ([a-z]+)/)?.[1])).toEqual(['soon', 'later', 'nodue']);
  expect(within(todo[2]).getByText('Không có hạn nộp')).toBeTruthy();
  // The card counts work not handed in that the server still takes.
  expect(screen.getByRole('link', { name: 'Bài được giao (4)' }).getAttribute('aria-current')).toBe('page');
});

// Item 1268: /course leaves out work more than 14 days overdue; this page's card shows the same number.
const OLD_WORK = [
  item('soon', 'todo', 'start', { skill: 'writing' }),
  ...[3, 20, 40].map((days) => item(`late${days}`, 'overdue', 'start', { skill: 'writing', accepting: true,
    due: new Date(NOW - days * 86_400_000).toISOString() })),
];

it("the card shows the server's number while the list keeps old overdue work (item 1268)", async () => {
  mount(payload(OLD_WORK, { assigned_total_open: 2 }));
  expect(await screen.findByRole('heading', { level: 2, name: 'Quá hạn · 3' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Bài được giao (2)' })).toBeTruthy();
});

it('zero is a real number: the card shows none, the old work stays listed (item 1268)', async () => {
  mount(payload(OLD_WORK.slice(2), { assigned_total_open: 0 }));
  expect(await screen.findByRole('heading', { level: 2, name: 'Quá hạn · 2' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Bài được giao' })).toBeTruthy();
});

it.each([undefined, null, -1, 1.5, '2'])('the card counts the list when the number is %s (item 1268)', async (value) => {
  mount(payload(OLD_WORK, { assigned_total_open: value }));
  await screen.findByRole('region', { name: 'Cần làm' });
  expect(screen.getByRole('link', { name: 'Bài được giao (4)' })).toBeTruthy();
});

it('the card has no number when the list could not be read (item 1268)', async () => {
  mount(payload([], { assigned_total_open: null, degraded: ['items'] }));
  await screen.findByText('Chưa tải được bài được giao.');
  expect(screen.getByRole('link', { name: 'Bài được giao' })).toBeTruthy();
});

it('an empty group is hidden; no work at all says so, with no filters (FR-096)', async () => {
  const view = mount(payload([item('x', 'todo', 'start')]));
  await screen.findByRole('region', { name: 'Cần làm' });
  expect(screen.queryByRole('region', { name: 'Quá hạn' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Đã trả' })).toBeNull();
  view.unmount();
  mount(payload([]));
  expect(await screen.findByText('Giáo viên chưa giao bài nào cho lớp của bạn.')).toBeTruthy();
  expect(screen.queryByLabelText('Kỹ năng')).toBeNull();
  expect(screen.getByRole('link', { name: 'Bài được giao' })).toBeTruthy();
});

it('one button per action, none for `none`; a closed row says so (FR-097, FR-099)', async () => {
  mount(payload([
    ...MIXED,
    item('gone', 'overdue', 'none', { skill: 'speaking', due: PAST }),
  ]));
  const overdue = await screen.findByRole('region', { name: 'Quá hạn' });
  const rows = within(overdue).getAllByRole('listitem');
  const byTitle = (id: string) => rows.find((li) => li.textContent?.includes(`Bài ${id}`))!;
  expect(within(byTitle('late')).getByRole('button', { name: 'Làm bài' })).toBeTruthy();
  expect(within(byTitle('late')).getByText('Quá hạn')).toBeTruthy();
  expect(within(byTitle('closed')).getByText('Không còn nhận bài')).toBeTruthy();
  expect(within(byTitle('closed')).getByRole('button', { name: 'Tự luyện bài này' })).toBeTruthy();
  expect(within(byTitle('gone')).queryByRole('button')).toBeNull();
  const todo = screen.getByRole('region', { name: 'Cần làm' });
  expect(within(todo).getByRole('button', { name: 'Làm tiếp' })).toBeTruthy();
  expect(within(screen.getByRole('region', { name: 'Chờ giáo viên duyệt' })).getByRole('button', { name: 'Xem bài đã nộp' })).toBeTruthy();
  expect(within(screen.getByRole('region', { name: 'Đã trả' })).getByRole('button', { name: 'Xem kết quả' })).toBeTruthy();
});

it('late hand-in label, Vietnam time, band only when returned (FR-097)', async () => {
  mount(payload([
    item('w1', 'returned', 'result', { skill: 'writing', due: '2026-11-13T10:00:00Z', submitted: '2026-11-16T14:10:00Z',
      is_late: true, review_state: 'returned', band: 6.5, result_path: '/writing/result?id=w1' }),
    item('w2', 'awaiting_review', 'review_submitted', { skill: 'writing', submitted: '2026-11-22T10:00:00Z',
      review_state: 'graded', band: null, result_path: null }),
  ]));
  const returned = await screen.findByRole('region', { name: 'Đã trả' });
  expect(within(returned).getByText('Nộp trễ 4 ngày')).toBeTruthy();
  expect(within(returned).getByText(/nộp 21:10, 16\/11/)).toBeTruthy();
  expect(within(returned).getByText('Hạn 17:00, 13/11')).toBeTruthy();
  expect(within(returned).getByText(/Band 6\.5/)).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Chờ giáo viên duyệt' }).textContent).not.toMatch(/Band/);
});

it('a whole band keeps its decimal', async () => {
  mount(payload([
    item('r1', 'returned', 'result', { skill: 'reading', submitted: PAST, review_state: 'returned', score: 6, result_path: '/reading/review?attempt_id=r1' }),
  ]));
  expect(within(await screen.findByRole('region', { name: 'Đã trả' })).getByText(/Band 6\.0/)).toBeTruthy();
});

it('an essay held back by a flag waits, says so, and opens the handed-in essay (876)', async () => {
  const essay = { skill: 'writing', submitted: '2026-11-22T10:00:00Z', band: null, writing_expected: false };
  mount(payload([
    item('flag', 'awaiting_review', 'review_submitted', { ...essay, review_state: 'submitted', is_flagged: true,
      result_path: '/writing/result?essay_id=e-flag' }),
    item('plain', 'awaiting_review', 'review_submitted', { ...essay, review_state: 'submitted',
      result_path: '/writing/result?essay_id=e-plain' }),
  ]));
  const waiting = await screen.findByRole('region', { name: 'Chờ giáo viên duyệt' });
  const row = (id: string) => within(waiting).getAllByRole('listitem').find((li) => li.textContent?.includes(`Bài ${id}`))!;
  expect(within(row('flag')).getByText('Bị đánh dấu')).toBeTruthy();
  expect(within(row('plain')).getByText('Chờ giáo viên duyệt')).toBeTruthy();
  fireEvent.click(within(row('flag')).getByRole('button', { name: 'Xem bài đã nộp' }));
  await waitFor(() => expect(assign).toHaveBeenLastCalledWith('/writing/result?essay_id=e-flag&from=my-class'));
});

it('a row opens its exact item through the class start route (FR-097)', async () => {
  mount(payload([item('soon', 'todo', 'start')]));
  const todo = await screen.findByRole('region', { name: 'Cần làm' });
  post.mockImplementation(async () => ({ item_id: 'soon', assignment_id: 'a-soon', skill: 'reading',
    player_surface: 'reading_exam', player_query: { test_id: 'cam18-t1', class_item: 'soon' } }));
  fireEvent.click(within(todo).getByRole('button', { name: 'Làm bài' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/api/class/assignments/soon/start'));
  await waitFor(() => expect(assign).toHaveBeenCalled());
  expect(String(assign.mock.calls[0][0])).toContain('class_item=soon');
});

it('filters: counts over the whole list, AND, "Bỏ lọc", kept in the query (FR-098)', async () => {
  mount(payload(MIXED));
  await screen.findByRole('region', { name: 'Cần làm' });
  const skill = screen.getByLabelText('Kỹ năng') as HTMLSelectElement;
  const state = screen.getByLabelText('Trạng thái') as HTMLSelectElement;
  expect([...skill.options].map((o) => o.textContent)).toEqual(
    ['Tất cả (7)', 'Writing (1)', 'Speaking (1)', 'Listening (1)', 'Reading (4)']);
  expect([...state.options].map((o) => o.textContent)).toEqual(
    ['Tất cả (7)', 'Quá hạn (2)', 'Cần làm (3)', 'Chờ giáo viên duyệt (1)', 'Đã trả (1)']);
  expect(screen.getByText('Cả 7 bài')).toBeTruthy();

  fireEvent.change(skill, { target: { value: 'reading' } });
  expect(window.location.search).toBe('?skill=reading');
  expect(screen.getByText(/Hiện 4 trên 7 bài/)).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Đã trả' })).toBeNull();

  fireEvent.change(state, { target: { value: 'returned' } });
  expect(window.location.search).toBe('?skill=reading&state=returned');
  expect(screen.getByText('Không có bài nào khớp bộ lọc')).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button', { name: 'Bỏ lọc' })[0]);
  expect(window.location.search).toBe('');
  expect(screen.getByText('Cả 7 bài')).toBeTruthy();
});

it('a reload keeps the filters from the query; an unknown value falls back to all (FR-098)', async () => {
  const view = mount(payload(MIXED), '?skill=writing&state=awaiting_review');
  await screen.findByRole('region', { name: 'Chờ giáo viên duyệt' });
  expect((screen.getByLabelText('Kỹ năng') as HTMLSelectElement).value).toBe('writing');
  expect(screen.queryByRole('region', { name: 'Cần làm' })).toBeNull();
  view.unmount();
  mount(payload(MIXED), '?skill=vocab');
  await screen.findByRole('region', { name: 'Cần làm' });
  expect((screen.getByLabelText('Kỹ năng') as HTMLSelectElement).value).toBe('all');
});

it('a failed read is an error with retry, never "no work" (FR-103)', async () => {
  const view = mount(payload([], { degraded: ['items'] }));
  expect(await screen.findByText('Chưa tải được bài được giao.')).toBeTruthy();
  expect(screen.queryByText('Giáo viên chưa giao bài nào cho lớp của bạn.')).toBeNull();
  view.unmount();
  get = vi.fn(async () => { throw Object.assign(new Error('boom'), { status: 500 }); });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
  render(<AssignedV2 accountId="learner-1" />);
  expect(await screen.findByText('Bài bạn đã nộp không mất.')).toBeTruthy();
  get.mockImplementation(async () => payload([item('x', 'todo', 'start')]));
  fireEvent.click(screen.getByRole('button', { name: 'Thử tải lại' }));
  expect(await screen.findByRole('region', { name: 'Cần làm' })).toBeTruthy();
});

it('no class: the sheet sentence, Practice CTA, no groups; stale ledger: a note (FR-103)', async () => {
  const view = mount(payload([], { has_class: false }));
  expect(await screen.findByText(/Bạn chưa vào lớp nào\./)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Luyện tập' }).getAttribute('href')).toBe('/practice');
  expect(screen.getByRole('link', { name: 'Thư viện' }).getAttribute('href')).toBe('/library');
  expect(screen.getByRole('link', { name: 'Nhập mã kích hoạt của lớp' }).getAttribute('href')).toBe('/activate');
  expect(screen.queryByText('Bài của lớp được chấm thế nào')).toBeNull();
  view.unmount();
  mount(payload([item('x', 'todo', 'start')], { homework_stale: true }));
  expect(await screen.findByText(/Bài bạn vừa nộp có thể chưa hiện ở đây\./)).toBeTruthy();
});

it('re-practice block hidden when empty, shown with the sheet sentence; grading steps (FR-102)', async () => {
  const view = mount(payload([item('x', 'todo', 'start')]));
  await screen.findByRole('region', { name: 'Cần làm' });
  expect(screen.queryByRole('region', { name: 'Khoá được cấp quyền luyện lại' })).toBeNull();
  const steps = within(screen.getByRole('region', { name: 'Bài của lớp được chấm thế nào' })).getAllByRole('listitem');
  expect(steps).toHaveLength(4);
  view.unmount();
  mount(payload([item('x', 'todo', 'start')], { repractice: [{ code: 'C1', title: 'Course 1' }] }));
  const block = await screen.findByRole('region', { name: 'Khoá được cấp quyền luyện lại' });
  expect(within(block).getByText('Course 1')).toBeTruthy();
  expect(within(block).getByText(/không phải bài được giao/)).toBeTruthy();
});

const GRANTS = [{ code: 'RP 1/a', title: 'Luyện lại 6.5' }];
const REPRACTICE = 'Khoá được cấp quyền luyện lại';

it.each([
  ['with assigned work', [item('x', 'todo', 'start')], true],
  ['without assigned work', [], true],
  ['without a class', [], false],
])('D-681 %s: each re-practice course has a link to its lessons', async (_label, items, hasClass) => {
  mount(payload(items as ReturnType<typeof item>[], { has_class: hasClass, repractice: GRANTS }));
  const block = await screen.findByRole('region', { name: REPRACTICE });
  expect(within(block).getByRole('link', { name: /^Xem bài học/ }).getAttribute('href')).toBe('/course?course=RP%201%2Fa#bai-hoc');
});

it.each([true, false])('D-681: a failed grant read is said with a retry, the rest stays (class: %s)', async (hasClass) => {
  mount(payload(hasClass ? [item('x', 'todo', 'start')] : [], { has_class: hasClass, degraded: ['repractice'] }));
  expect(await screen.findByText('Chưa tải được khoá luyện lại.')).toBeTruthy();
  expect(screen.queryByRole('region', { name: REPRACTICE })).toBeNull();
  if (hasClass) expect(screen.getByRole('region', { name: 'Cần làm' })).toBeTruthy();
  else expect(screen.getByText(/Bạn chưa vào lớp nào\./)).toBeTruthy();
  get.mockResolvedValue(payload([], { has_class: hasClass, repractice: GRANTS }));
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  expect(await screen.findByRole('region', { name: REPRACTICE })).toBeTruthy();
  expect(screen.queryByText('Chưa tải được khoá luyện lại.')).toBeNull();
});

// ── "Tự luyện bài này" (T30b, FR-100) ─────────────────────────────────────────

it('self-practice: Listening opens the public launch without the class item', async () => {
  mount(payload([item('closed', 'overdue', 'self_practice', { skill: 'listening', due: PAST })]));
  const overdue = await screen.findByRole('region', { name: 'Quá hạn' });
  post.mockImplementation(async () => ({ skill: 'listening', launch: { href: '/core-player/launch?surface=listening_test&id=L1' } }));
  fireEvent.click(within(overdue).getByRole('button', { name: 'Tự luyện bài này' }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith('/core-player/launch?surface=listening_test&id=L1'));
  expect(post).toHaveBeenCalledWith('/api/class/assignments/closed/self-practice');
  expect(post).not.toHaveBeenCalledWith('/api/class/assignments/closed/start');
});

it('self-practice: Speaking creates a plain session (no class item) and opens the player', async () => {
  mount(payload([item('sp', 'overdue', 'self_practice', { skill: 'speaking', due: PAST })]));
  const overdue = await screen.findByRole('region', { name: 'Quá hạn' });
  post.mockImplementation(async (url: string) => (url === '/sessions'
    ? { id: 'sess-1' }
    : { skill: 'speaking', launch: { session_params: { mode: 'practice', part: 1, topic: 'T1' } } }));
  fireEvent.click(within(overdue).getByRole('button', { name: 'Tự luyện bài này' }));
  await waitFor(() => expect(push).toHaveBeenCalledWith('/practice/session?session_id=sess-1'));
  expect(post).toHaveBeenCalledWith('/sessions', { mode: 'practice', part: 1, topic: 'T1', client_session_id: expect.stringMatching(UUID_V4) });
});

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A server that keeps one session per id and can lose the answer after creating it. */
function speakingServer(loseAnswers: number) {
  const sessions: string[] = [];
  let left = loseAnswers;
  post.mockImplementation(async (url: string, body?: { client_session_id?: string }) => {
    if (url !== '/sessions') return { skill: 'speaking', launch: { session_params: { mode: 'practice', part: 1, topic: 'T1' } } };
    const id = body?.client_session_id || `server-${sessions.length + 1}`;
    if (!sessions.includes(id)) sessions.push(id);
    if (left > 0) { left -= 1; throw new Error('Failed to fetch'); }
    return { id };
  });
  return sessions;
}
const speakingRows = () => payload([
  item('sp1', 'overdue', 'self_practice', { skill: 'speaking', due: PAST }),
  item('sp2', 'overdue', 'self_practice', { skill: 'speaking', due: PAST }),
]);
const selfPracticeButtons = async () => within(await screen.findByRole('region', { name: 'Quá hạn' }))
  .getAllByRole('button', { name: 'Tự luyện bài này' });

it('self-practice: a lost answer then another press opens the one session the server made', async () => {
  mount(speakingRows());
  const sessions = speakingServer(2);
  fireEvent.click((await selfPracticeButtons())[0]);
  await waitFor(() => expect(window.showToast).toHaveBeenCalledTimes(1));
  fireEvent.click((await selfPracticeButtons())[0]);
  await waitFor(() => expect(window.showToast).toHaveBeenCalledTimes(2));
  fireEvent.click((await selfPracticeButtons())[0]);
  await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
  expect(sessions).toHaveLength(1);
  expect(push).toHaveBeenCalledWith(`/practice/session?session_id=${sessions[0]}`);
});

it('self-practice: the id outlives a page reload', async () => {
  mount(payload([]));
  const sessions = speakingServer(1);
  const deps = { accountId: 'learner-1', router: { push }, isCurrent: () => true };
  const load = async () => { vi.resetModules(); return import('@/app/(authed-my-class)/course/assigned/assigned-v2-open'); };
  await expect((await load()).openSelfPractice('sp1', deps)).rejects.toThrow('Failed to fetch');
  await (await load()).openSelfPractice('sp1', deps);
  expect(sessions).toHaveLength(1);
  expect(push).toHaveBeenCalledTimes(1);
});

it('self-practice: another item, another account or a new press after opening asks for a new session', async () => {
  mount(speakingRows());
  const sessions = speakingServer(1);
  fireEvent.click((await selfPracticeButtons())[0]);
  await waitFor(() => expect(window.showToast).toHaveBeenCalledTimes(1));
  fireEvent.click((await selfPracticeButtons())[1]);
  await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
  expect(sessions).toHaveLength(2);
  const answers = post;
  cleanup();

  mount(speakingRows(), '', <AssignedV2 accountId="learner-2" />);
  post.mockImplementation(answers.getMockImplementation()!);
  fireEvent.click((await selfPracticeButtons())[0]);
  await waitFor(() => expect(push).toHaveBeenCalledTimes(2));
  expect(sessions).toHaveLength(3);
  cleanup();

  mount(speakingRows(), '', <AssignedV2 accountId="learner-2" />);
  post.mockImplementation(answers.getMockImplementation()!);
  fireEvent.click((await selfPracticeButtons())[0]);
  await waitFor(() => expect(push).toHaveBeenCalledTimes(3));
  expect(sessions).toHaveLength(4);
  expect(new Set(sessions).size).toBe(4);
});

it('self-practice: an empty Speaking topic is refused before any session is created', async () => {
  mount(payload([item('sp', 'overdue', 'self_practice', { skill: 'speaking', due: PAST })]));
  const overdue = await screen.findByRole('region', { name: 'Quá hạn' });
  post.mockImplementation(async () => ({ skill: 'speaking', launch: { session_params: { mode: 'practice', part: 1, topic: '  ' } } }));
  fireEvent.click(within(overdue).getByRole('button', { name: 'Tự luyện bài này' }));
  await waitFor(() => expect(window.showToast).toHaveBeenCalled());
  expect(post).not.toHaveBeenCalledWith('/sessions', expect.anything());
  expect(push).not.toHaveBeenCalled();
});

it('back from the player via the bfcache releases the open lock', async () => {
  mount(payload([item('a', 'todo', 'self_practice', { skill: 'listening' }), item('b', 'todo', 'self_practice', { skill: 'listening' })]));
  const todo = await screen.findByRole('region', { name: 'Cần làm' });
  post.mockImplementation(async () => ({ skill: 'listening', launch: { href: '/core-player/launch?surface=listening_test&id=L1' } }));
  const [first, second] = within(todo).getAllByRole('button', { name: 'Tự luyện bài này' });
  fireEvent.click(first);
  await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
  fireEvent.click(second);
  expect(post).toHaveBeenCalledTimes(1);
  const shown = new Event('pageshow') as PageTransitionEvent;
  Object.defineProperty(shown, 'persisted', { value: true });
  window.dispatchEvent(shown);
  await waitFor(() => expect(within(todo).getAllByRole('button', { name: 'Tự luyện bài này' })).toHaveLength(2));
  fireEvent.click(within(todo).getAllByRole('button', { name: 'Tự luyện bài này' })[1]);
  await waitFor(() => expect(assign).toHaveBeenCalledTimes(2));
});

function cachedAssignments(mode: 'visible' | 'hidden') {
  return <Activity mode={mode}><AssignedV2 accountId="learner-1" /></Activity>;
}

it('soft Back after opening a Speaking assignment releases the lock to open another', async () => {
  const view = mount(payload([
    item('first', 'overdue', 'self_practice', { skill: 'speaking', due: PAST }),
    item('second', 'overdue', 'self_practice', { skill: 'speaking', due: PAST }),
  ]), '', cachedAssignments('visible'));

  post.mockImplementation(async (url: string, body?: { topic?: string }) => (
    url === '/sessions'
      ? { id: body?.topic }
      : { skill: 'speaking', launch: { session_params: {
        mode: 'practice', part: 1, topic: url.split('/')[4],
      } } }
  ));

  let overdue = await screen.findByRole('region', { name: 'Quá hạn' });
  fireEvent.click(within(overdue).getAllByRole('button', { name: 'Tự luyện bài này' })[0]);
  await waitFor(() => expect(push).toHaveBeenCalledWith('/practice/session?session_id=first'));

  view.rerender(cachedAssignments('hidden'));
  view.rerender(cachedAssignments('visible'));
  overdue = await screen.findByRole('region', { name: 'Quá hạn' });
  fireEvent.click(within(overdue).getAllByRole('button', { name: 'Tự luyện bài này' })[1]);
  await waitFor(() => expect(push).toHaveBeenNthCalledWith(2, '/practice/session?session_id=second'));
});

it('an open pending before soft Back cannot create a session after the route returns', async () => {
  const view = mount(payload([
    item('old', 'overdue', 'self_practice', { skill: 'speaking', due: PAST }),
  ]), '', cachedAssignments('visible'));
  const overdue = await screen.findByRole('region', { name: 'Quá hạn' });
  let finish: (value: unknown) => void = () => {};
  post.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));

  fireEvent.click(within(overdue).getByRole('button', { name: 'Tự luyện bài này' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  view.rerender(cachedAssignments('hidden'));
  view.rerender(cachedAssignments('visible'));
  await screen.findByRole('region', { name: 'Quá hạn' });
  await act(async () => {
    finish({ skill: 'speaking', launch: { session_params: { mode: 'practice', part: 1, topic: 'Old' } } });
  });

  expect(post).toHaveBeenCalledTimes(1);
  expect(push).not.toHaveBeenCalled();
});

it('a pending open is dropped when the page unmounts: no session, no navigation', async () => {
  const view = mount(payload([item('sp', 'overdue', 'self_practice', { skill: 'speaking', due: PAST })]));
  const overdue = await screen.findByRole('region', { name: 'Quá hạn' });
  let release: (value: unknown) => void = () => {};
  post.mockImplementation((url: string) => (url === '/sessions' ? Promise.resolve({ id: 'sess-1' })
    : new Promise((resolve) => { release = resolve; })));
  fireEvent.click(within(overdue).getByRole('button', { name: 'Tự luyện bài này' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  view.unmount();
  release({ skill: 'speaking', launch: { session_params: { mode: 'practice', part: 1, topic: 'T1' } } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(post).not.toHaveBeenCalledWith('/sessions', expect.anything());
  expect(push).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
});

it('returned Speaking shows its score as the band; a course percentage never does', async () => {
  mount(payload([
    item('s1', 'returned', 'result', { skill: 'speaking', submitted: '2026-11-22T10:00:00Z', score: 6.5 }),
    item('c1', 'returned', 'result', { skill: 'course', submitted: '2026-11-21T10:00:00Z', score: 80, course_action: 'review' }),
  ]));
  const returned = await screen.findByRole('region', { name: 'Đã trả' });
  expect(within(returned).getByText(/Band 6\.5/)).toBeTruthy();
  expect(within(returned).queryByText(/Band 80/)).toBeNull(); expect(within(returned).getAllByRole('listitem').length).toBe(2);
});

it('self-practice: a refusal shows the server sentence and keeps the page', async () => {
  mount(payload([item('closed', 'overdue', 'self_practice', { skill: 'reading', due: PAST })]));
  const overdue = await screen.findByRole('region', { name: 'Quá hạn' });
  post.mockImplementation(async () => {
    throw Object.assign(new Error('x'), { status: 409, code: null,
      detail: { error: 'homework_attempt_in_progress', message: 'x' } });
  });
  fireEvent.click(within(overdue).getByRole('button', { name: 'Tự luyện bài này' }));
  await waitFor(() => expect(window.showToast).toHaveBeenCalledWith(
    'Không mở được bài: Bạn còn một lượt làm bài được giao đang dở trên đề này.', 'error', { timeout: 6000 }));
  expect(assign).not.toHaveBeenCalled();
  expect(within(overdue).getByRole('button', { name: 'Tự luyện bài này' })).toBeTruthy();
});

it('a launch href that carries the class item is refused', () => {
  expect(selfPracticeHref('/core-player/launch?surface=reading_exam&test_id=r1')).toBe('/core-player/launch?surface=reading_exam&test_id=r1');
  expect(selfPracticeHref('/core-player/launch?surface=reading_exam&test_id=r1&class_item=i1')).toBeNull();
  expect(selfPracticeHref('https://evil.example/core-player/launch?x=1')).toBeNull();
});

it('a load is dropped when the account changes or the page unmounts', async () => {
  let release: (value: unknown) => void = () => {};
  get = vi.fn(() => new Promise((resolve) => { release = resolve; }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
  const view = render(<AssignedV2 accountId="learner-1" />);
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  const signal = get.mock.calls[0][2]?.signal as AbortSignal | undefined;
  view.unmount();
  expect(signal?.aborted).toBe(true);
  release(payload([item('x', 'todo', 'start')]));
});

it('explains where Writing/Speaking and auto-graded results appear without promising notifications (D-167)', async () => {
  mount(payload([item('x', 'todo', 'start')]));
  const gradingSection = await screen.findByRole('region', { name: 'Bài của lớp được chấm thế nào' });
  const steps = within(gradingSection).getAllByRole('listitem').map((el) => el.textContent);
  expect(steps).toHaveLength(4);
  expect(steps[0]).toBe('Bạn nộp bài trước hạn.');
  expect(steps[3]).toBe('Kết quả Writing và Speaking hiện ở mục "Vừa có kết quả" trên trang Hôm nay; phần chấm tự động có điểm ngay khi bạn nộp.');
  expect(gradingSection.textContent).not.toMatch(/bạn nhận thông báo/i);
});

// ── /course/assigned switch (FR-095) ──────────────────────────────────────────

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: null } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
const profile = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: (id: string | null) => (id && profile.current?.id === id ? profile.current : null),
  subscribeAuthMeProfile: () => () => {},
}));
vi.mock('next/dynamic', () => ({
  default: () => function LazyAssigned({ accountId }: { accountId: string }) {
    return <p>new tree for {accountId}</p>;
  },
}));

it('flag off or profile not loaded: MyClassWorkspace, unchanged', async () => {
  const { AssignedTreeSwitch } = await import('@/app/(authed-my-class)/course/assigned/assigned-tree-switch');
  profile.current = null;
  const view = render(<AssignedTreeSwitch><p>legacy my class</p></AssignedTreeSwitch>);
  expect(screen.getByText('legacy my class')).toBeTruthy();
  view.unmount();
  profile.current = { id: 'learner-1', learner_v2_enabled: false };
  render(<AssignedTreeSwitch><p>legacy my class</p></AssignedTreeSwitch>);
  expect(screen.getByText('legacy my class')).toBeTruthy();
  expect(screen.queryByText(/new tree/)).toBeNull();
});

it('flag on for this account only: the new tree', async () => {
  const { AssignedTreeSwitch } = await import('@/app/(authed-my-class)/course/assigned/assigned-tree-switch');
  profile.current = { id: 'someone-else', learner_v2_enabled: true };
  const view = render(<AssignedTreeSwitch><p>legacy my class</p></AssignedTreeSwitch>);
  expect(screen.getByText('legacy my class')).toBeTruthy();
  view.unmount();
  profile.current = { id: 'learner-1', learner_v2_enabled: true };
  render(<AssignedTreeSwitch><p>legacy my class</p></AssignedTreeSwitch>);
  expect(screen.getByText('new tree for learner-1')).toBeTruthy();
  expect(screen.queryByText('legacy my class')).toBeNull();
});

const OVERDUE_NOTE_TEXT = 'Bài nào còn nhận sẽ có nút làm bài và được ghi "Nộp trễ" kèm số ngày; bài đã đóng hiện "Không còn nhận bài".';

it('ASSIGNED-OVERDUE-NOTE-COPY-1 (D-439): the overdue note promises nothing per skill, rows agree', async () => {
  mount(payload([
    item('essay', 'overdue', 'start', { skill: 'writing', due: PAST, accepting: true }),
    item('audio', 'overdue', 'self_practice', { skill: 'listening', due: PAST, accepting: false }),
  ]));
  const overdue = await screen.findByRole('region', { name: 'Quá hạn' });
  expect(overdue.textContent).toContain(OVERDUE_NOTE_TEXT);
  expect(overdue.textContent).not.toContain('Bài Writing vẫn nộp được');
  expect(overdue.textContent).not.toContain('Giáo viên vẫn nhận bài nộp trễ');
  const rows = within(overdue).getAllByRole('listitem');
  const byTitle = (id: string) => rows.find((li) => li.textContent?.includes(`Bài ${id}`))!;
  expect(within(byTitle('essay')).getByText('Quá hạn')).toBeTruthy();
  expect(within(byTitle('essay')).queryByText('Không còn nhận bài')).toBeNull();
  expect(within(byTitle('audio')).getByText('Không còn nhận bài')).toBeTruthy();
});

it('D-439: two overdue Writing rows follow their own accepting flag, and the closed one promises nothing', async () => {
  mount(payload([
    item('open-essay', 'overdue', 'start', { skill: 'writing', due: PAST, accepting: true }),
    item('shut-essay', 'overdue', 'none', { skill: 'writing', due: PAST, accepting: false }),
  ]));
  const overdue = await screen.findByRole('region', { name: 'Quá hạn' });
  expect(overdue.textContent).toContain(OVERDUE_NOTE_TEXT);
  expect(overdue.textContent).not.toMatch(/Writing vẫn nộp được/);
  const rows = within(overdue).getAllByRole('listitem');
  const byTitle = (id: string) => rows.find((li) => li.textContent?.includes(`Bài ${id}`))!;
  const open = byTitle('open-essay');
  const shut = byTitle('shut-essay');
  expect(within(open).getByRole('button', { name: 'Làm bài' })).toBeTruthy();
  expect(within(open).queryByText('Không còn nhận bài')).toBeNull();
  expect(within(shut).getByText('Không còn nhận bài')).toBeTruthy();
  expect(within(shut).queryByRole('button')).toBeNull();
  expect(shut.textContent).not.toMatch(/nộp được|Nộp trễ|Làm bài/);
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

it.each(OPEN_FAILURES)('a %s failure on open gives learner copy and frees the button', async (_name, error, toast) => {
  mount(payload([item('soon', 'todo', 'start')]));
  const todo = await screen.findByRole('region', { name: 'Cần làm' });
  post.mockImplementation(async () => { throw error(); });
  fireEvent.click(within(todo).getByRole('button', { name: 'Làm bài' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  const button = await within(todo).findByRole('button', { name: 'Làm bài' });
  await waitFor(() => expect(button.getAttribute('aria-disabled')).not.toBe('true'));
  if (toast) expect(window.showToast).toHaveBeenCalledWith(toast, 'error', { timeout: 6000 });
  else expect(window.showToast).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
});

// WRITING-PERSONAL-GIVE-HIDDEN-V2-1: work given to one learner belongs to no class.
it('a learner without a class still sees work given personally, not "no class"', async () => {
  mount(payload([item('rieng', 'todo', 'start', {
    skill: 'writing', state: 'pending', assignment: { cohort_id: null, cohort_name: null, title: 'Task 2: Du lịch' },
  })], { has_class: false }));
  expect(await screen.findByText('Task 2: Du lịch')).toBeTruthy();
  expect(screen.queryByText(/Bạn chưa vào lớp nào/)).toBeNull();
  expect(screen.queryByRole('region', { name: 'Bài của lớp được chấm thế nào' })).toBeNull();
});

it.each([true, false])('an empty list from a failed read is an error, never "no work" (has_class: %s)', async (hasClass) => {
  mount(payload([], { has_class: hasClass, homework_stale: true }));
  expect(await screen.findByText('Chưa tải được bài được giao.')).toBeTruthy();
  expect(screen.queryByText(/Bạn chưa vào lớp nào|Giáo viên chưa giao bài nào/)).toBeNull();
});

// COURSE-TAB-BOUNCE-1 (mục 1029): a class learner never sees the shortcuts of
// /course, so the vocabulary page is linked here, whatever the read answers.
it.each([
  ['with work', () => payload(MIXED)],
  ['in a class, no work', () => payload([])],
  ['without a class', () => payload([], { has_class: false })],
  ['work not readable', () => payload([], { degraded: ['items'] })],
])('one link to "Từ vựng của bạn": %s', async (_case, body) => {
  mount(body());
  const links = await screen.findAllByRole('link', { name: /Từ vựng của bạn/ });
  expect(links.map((link) => link.getAttribute('href'))).toEqual(['/vocabulary/hub']);
  expect(get).toHaveBeenCalledTimes(1);
});

it('the vocabulary link waits for the first answer, and stays when the whole read fails', async () => {
  let fail: (error: Error) => void = () => undefined;
  mount(null);
  cleanup();
  get = vi.fn(() => new Promise((_resolve, reject) => { fail = reject; }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
  render(<AssignedV2 accountId="learner-1" />);
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('link', { name: /Từ vựng của bạn/ })).toBeNull();
  await act(async () => { fail(new Error('offline')); });
  await screen.findByText('Chưa tải được bài được giao.');
  expect(screen.getAllByRole('link', { name: /Từ vựng của bạn/ })).toHaveLength(1);
});

it('the card "Các khoá và bài học" opens the page instead of bouncing back (mục 1029)', async () => {
  mount(payload(MIXED));
  await screen.findByRole('region', { name: 'Cần làm' });
  expect(screen.getByRole('link', { name: 'Các khoá và bài học' }).getAttribute('href')).toBe('/course?view=all');
});

// Mục 1178 · D-1537: failed assigned writing stays in "Chờ giáo viên duyệt" with
// label "Chưa chấm được" and FAILED_ASSIGNED note; flagged wins over failed.
it('shows "Chưa chấm được" and the assigned retry note when grading_failed is true', async () => {
  mount(payload([item('w-fail', 'awaiting_review', 'review_submitted', {
    skill: 'writing',
    submitted: '2026-12-26T10:00:00Z',
    review_state: 'submitted',
    grading_failed: true,
    result_path: '/writing/result?id=essay-fail',
    assignment: { title: 'Task 2: Môi trường' },
  })]));
  const group = await screen.findByRole('region', { name: 'Chờ giáo viên duyệt' });
  expect(group.textContent).toContain('Chưa chấm được');
  expect(group.textContent).toContain('Lần chấm này bị lỗi, không phải do bài của bạn. Hãy nhắn giáo viên của bạn để được chấm lại.');
  expect(screen.getByRole('button', { name: 'Xem bài đã nộp' })).toBeTruthy();
});

it('keeps "Bị đánh dấu" and omits the failed note when both is_flagged and grading_failed are true', async () => {
  mount(payload([item('w-flag-fail', 'awaiting_review', 'review_submitted', {
    skill: 'writing',
    submitted: '2026-12-26T10:00:00Z',
    review_state: 'submitted',
    is_flagged: true,
    grading_failed: true,
    result_path: '/writing/result?id=essay-flag-fail',
    assignment: { title: 'Task 2: Đô thị' },
  })]));
  const group = await screen.findByRole('region', { name: 'Chờ giáo viên duyệt' });
  expect(group.textContent).toContain('Bị đánh dấu');
  expect(group.textContent).not.toContain('Chưa chấm được');
  expect(group.textContent).not.toContain('Lần chấm này bị lỗi');
  expect(screen.getByRole('button', { name: 'Xem bài đã nộp' })).toBeTruthy();
});
