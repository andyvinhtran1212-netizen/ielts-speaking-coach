// V2-CLASS-WORK-TAB-REFRESH-1 (item 615 A, D-727): Today, "Bài được giao" and
// the session page read again, quietly, when the tab is shown. Real pages and
// models; only the frame, navigation, window.api and the clock are faked.
// Coming back with the browser's Back button is not covered here (615 B).
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TodayV2 } from '@/app/(authed-home)/home/today-v2';
import { AssignedV2 } from '@/app/(authed-my-class)/course/assigned/assigned-v2';
import { ClassSessionsV2 } from '@/app/(authed-my-class)/course/class/class-sessions-v2';

const router = vi.hoisted(() => ({ push: () => {} }));
const openTask = vi.hoisted(() => vi.fn());
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/lib/class-assignment-open', () => ({ openClassAssignment: openTask }));

type Over = Record<string, unknown>;
const START = Date.parse('2026-12-23T09:00:00+07:00');

function item(id: string, over: Over = {}, assignment: Over = {}) {
  return {
    item_id: id, state: 'assigned', submitted_at: null, score: null, passed_at: null, course_action: null,
    is_late: false, is_missing: false, writing_expected: null, group: 'todo', action: 'start', accepting: true,
    self_practice_available: false, lesson_id: 'L1', ...over,
    assignment: { id: `a-${id}`, cohort_id: 'c1', cohort_name: null, title: `Bài ${id}`, skill: 'reading',
      due_at: '2026-12-30T10:00:00Z', instructions: null, content_config: {}, ...assignment },
  };
}
const assigned = (ids: string[], over: Over = {}) => ({
  has_class: true, items: ids.map((id) => item(id)), repractice: [], homework_stale: false, degraded: [], ...over });
const today = (ids: string[], over: Over = {}) => ({
  student: { name: 'Minh Anh' }, next_lesson: null, assigned: ids.map((id) => item(id)), assigned_due_soon: ids.length,
  assigned_due_later: 0, resume: [], state: 'learning', has_class: true, banner: null, access: [], credits: null,
  orders_open: [], goal: null, new_results: [], new_results_cursor: null, repeat_error: null, trial_today_left: null,
  open_surveys: [], mock_exams: [], degraded: [], ...over });
const result = (id: string) => ({ kind: 'writing', title: `Kết quả ${id}`, returned_at: '2026-12-22T01:00:00Z',
  key: `writing:${id}`, href: `/writing/result?essay_id=${id}` });
const results = (...ids: string[]) => ({ new_results: ids.map(result),
  new_results_cursor: ids.length ? { seen_until: '2026-12-22T01:00:00Z', seen_key: `writing:${ids[0]}` } : null });
const lesson = (id: string, date: string) => ({ id, cohort_id: 'c1', cohort_name: 'Lớp tối', title: `Chủ đề ${id}`,
  lesson_no: Number(id.slice(1)), lesson_date: date, body_md: '', attachments: [], created_at: 'x' });
const LESSONS = [lesson('L1', '2026-12-23'), lesson('L2', '2026-12-24'), lesson('L3', '2026-12-30')];
const klass = (over: Over = {}) => {
  const info = { id: 'c1', name: 'Lớp tối', description: null, course: null };
  return { has_class: true, class: info, class_count: 1, assignments: [], lessons: LESSONS,
    classes: [{ ...info, instructor: { name: 'Cô Lan' }, weekly_schedule: [] }],
    progress: { total: 0, submitted: 0, todo: 0, missing: 0, late: 0, on_time_pct: null }, degraded: [], ...over };
};

/** What each path answers now; an Error is a failed read, a function runs. */
let answers: Record<string, unknown>;
let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
const TODAY = '/api/student/today', ASSIGNED = '/api/student/assigned', CLASS = '/api/class/me';
const calls = (path: string) => get.mock.calls.filter(([asked]) => asked === path).length;

let visible: DocumentVisibilityState;
const settle = () => act(async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); });
async function show(state: DocumentVisibilityState) {
  visible = state;
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  await settle();
}
/** Leaves the tab, comes back `seconds` later. */
async function away(seconds: number) {
  await show('hidden');
  vi.setSystemTime(Date.now() + seconds * 1000);
  await show('visible');
}
/** True when a waiting frame was drawn at any moment since `watchLoading()`. */
function watchLoading() {
  let seen = false;
  const observer = new MutationObserver(() => { if (/Đang tải/.test(document.body.textContent || '')) seen = true; });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return () => { observer.disconnect(); return seen; };
}

const PAGES = {
  'Hôm nay': { page: (id: string) => <TodayV2 key={id} accountId={id} />, path: TODAY, answer: today },
  'Bài được giao': { page: (id: string) => <AssignedV2 key={id} accountId={id} />, path: ASSIGNED, answer: assigned },
  'Buổi học': { page: (id: string) => <ClassSessionsV2 key={id} accountId={id} />, path: ASSIGNED, answer: assigned },
};
type Name = keyof typeof PAGES;
let account = 0;
async function open(name: Name, more: Record<string, unknown> = {}, search = '') {
  account += 1; // the last read is remembered per account, outside the page
  answers = { [TODAY]: today(['một']), [ASSIGNED]: assigned(['một']), [CLASS]: klass(), ...more };
  window.history.replaceState(null, '', `/x${search}`);
  const view = render(PAGES[name].page(`u${account}`));
  await settle();
  return view;
}
const task = (id: string) => screen.queryByText(`Bài ${id}`);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  visible = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visible });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => visible !== 'visible' });
  get = vi.fn(async (path: string) => {
    const answer = answers[path];
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer() : answer;
  });
  post = vi.fn(async () => undefined);
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
  openTask.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'visibilityState');
  Reflect.deleteProperty(document, 'hidden');
  Reflect.deleteProperty(window, 'SpeakingDebt');
});

describe.each(Object.keys(PAGES) as Name[])('%s', (name) => {
  const { path, answer, page } = PAGES[name];

  it('after a minute away, new work shows without a waiting frame', async () => {
    await open(name);
    expect(task('một')).toBeTruthy();
    answers[path] = answer(['một', 'hai']);
    const waited = watchLoading();
    await away(61);
    expect(task('hai')).toBeTruthy();
    expect(waited()).toBe(false);
    expect(calls(path)).toBe(2);
  });

  it('within a minute of the last try, nothing is read', async () => {
    await open(name);
    await away(59);
    expect(calls(path)).toBe(1);
    answers[path] = new Error('down');
    await away(1);
    await away(30); // a failed try counts too
    expect(calls(path)).toBe(2);
  });

  it('a failed read keeps the page as it is, without an error', async () => {
    await open(name);
    const before = document.body.innerHTML;
    answers[path] = new Error('down');
    await away(61);
    expect(calls(path)).toBe(2);
    expect(document.body.innerHTML).toBe(before);
  });

  it('one read at a time, and "back to the tab" during the first load adds none', async () => {
    const release: Array<(value: unknown) => void> = [];
    await open(name, { [path]: () => new Promise((resolve) => { release.push(resolve); }) });
    await away(61);
    expect(calls(path)).toBe(1);
    await act(async () => { release[0](answer(['một'])); });
    await settle();
    await away(61);
    await away(61);
    expect(calls(path)).toBe(2);
  });

  it('nothing is read while a task is being opened', async () => {
    openTask.mockReturnValue(new Promise(() => {}));
    await open(name);
    fireEvent.click(within(task('một')!.closest('li')!).getByRole('button', { name: /Làm bài/ }));
    await away(61);
    expect(calls(path)).toBe(1);
  });

  it('from the error screen, coming back brings the list', async () => {
    await open(name, { [path]: new Error('down') });
    expect(task('một')).toBeNull();
    answers[path] = answer(['một']);
    await away(61);
    expect(task('một')).toBeTruthy();
  });

  it('an answer for the account that left is dropped, and the listener goes with the page', async () => {
    const view = await open(name);
    let release!: (value: unknown) => void;
    answers[path] = () => new Promise((resolve) => { release = resolve; });
    await away(61);
    answers[path] = answer(['ba']);
    view.rerender(page('other'));
    await settle();
    await act(async () => { release(answer(['hai'])); });
    expect(task('ba')).toBeTruthy();
    expect(task('hai')).toBeNull();
    const before = get.mock.calls.length;
    view.unmount();
    await away(600);
    expect(get.mock.calls.length).toBe(before);
  });
});

describe('Hôm nay, part by part', () => {
  it('a part that keeps failing does not hold back new work, and keeps what it showed', async () => {
    await open('Hôm nay', { [TODAY]: today(['một'], { goal: { target_band: 6.5, weeks_left: 17 } }) });
    answers[TODAY] = today(['một', 'hai'], { degraded: ['goal'] });
    await away(61);
    expect(task('hai')).toBeTruthy();
    expect(screen.getByText(/Mục tiêu 6.5/)).toBeTruthy();
    answers[TODAY] = today(['một', 'hai', 'ba'], { degraded: ['goal'] });
    await away(61);
    expect(task('ba')).toBeTruthy();
    expect(screen.getByText(/Mục tiêu 6.5/)).toBeTruthy();
  });

  it.each(['access', 'assigned', 'course_state'])('a failed %s read never turns the page into "no course"', async (part) => {
    await open('Hôm nay');
    answers[TODAY] = today(part === 'assigned' ? [] : ['một'], { state: 'no_course', has_class: false, trial_today_left: 1, degraded: [part] });
    await away(61);
    expect(screen.queryByText('Bạn chưa có khoá học')).toBeNull();
    expect(task('một')).toBeTruthy();
  });

  it('follows a healthy answer that says there is no course any more', async () => {
    await open('Hôm nay');
    answers[TODAY] = today([], { state: 'no_course', has_class: false });
    await away(61);
    expect(screen.getByRole('heading', { name: 'Bạn chưa có khoá học' })).toBeTruthy();
  });

  it('keeps the invitation of a learner without a course when a later quiet read fails in part', async () => {
    await open('Hôm nay', { [TODAY]: today([], { state: 'no_course', has_class: false }) });
    answers[TODAY] = today([], { state: 'no_course', has_class: false, degraded: ['access', 'course_state'] });
    await away(61);
    expect(calls(TODAY)).toBe(2);
    expect(screen.getByRole('heading', { name: 'Bạn chưa có khoá học' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Khoá học của bạn' })).toBeNull();
  });

  it('a session taken over by another device shows its notice, as on entry', async () => {
    await open('Hôm nay');
    answers[TODAY] = Object.assign(new Error('409'), { status: 409, code: 'session_not_current' });
    await away(61);
    expect(screen.getByText('Tài khoản đang mở ở một thiết bị khác.')).toBeTruthy();
  });

  it('settles owed Speaking reports on entry only', async () => {
    const retryAll = vi.fn();
    Object.defineProperty(window, 'SpeakingDebt', { configurable: true, value: { retryAll } });
    await open('Hôm nay');
    await away(61);
    expect(calls(TODAY)).toBe(2);
    expect(retryAll).toHaveBeenCalledTimes(1);
  });
});

describe('"Vừa có kết quả"', () => {
  class FakeObserver {
    static live: FakeObserver[] = [];
    rows = new Set<Element>();
    constructor(readonly tell: (entries: unknown[]) => void) { FakeObserver.live.push(this); }
    observe(row: Element) { this.rows.add(row); }
    disconnect() { FakeObserver.live = FakeObserver.live.filter((other) => other !== this); }
  }
  const rows = () => within(screen.getByRole('region', { name: 'Vừa có kết quả' })).getAllByRole('listitem');
  const names = () => rows().map((row) => row.textContent!.match(/Kết quả \w/)![0]);
  const scrollTo = (name: string) => act(() => {
    const row = rows().find((entry) => entry.textContent!.includes(`Kết quả ${name}`))!;
    for (const observer of [...FakeObserver.live]) {
      if (observer.rows.has(row)) observer.tell([{ target: row, isIntersecting: true, intersectionRatio: 1 }]);
    }
  });
  const sent = () => post.mock.calls.map(([, cursor]) => (cursor as { seen_key: string }).seen_key);

  beforeEach(() => {
    FakeObserver.live = [];
    vi.stubGlobal('IntersectionObserver', FakeObserver);
  });

  it('a new result is seen once its own row is reached, not when an old row is on screen', async () => {
    await open('Hôm nay', { [TODAY]: today([], results('b', 'a')) });
    scrollTo('a');
    expect(sent()).toEqual(['writing:b']);
    answers[TODAY] = today([], results('d', 'c'));
    await away(61);
    scrollTo('a');
    scrollTo('d');
    expect(sent()).toEqual(['writing:b']);
    scrollTo('c');
    expect(sent()).toEqual(['writing:b', 'writing:d']);
  });

  it('rows not reached before still have to be reached when a new one comes in', async () => {
    await open('Hôm nay', { [TODAY]: today([], results('b', 'a')) });
    answers[TODAY] = today([], results('c', 'b', 'a'));
    await away(61);
    scrollTo('c');
    expect(sent()).toEqual([]);
    scrollTo('a');
    expect(sent()).toEqual(['writing:c']);
  });

  // Item 749: the server also sends the latest seen results, below the unseen ones.
  const withSeen = (unseen: string[], seen: string[]) => ({ ...results(...unseen),
    new_results: [...unseen.map((id) => ({ ...result(id), seen: false })), ...seen.map((id) => ({ ...result(id), seen: true }))] });

  it('a seen row is shown like the others, and only the unseen one is watched', async () => {
    await open('Hôm nay', { [TODAY]: today([], withSeen(['c', 'b'], ['a'])) });
    expect(names()).toEqual(['Kết quả c', 'Kết quả b', 'Kết quả a']);
    scrollTo('a');
    scrollTo('c');
    expect(sent()).toEqual([]);
    scrollTo('b');
    expect(sent()).toEqual(['writing:c']);
  });

  it('a page loaded from the start keeps both seen results and marks nothing again', async () => {
    await open('Hôm nay', { [TODAY]: today([], withSeen([], ['b', 'a'])) });
    expect(names()).toEqual(['Kết quả b', 'Kết quả a']);
    scrollTo('b');
    scrollTo('a');
    expect(sent()).toEqual([]);
  });

  it('a quiet re-read with seen rows doubles nothing, and unseen rows stay on top', async () => {
    await open('Hôm nay', { [TODAY]: today([], withSeen(['b'], ['a'])) });
    scrollTo('b');
    answers[TODAY] = today([], withSeen(['c'], ['b', 'z']));
    await away(61);
    expect(names()).toEqual(['Kết quả c', 'Kết quả b', 'Kết quả z']);
    scrollTo('z');
    expect(sent()).toEqual(['writing:b']);
    scrollTo('c');
    expect(sent()).toEqual(['writing:b', 'writing:c']);
  });

  it('two full windows in a row never show more than two unseen and two seen rows', async () => {
    await open('Hôm nay', { [TODAY]: today([], withSeen(['b', 'a'], ['y', 'x'])) });
    expect(names()).toEqual(['Kết quả b', 'Kết quả a', 'Kết quả y', 'Kết quả x']);
    scrollTo('a');
    answers[TODAY] = today([], withSeen(['d', 'c'], ['b', 'a']));
    await away(61);
    expect(names()).toEqual(['Kết quả d', 'Kết quả c', 'Kết quả b', 'Kết quả a']);
    scrollTo('c');
    expect(sent()).toEqual(['writing:b', 'writing:d']);
  });

  it('seen rows past their days leave with a good read, and stay when the read failed', async () => {
    await open('Hôm nay', { [TODAY]: today([], withSeen([], ['y', 'x'])) });
    answers[TODAY] = today([], { ...withSeen([], []), degraded: ['new_results'] });
    await away(61);
    expect(names()).toEqual(['Kết quả y', 'Kết quả x']);
    answers[TODAY] = today([], withSeen([], []));
    await away(61);
    expect(screen.queryByRole('region', { name: 'Vừa có kết quả' })).toBeNull();
  });

  it('a result seen on another device is no longer watched here', async () => {
    await open('Hôm nay', { [TODAY]: today([], withSeen(['a'], [])) });
    answers[TODAY] = today([], withSeen([], ['a']));
    await away(61);
    scrollTo('a');
    expect(names()).toEqual(['Kết quả a']);
    expect(sent()).toEqual([]);
  });

  it('nothing is seen in a hidden tab, with or without IntersectionObserver', async () => {
    await open('Hôm nay', { [TODAY]: today([], results('a')) });
    await show('hidden');
    scrollTo('a');
    expect(sent()).toEqual([]);
    cleanup();
    vi.stubGlobal('IntersectionObserver', undefined);
    await open('Hôm nay', { [TODAY]: today([], results('a')) });
    expect(sent()).toEqual([]);
    await show('visible');
    expect(sent()).toEqual(['writing:a']);
  });
});

describe('Bài được giao', () => {
  it('keeps the filter, focus and the re-practice courses that could not be read', async () => {
    const mixed = (over: Over = {}) => assigned([], { items: [item('một'), item('nghe', {}, { skill: 'listening' })],
      repractice: [{ code: 'K1', title: 'Khoá nền' }], ...over });
    await open('Bài được giao', { [ASSIGNED]: mixed() }, '?skill=reading');
    const button = within(task('một')!.closest('li')!).getByRole('button');
    button.focus();
    answers[ASSIGNED] = mixed({ items: [item('hai'), item('một'), item('nghe', {}, { skill: 'listening' })],
      repractice: [], degraded: ['repractice'] });
    await away(61);
    expect(task('hai')).toBeTruthy();
    expect(task('nghe')).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(screen.getByText(/Khoá nền/)).toBeTruthy();
  });

  it('a failed list keeps the one on screen', async () => {
    await open('Bài được giao');
    answers[ASSIGNED] = assigned([], { has_class: false, degraded: ['items'] });
    await away(61);
    expect(calls(ASSIGNED)).toBe(2);
    expect(task('một')).toBeTruthy();
  });
});

describe('Buổi học', () => {
  const current = () => screen.getByRole('article').getAttribute('aria-label');
  const sessions = () => within(screen.getByRole('region', { name: 'Các buổi học' })).getAllByRole('listitem');

  it('keeps the open session, also one picked while the read is on its way', async () => {
    await open('Buổi học');
    expect(current()).toMatch(/Chủ đề L1/);
    let release!: (value: unknown) => void;
    answers[CLASS] = () => new Promise((resolve) => { release = resolve; });
    await away(61);
    fireEvent.click(within(sessions()[2]).getByRole('button'));
    await act(async () => { release(klass({ lessons: [...LESSONS, lesson('L4', '2027-01-06')] })); });
    await waitFor(() => expect(sessions()).toHaveLength(4));
    expect(current()).toMatch(/Chủ đề L3/);
  });

  it('a session that is gone gives way to the default one', async () => {
    await open('Buổi học', {}, '?session=L3');
    answers[CLASS] = klass({ lessons: LESSONS.slice(0, 2) });
    await away(61);
    expect(current()).toMatch(/Chủ đề L1/);
  });

  it('after midnight "today" is the new day, the session stays and nothing blinks', async () => {
    await open('Buổi học');
    expect(sessions().map((row) => /Hôm nay/.test(row.textContent!))).toEqual([true, false, false]);
    const waited = watchLoading();
    await away(16 * 3600);
    expect(sessions().map((row) => /Hôm nay/.test(row.textContent!))).toEqual([false, true, false]);
    expect(current()).toMatch(/Chủ đề L1/);
    expect(waited()).toBe(false);
    expect(calls(CLASS)).toBe(2);
  });

  it.each(['class_meta', 'assignments', 'homework_stale'])('a failed %s does not hold back a new session', async (part) => {
    await open('Buổi học');
    answers[CLASS] = klass({ lessons: [...LESSONS, lesson('L4', '2027-01-06')], degraded: [part],
      classes: [{ id: 'c1', name: 'Lớp tối', description: null, course: null, instructor: null, weekly_schedule: [] }] });
    await away(61);
    expect(sessions()).toHaveLength(4);
    if (part === 'class_meta') expect(screen.getByText(/giáo viên Cô Lan/)).toBeTruthy();
  });

  it.each(['class', 'lessons'])('a failed %s keeps the sessions on screen, homework still updates', async (part) => {
    await open('Buổi học');
    answers[CLASS] = klass({ lessons: [], degraded: [part] });
    answers[ASSIGNED] = assigned(['một', 'hai']);
    await away(61);
    expect(sessions()).toHaveLength(3);
    expect(task('hai')).toBeTruthy();
  });

  it('failed session links keep the homework in its session', async () => {
    await open('Buổi học');
    answers[ASSIGNED] = assigned([], { items: [item('một', { lesson_id: null })], degraded: ['lesson_links'] });
    await away(61);
    expect(calls(ASSIGNED)).toBe(2);
    expect(task('một')).toBeTruthy();
  });
});
