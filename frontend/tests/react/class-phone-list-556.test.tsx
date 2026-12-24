// CLASS-SESSION-PHONE-LIST-1 (item 556, D-650): with five sessions or more, a
// phone lists three around the open one and a button for the rest. CSS hides
// the others by screen width, so these cases read which rows carry the
// phone-only class; the measured result is in the PR.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClassSessionsV2 } from '@/app/(authed-my-class)/course/class/class-sessions-v2';
import styles from '@/app/(authed-my-class)/course/class/class-sessions-v2.module.css';

const router = vi.hoisted(() => ({ push: () => {} }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));

let phone = true;
/** What was scrolled to, and how many rows a phone showed at that moment. */
let scrolls: Array<{ tag: string; block?: string; shown: number }>;

function lessons(n: number, cohort = 'c1', prefix = 'L') {
  return Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i + 1}`, cohort_id: cohort, cohort_name: cohort,
    title: `Chủ đề ${prefix}${i + 1}`, lesson_no: i + 1, body_md: '', attachments: [], created_at: 'x',
    lesson_date: new Date(Date.UTC(2026, 0, 5 + i)).toISOString().slice(0, 10) }));
}
const klass = (id: string) => ({ id, name: `Lớp ${id}`, description: null, course: null, instructor: null, weekly_schedule: [] });

async function open(n: number, search = '', second = 0, wrap = (page: React.ReactNode) => page) {
  const classes = second ? [klass('c1'), klass('c2')] : [klass('c1')];
  const get = vi.fn(async (path: string) => (path === '/api/class/me' ? {
    has_class: true, class: classes[0], classes, class_count: classes.length, assignments: [],
    lessons: [...lessons(n), ...lessons(second, 'c2', 'W')],
    progress: { total: 0, submitted: 0, todo: 0, missing: 0, late: 0, on_time_pct: null },
    student: { full_name: 'A', student_code: 'S1' },
  } : { has_class: true, items: [], repractice: [], homework_stale: false, degraded: [] }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get } });
  window.history.replaceState(null, '', `/course/class${search}`);
  const view = render(wrap(<ClassSessionsV2 accountId="learner-1" />));
  await screen.findByRole('article');
  return view;
}
const items = () => within(screen.getByRole('region', { name: 'Các buổi học' })).getAllByRole('listitem');
const number = (li: Element) => Number(li.textContent!.match(/Buổi (\d+)/)![1]);
/** Session numbers a phone lists. */
const shown = () => items().filter((li) => !li.classList.contains(styles.phoneHidden)).map(number);
const row = (n: number) => within(items()[n - 1]).getByRole('button');
const toggle = () => screen.queryByRole('button', { name: /Xem cả|Thu gọn/ });
const title = (text: string) => screen.getByRole('heading', { level: 2, name: text });
const back = () => screen.getByRole('button', { name: '‹ Danh sách buổi' });

beforeEach(() => {
  phone = true;
  scrolls = [];
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: phone }) });
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element, arg?: boolean | ScrollIntoViewOptions) {
    scrolls.push({ tag: this.tagName, block: (arg as ScrollIntoViewOptions)?.block, shown: shown().length });
  };
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  Reflect.deleteProperty(window, 'matchMedia');
});

describe('which sessions are listed', () => {
  it('four sessions: all of them, no button', async () => {
    await open(4, '?session=L1');
    expect(shown()).toEqual([1, 2, 3, 4]);
    expect(toggle()).toBeNull();
  });

  it.each([
    [5, 1, [1, 2, 3]], [5, 5, [3, 4, 5]], [24, 12, [11, 12, 13]], [24, 24, [22, 23, 24]], [40, 2, [1, 2, 3]],
  ])('%i sessions, session %i open: three around it, in order', async (n, current, expected) => {
    await open(n, `?session=L${current}`);
    expect(title(`Chủ đề L${current}`)).toBeTruthy();
    expect(shown()).toEqual(expected);
    expect(items()).toHaveLength(n);
    expect(row(current).getAttribute('aria-current')).toBe('true');
    expect(toggle()!.textContent).toBe(`Xem cả ${n} buổi`);
  });

  it('the button opens and folds the list and keeps focus', async () => {
    await open(6, '?session=L3');
    const button = toggle()!;
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(button.getAttribute('aria-controls')!)?.tagName).toBe('OL');
    button.focus();
    fireEvent.click(button);
    expect(shown()).toHaveLength(6);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.textContent).toBe('Thu gọn');
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(shown()).toEqual([2, 3, 4]);
    expect(scrolls).toEqual([]);
  });
});

describe('picking a session and going back', () => {
  it('folds the list first, then scrolls to the session and focuses its title', async () => {
    await open(24, '?session=L1');
    fireEvent.click(toggle()!);
    fireEvent.click(row(20));
    expect(shown()).toEqual([19, 20, 21]);
    expect(scrolls).toEqual([{ tag: 'ARTICLE', block: 'start', shown: 3 }]);
    expect(document.activeElement).toBe(title('Chủ đề L20'));
  });

  it('"‹ Danh sách buổi" brings back the full list it was picked from, focus on the open session', async () => {
    await open(24, '?session=L1');
    fireEvent.click(toggle()!);
    fireEvent.click(row(20));
    fireEvent.click(back());
    expect(shown()).toHaveLength(24);
    expect(toggle()!.textContent).toBe('Thu gọn');
    expect(document.activeElement).toBe(row(20));
    expect(scrolls.at(-1)).toEqual({ tag: 'BUTTON', block: 'center', shown: 24 });
  });

  it('picked from the short list: back to the short list', async () => {
    await open(24, '?session=L5');
    fireEvent.click(row(6));
    fireEvent.click(back());
    expect(shown()).toEqual([5, 6, 7]);
    expect(document.activeElement).toBe(row(6));
    expect(scrolls.at(-1)).toEqual({ tag: 'SECTION', block: 'start', shown: 3 });
  });

  it('back without having picked anything leaves the list as it is', async () => {
    await open(6, '?session=L3');
    fireEvent.click(toggle()!);
    fireEvent.click(back());
    expect(shown()).toHaveLength(6);
  });

  it('another class starts with the short list, also after "back"', async () => {
    await open(6, '?session=L3', 7);
    fireEvent.click(toggle()!);
    fireEvent.click(row(5));
    fireEvent.change(screen.getByLabelText('Lớp'), { target: { value: 'c2' } });
    expect(shown()).toHaveLength(3);
    fireEvent.click(back());
    expect(shown()).toHaveLength(3);
  });

  it('coming back to the page does not scroll or move focus again', async () => {
    const page = (mode: 'visible' | 'hidden') => (node: React.ReactNode) => <Activity mode={mode}>{node}</Activity>;
    const view = await open(6, '?session=L3', 0, page('visible'));
    fireEvent.click(row(4));
    expect(scrolls).toHaveLength(1);
    (document.activeElement as HTMLElement).blur();
    await act(async () => { view.rerender(page('hidden')(<ClassSessionsV2 accountId="learner-1" />)); });
    await act(async () => { view.rerender(page('visible')(<ClassSessionsV2 accountId="learner-1" />)); });
    await screen.findByRole('article');
    expect(scrolls).toHaveLength(1);
    expect(document.activeElement).toBe(document.body);
  });

  it('on a wide screen a pick scrolls as before and focus stays on the row', async () => {
    phone = false;
    await open(6, '?session=L1');
    row(5).focus();
    fireEvent.click(row(5));
    expect(scrolls).toEqual([expect.objectContaining({ tag: 'ARTICLE', block: 'start' })]);
    expect(document.activeElement).toBe(row(5));
  });
});
