// ASSIGNED-V2-LOST-TEACHER-NOTE-1 (item 609, D-719): the new learner pages show
// the teacher's note, the "not passed yet" states and the class name again.
// jsdom has no layout, so the height of a note is faked here; the three-line
// edge itself is measured in a browser (see the PR).
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TodayV2 } from '@/app/(authed-home)/home/today-v2';
import { AssignedV2 } from '@/app/(authed-my-class)/course/assigned/assigned-v2';
import { ClassSessionsV2 } from '@/app/(authed-my-class)/course/class/class-sessions-v2';

const router = vi.hoisted(() => ({ push: () => {} }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const LINE = 20;
/** Lines the note takes; `resize` tells the page its width changed. */
let lines = 1;
let watchers: Array<() => void>;
const resize = (n: number) => act(() => { lines = n; watchers.forEach((measure) => measure()); });

type Over = Record<string, unknown> & { assignment?: Record<string, unknown> };
function item(id: string, { assignment = {}, ...over }: Over = {}) {
  const skill = assignment.skill ?? 'reading';
  return {
    item_id: id, state: 'assigned', submitted_at: null, score: null, passed_at: null,
    course_action: skill === 'course' ? 'start' : null, is_late: false, is_missing: false, writing_expected: null,
    group: 'todo', action: 'start', accepting: true, self_practice_available: false, lesson_id: null, ...over,
    assignment: { id: `a-${id}`, cohort_id: 'c1', cohort_name: 'Lớp tối', title: `Bài ${id}`, skill: 'reading',
      due_at: '2099-11-25T10:00:00Z', instructions: null, content_config: {}, ...assignment },
  };
}
const course = (id: string, over: Over) => item(id, { ...over, assignment: { skill: 'course', ...over.assignment } });
const HANDED_IN = '2026-11-21T10:00:00Z';

function serve(answers: Record<string, unknown>) {
  const get = vi.fn(async (path: string) => answers[path.split('?')[0]]);
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post: vi.fn() } });
}
const assigned = (items: unknown[]) => ({ has_class: true, items, repractice: [], homework_stale: false, degraded: [] });
async function open(items: unknown[], search = '') {
  serve({ '/api/student/assigned': assigned(items) });
  window.history.replaceState(null, '', `/course/assigned${search}`);
  render(<AssignedV2 accountId="learner-1" />);
  await screen.findAllByRole('listitem');
}
const rowOf = (id: string) => screen.getByText(`Bài ${id}`).closest('li')!;
const more = () => screen.queryByRole('button', { name: /Xem thêm|Thu gọn/ });

beforeEach(() => {
  // The year of the hand-in dates below: seen in another year they would carry it (item 1067).
  const shift = Date.parse('2026-11-23T03:00:00Z') - Date.now();
  const now = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => now() + shift);
  lines = 1;
  watchers = [];
  const real = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const style = real(element, pseudo);
    return element.textContent?.startsWith('Dặn dò: ') ? Object.assign(Object.create(style), { lineHeight: `${LINE}px` }) : style;
  });
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(() => lines * LINE);
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly tell: () => void) {}
    observe() { watchers.push(this.tell); }
    disconnect() { watchers = watchers.filter((watcher) => watcher !== this.tell); }
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('teacher note on "Bài được giao"', () => {
  it('shows the note as text, line breaks kept, never as HTML', async () => {
    await open([item('a', { assignment: { instructions: '  Đọc kỹ đề.\nGhi <b>từ mới</b>.\n' } })]);
    const note = within(rowOf('a')).getByText(/^Dặn dò:/);
    expect(note.textContent).toBe('Dặn dò: Đọc kỹ đề.\nGhi <b>từ mới</b>.');
    expect(note.querySelector('b')).toBeNull();
  });

  it.each([null, '', ' \n '])('no line for an empty note (%j)', async (instructions) => {
    await open([item('a', { assignment: { instructions } })]);
    expect(screen.queryByText(/Dặn dò/)).toBeNull();
  });

  it('up to three lines there is no button', async () => {
    lines = 3;
    await open([item('a', { assignment: { instructions: 'x' } })]);
    expect(more()).toBeNull();
  });

  it('a 2,000-letter note opens and closes, and focus stays on the button', async () => {
    lines = 30;
    const text = 'a'.repeat(2000);
    await open([item('a', { assignment: { instructions: text } })]);
    const button = more()!;
    const note = document.getElementById(button.getAttribute('aria-controls')!)!;
    expect(note.textContent).toBe(`Dặn dò: ${text}`);
    expect(document.getElementById(button.getAttribute('aria-describedby')!)!.textContent).toBe('Bài a');
    button.focus();
    for (const [label, expanded] of [['Thu gọn', 'true'], ['Xem thêm', 'false']]) {
      fireEvent.click(button);
      expect(button.textContent).toBe(label);
      expect(button.getAttribute('aria-expanded')).toBe(expanded);
      expect(document.activeElement).toBe(button);
    }
  });

  it('measures again when the width changes', async () => {
    await open([item('a', { assignment: { instructions: 'x' } })]);
    expect(more()).toBeNull();
    resize(4);
    expect(more()).toBeTruthy();
    resize(3);
    expect(more()).toBeNull();
  });

  it('measures again once the fonts have loaded', async () => {
    let loaded!: () => void;
    const ready = new Promise<void>((resolve) => { loaded = resolve; });
    Object.defineProperty(document, 'fonts', { configurable: true, value: { ready } });
    try {
      await open([item('a', { assignment: { instructions: 'x' } })]);
      lines = 5;
      await act(async () => { loaded(); await ready; });
      await waitFor(() => expect(more()).toBeTruthy());
    } finally {
      Reflect.deleteProperty(document, 'fonts');
    }
  });
});

describe('state in words', () => {
  const partial = { passed_at: HANDED_IN, writing_expected: true };
  it.each([
    ['retake', { course_action: 'retake', submitted_at: HANDED_IN }, 'Chưa đạt · cần ôn lại · nộp 17:00, 21/11'],
    ['retry_full', { course_action: 'retry_full', submitted_at: HANDED_IN }, 'Chưa đạt · làm lại toàn bộ · nộp 17:00, 21/11'],
    ['continue', { course_action: 'continue', action: 'resume' }, 'Đang làm'],
    ['start', {}, 'Chưa làm'],
    ['essay left, continue', { ...partial, course_action: 'continue', action: 'resume' }, 'Chưa hoàn tất · còn phần tự luận'],
    ['essay left, review', { ...partial, course_action: 'review', action: 'result' }, 'Chưa hoàn tất · còn phần tự luận'],
    ['essay unknown', { ...partial, writing_expected: null }, 'Chưa làm'],
  ])('to do, %s', async (_name, over, copy) => {
    await open([course('a', over)]);
    // The line under the title: the state, then the hand-in time when there is one.
    expect(rowOf('a').querySelectorAll('div > span')[2].textContent).toBe(copy);
  });

  it.each([
    ['time is up, hand-in being collected', { course_action: 'expired_pending', action: 'review_submitted' }, 'Đang thu bài'],
    ['closed', { course_action: 'closed', action: 'none' }, 'Không còn nhận bài'],
    ['closed, essay left', { ...partial, course_action: 'review', action: 'result' },
      'Không còn nhận bài · chưa hoàn tất · còn phần tự luận'],
  ])('overdue, %s', async (_name, over, copy) => {
    await open([course('a', { group: 'overdue', accepting: false, is_missing: true, ...over })]);
    expect(within(rowOf('a')).getByText(copy)).toBeTruthy();
  });
});

describe('class name', () => {
  const kind = (id: string) => rowOf(id).querySelector('span')!.textContent;
  const inClass = (id: string, cohort_id: string | null, cohort_name: string | null, over: Over = {}) =>
    item(id, { ...over, assignment: { cohort_id, cohort_name, ...over.assignment } });

  it('one class: not named, and a row without a class does not count', async () => {
    await open([inClass('a', 'c1', 'Lớp tối'), inClass('b', null, null)]);
    expect([kind('a'), kind('b')]).toEqual(['Reading', 'Reading']);
  });

  it('two classes: named, also with the same name; no stray dot without a name', async () => {
    await open([inClass('a', 'c1', 'Lớp tối'), inClass('b', 'c2', 'Lớp tối'), inClass('c', 'c2', ' ')]);
    expect([kind('a'), kind('b'), kind('c')]).toEqual(['Reading · Lớp tối', 'Reading · Lớp tối', 'Reading']);
  });

  it('counts the whole list, not what a filter leaves', async () => {
    await open([inClass('a', 'c1', 'Lớp tối'), inClass('b', 'c2', 'Lớp sáng', { assignment: { skill: 'listening' } })],
      '?skill=reading');
    expect(screen.queryByText('Bài b')).toBeNull();
    expect(kind('a')).toBe('Reading · Lớp tối');
  });
});

it('homework of a session shows the note and the state too', async () => {
  serve({
    '/api/class/me': { has_class: true, class: { id: 'c1', name: 'Lớp tối', description: null, course: null },
      classes: [{ id: 'c1', name: 'Lớp tối', description: null, course: null, instructor: null, weekly_schedule: [] }],
      class_count: 1, assignments: [], lessons: [{ id: 'L1', cohort_id: 'c1', cohort_name: 'Lớp tối', title: 'Chủ đề',
        lesson_no: 1, lesson_date: '2026-01-05', body_md: '', attachments: [], created_at: 'x' }],
      progress: { total: 0, submitted: 0, todo: 0, missing: 0, late: 0, on_time_pct: null } },
    '/api/student/assigned': assigned([course('a', { lesson_id: 'L1', course_action: 'retake', submitted_at: HANDED_IN,
      assignment: { instructions: 'Làm lại phần 2' } })]),
  });
  window.history.replaceState(null, '', '/course/class');
  render(<ClassSessionsV2 accountId="learner-1" />);
  expect(await screen.findByText('Dặn dò: Làm lại phần 2')).toBeTruthy();
  expect(within(rowOf('a')).getByText('Chưa đạt · cần ôn lại')).toBeTruthy();
});

it('Today links to the note instead of showing it, only where there is one', async () => {
  serve({ '/api/student/today': {
    student: { name: 'Minh Anh' }, next_lesson: null,
    assigned: [item('a', { assignment: { instructions: 'Đọc kỹ đề' } }), item('b', { assignment: { instructions: '  ' } })],
    assigned_total_open: 2, assigned_due_soon: 2, assigned_due_later: 0, resume: [], state: 'learning', banner: null,
    access: [], credits: null, orders_open: [], goal: null, new_results: [], new_results_cursor: null, repeat_error: null,
    trial_today_left: null, open_surveys: [], mock_exams: [], degraded: [],
  } });
  render(<TodayV2 accountId="learner-1" />);
  await screen.findByText('Bài a');
  const link = within(rowOf('a')).getByRole('link', { name: 'Có dặn dò của giáo viên' });
  expect(link.getAttribute('href')).toBe('/course/assigned');
  expect(document.getElementById(link.getAttribute('aria-describedby')!)!.textContent).toBe('Bài a');
  expect(within(rowOf('b')).queryByRole('link')).toBeNull();
  expect(document.body.textContent).not.toContain('Đọc kỹ đề');
});
