// Item 615 B (D-727): coming back to Today, "Bài được giao" or the session page
// draws what was shown at once, then reads the news behind it, once. The ways
// back are the ones measured in a browser: out of the bfcache, where
// AuthProvider checks the session again and the page is mounted again (slow
// check) or stays (quick check), and inside the app, where Next keeps the page
// in a hidden <Activity> and runs its effects again.
import { Activity, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TodayV2 } from '@/app/(authed-home)/home/today-v2';
import { AssignedV2 } from '@/app/(authed-my-class)/course/assigned/assigned-v2';
import { ClassSessionsV2 } from '@/app/(authed-my-class)/course/class/class-sessions-v2';
import { AuthProvider, useAuth } from '@/lib/auth/auth-provider';

const router = vi.hoisted(() => ({ push: () => {} }));
const openTask = vi.hoisted(() => vi.fn());
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => '/home' }));
vi.mock('@/lib/class-assignment-open', () => ({ openClassAssignment: openTask }));

type Over = Record<string, unknown>;
const item = (id: string) => ({
  item_id: id, state: 'assigned', submitted_at: null, score: null, passed_at: null, course_action: null,
  is_late: false, is_missing: false, writing_expected: null, group: 'todo', action: 'start', accepting: true,
  self_practice_available: false, lesson_id: 'L1',
  assignment: { id: `a-${id}`, cohort_id: 'c1', cohort_name: null, title: `Bài ${id}`,
    skill: id === 'nghe' ? 'listening' : 'reading', due_at: '2099-12-30T10:00:00Z', instructions: null, content_config: {} },
});
const assigned = (ids: string[]) => ({
  has_class: true, items: ids.map(item), repractice: [], homework_stale: false, degraded: [] });
const today = (ids: string[], over: Over = {}) => ({
  student: { name: 'Minh Anh' }, next_lesson: null, assigned: ids.map(item), assigned_due_soon: ids.length,
  assigned_due_later: 0, resume: [], state: 'learning', has_class: true, banner: null, access: [], credits: null,
  orders_open: [], goal: null, new_results: [], new_results_cursor: null, repeat_error: null, trial_today_left: null,
  open_surveys: [], mock_exams: [], degraded: [], ...over });
const results = (...ids: string[]) => ({
  new_results: ids.map((id) => ({ kind: 'writing', title: `Kết quả ${id}`, returned_at: '2026-12-22T01:00:00Z',
    key: `writing:${id}`, href: `/writing/result?essay_id=${id}` })),
  new_results_cursor: { seen_until: '2026-12-22T01:00:00Z', seen_key: `writing:${ids[0]}` } });
const klass = {
  has_class: true, class: { id: 'c1', name: 'Lớp tối', description: null, course: null }, class_count: 1, assignments: [],
  lessons: ['L1', 'L2', 'L3'].map((id, i) => ({ id, cohort_id: 'c1', cohort_name: 'Lớp tối', title: `Chủ đề ${id}`,
    lesson_no: i + 1, lesson_date: `2099-12-2${i}`, body_md: '', attachments: [], created_at: 'x' })),
  classes: [{ id: 'c1', name: 'Lớp tối', description: null, course: null, instructor: null, weekly_schedule: [] }],
  progress: { total: 0, submitted: 0, todo: 0, missing: 0, late: 0, on_time_pct: null }, degraded: [],
};

const TODAY = '/api/student/today', ASSIGNED = '/api/student/assigned', CLASS = '/api/class/me';
let answers: Record<string, unknown>;
let get: ReturnType<typeof vi.fn>;
/** Answers are held back until `arrive()`, so the page is read before them. */
let held: Array<() => void> | null;
const calls = (path: string) => get.mock.calls.filter(([asked]) => asked === path).length;
const settle = () => act(async () => { for (let i = 0; i < 15; i += 1) await Promise.resolve(); });
const arrive = async () => { held?.forEach((go) => go()); held = null; await settle(); };

const user = (id: string) => ({ user: { id, email: `${id}@example.test` } });
let session: ReturnType<typeof user> | null;
let signal: (event: string, next: typeof session) => void;
let auth: {
  onAuthStateChange: (tell: typeof signal) => { data: { subscription: { unsubscribe: () => void } } };
  getSession: () => Promise<{ data: { session: typeof session } }>;
};

const PAGES = {
  'Hôm nay': { Page: TodayV2, path: TODAY, answer: today },
  'Bài được giao': { Page: AssignedV2, path: ASSIGNED, answer: assigned },
  'Buổi học': { Page: ClassSessionsV2, path: ASSIGNED, answer: assigned },
};
type Name = keyof typeof PAGES;

/** What the page switches do: the page is there only for a signed-in account. */
function Switch({ Page }: { Page: typeof TodayV2 }) {
  const { status, user: account } = useAuth();
  return status === 'signed-in' && account ? <Page key={account.id} accountId={account.id} /> : <p>Chờ phiên</p>;
}
const app = (name: Name, away: boolean) => (
  <AuthProvider><Activity mode={away ? 'hidden' : 'visible'}><Switch Page={PAGES[name].Page} /></Activity></AuthProvider>
);
async function open(name: Name) {
  const view = render(app(name, false));
  await settle();
  return view;
}
/** Leaves for a page of another site and comes back: the browser's events, in its order. */
function outOfCache() {
  const transition = (type: string) => window.dispatchEvent(Object.assign(new Event(type), { persisted: true }));
  transition('pagehide');
  document.dispatchEvent(new Event('visibilitychange'));
  transition('pageshow');
}
/** Longer than the wait before a page that stayed reads again. */
const later = () => act(async () => { await new Promise((go) => { setTimeout(go, 130); }); });
const WAYS = {
  'bfcache (page stayed)': async () => {
    await act(async () => { outOfCache(); });
    await later();
  },
  'bfcache (mounted again)': async () => {
    let confirm!: () => void;
    const checking = new Promise<void>((go) => { confirm = go; });
    const read = auth.getSession;
    auth.getSession = async () => { await checking; return read(); };
    act(outOfCache);
    // Nothing of the account is drawn while its session is being checked.
    expect(screen.getByText('Chờ phiên')).toBeTruthy();
    expect(screen.queryByText(/^Bài /)).toBeNull();
    auth.getSession = read;
    confirm();
    await later();
  },
  'in the app (Activity)': async (name: Name, view: ReturnType<typeof render>) => {
    view.rerender(app(name, true));
    await settle();
    view.rerender(app(name, false));
    await settle();
  },
};
const task = (id: string) => screen.queryByText(`Bài ${id}`);

beforeEach(() => {
  held = null;
  answers = { [TODAY]: today(['một']), [ASSIGNED]: assigned(['một']), [CLASS]: klass };
  get = vi.fn(async (path: string) => {
    if (held) await new Promise<void>((go) => { held!.push(go); });
    if (answers[path] instanceof Error) throw answers[path];
    return answers[path];
  });
  session = user('u1');
  auth = {
    onAuthStateChange: (tell) => { signal = tell; return { data: { subscription: { unsubscribe() {} } } }; },
    getSession: async () => ({ data: { session } }),
  };
  Object.defineProperty(window, 'getSupabase', { configurable: true, value: () => ({ auth }) });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post: vi.fn(async () => undefined) } });
  Object.defineProperty(window, 'SpeakingDebt', { configurable: true, value: { retryAll: vi.fn() } });
  openTask.mockReset();
  window.history.replaceState(null, '', '/x');
});
afterEach(async () => {
  await act(async () => { signal('SIGNED_OUT', null); });
  cleanup();
  for (const name of ['getSupabase', 'api', 'SpeakingDebt']) Reflect.deleteProperty(window, name);
});

describe.each(Object.keys(WAYS) as Array<keyof typeof WAYS>)('back by %s', (way) => {
  it.each(Object.keys(PAGES) as Name[])('%s: the old page is there before the answer, then the new work', async (name) => {
    const view = await open(name);
    answers[PAGES[name].path] = PAGES[name].answer(['một', 'hai']);
    held = [];
    await WAYS[way](name, view);
    expect(task('một')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Đang tải/);
    expect(calls(PAGES[name].path)).toBe(2);
    await arrive();
    expect(task('hai')).toBeTruthy();
  });

  it.each(Object.keys(PAGES) as Name[])('%s: a failed read keeps the old page', async (name) => {
    const view = await open(name);
    answers[TODAY] = answers[ASSIGNED] = answers[CLASS] = new Error('down');
    await WAYS[way](name, view);
    expect(calls(PAGES[name].path)).toBe(2);
    expect(task('một')).toBeTruthy();
    expect(screen.queryByText(/Chưa tải được/)).toBeNull();
  });

  it('results already marked seen are all still there', async () => {
    answers[TODAY] = today([], results('b', 'a'));
    const view = await open('Hôm nay');
    // Item 749: the server itself sends seen results again, marked `seen`.
    answers[TODAY] = today([], { new_results_cursor: null,
      new_results: results('b', 'a').new_results.map((row) => ({ ...row, seen: true })) });
    for (let times = 0; times < 2; times += 1) await WAYS[way]('Hôm nay', view);
    expect(screen.getAllByText(/^Kết quả/).map((row) => row.textContent)).toEqual(['Kết quả b', 'Kết quả a']);
    expect(window.api.post).toHaveBeenCalledTimes(1);
  });

  it('a task opened from Today can be opened again', async () => {
    openTask.mockResolvedValue(undefined);
    const view = await open('Hôm nay');
    const button = () => within(task('một')!.closest('li')!).getByRole('button');
    fireEvent.click(button());
    await settle();
    await WAYS[way]('Hôm nay', view);
    fireEvent.click(button());
    expect(openTask).toHaveBeenCalledTimes(2);
  });

  it('an owed Speaking report is settled each time the page is entered', async () => {
    const view = await open('Hôm nay');
    await WAYS[way]('Hôm nay', view);
    expect((window as unknown as { SpeakingDebt: { retryAll: unknown } }).SpeakingDebt.retryAll)
      .toHaveBeenCalledTimes(way === 'bfcache (page stayed)' ? 1 : 2);
  });

  it('the filter and the open session are kept', async () => {
    window.history.replaceState(null, '', '/x?skill=reading');
    answers[ASSIGNED] = assigned(['một', 'nghe']);
    const list = await open('Bài được giao');
    held = [];
    await WAYS[way]('Bài được giao', list);
    expect(task('một')).toBeTruthy();
    expect(task('nghe')).toBeNull();
    await arrive();
    cleanup();

    window.history.replaceState(null, '', '/x');
    const view = await open('Buổi học');
    const row = within(screen.getByRole('region', { name: 'Các buổi học' })).getAllByRole('listitem')[2];
    fireEvent.click(within(row).getByRole('button'));
    held = [];
    await WAYS[way]('Buổi học', view);
    expect(screen.getByRole('article').getAttribute('aria-label')).toMatch(/Chủ đề L3/);
    await arrive();
    expect(screen.getByRole('article').getAttribute('aria-label')).toMatch(/Chủ đề L3/);
  });
});

it('a link to another session wins over the session left open', async () => {
  const view = await open('Buổi học');
  view.unmount();
  window.history.replaceState(null, '', '/x?class=c1&session=L2');
  await open('Buổi học');
  expect(screen.getByRole('article').getAttribute('aria-label')).toMatch(/Chủ đề L2/);
});

describe('nobody else sees the kept page', () => {
  const back = async (next: typeof session) => {
    session = next;
    held = [];
    await WAYS['bfcache (mounted again)']('Hôm nay', undefined as never);
  };

  it.each(Object.keys(PAGES) as Name[])('%s: another account starts from the waiting frame, and so does the first one after it', async (name) => {
    await open(name);
    await back(user('u2'));
    expect(task('một')).toBeNull();
    expect(document.body.textContent).toMatch(/Đang tải/);
    await back(user('u1'));
    expect(task('một')).toBeNull();
  });

  it.each(Object.keys(PAGES) as Name[])('%s: signing out drops it, also for the same account', async (name) => {
    await open(name);
    await back(null);
    expect(screen.getByText('Chờ phiên')).toBeTruthy();
    await back(user('u1'));
    expect(task('một')).toBeNull();
    expect(document.body.textContent).toMatch(/Đang tải/);
  });
});
