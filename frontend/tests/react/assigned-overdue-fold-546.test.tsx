// ASSIGNED-OVERDUE-OPEN-FIRST-1 (item 546, D-639): on "Bài được giao" v2 the
// overdue rows the server still takes come first; four or more closed rows
// fold behind one button. Real page and model; only the frame, navigation and
// window.api are faked.
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AssignedV2 } from '@/app/(authed-my-class)/course/assigned/assigned-v2';

const router = vi.hoisted(() => ({ push: () => {} }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock('next/navigation', () => ({ useRouter: () => router }));

type Over = { skill?: string; due?: string; action?: string };
function item(id: string, group: string, accepting: boolean, { skill = 'reading', due = '2026-11-20T10:00:00Z', action }: Over = {}) {
  return {
    item_id: id, state: 'assigned', submitted_at: null, score: null, passed_at: null, course_action: null,
    is_late: false, is_missing: group === 'overdue', writing_expected: null,
    assignment: { id: `a-${id}`, cohort_id: 'c1', cohort_name: 'Lớp 1', title: `Bài ${id}`, skill, due_at: due,
      instructions: null, content_config: {} },
    group, action: action ?? (accepting ? 'start' : 'self_practice'), accepting,
    self_practice_available: !accepting && action !== 'none',
  };
}
/** Closed rows k1…kn, oldest deadline first. */
const closed = (n: number, over: Over = {}) => Array.from({ length: n }, (_, i) =>
  item(`k${i + 1}`, 'overdue', false, { due: `2026-11-${String(i + 1).padStart(2, '0')}T10:00:00Z`, ...over }));
const TODO = item('todo', 'todo', true, { due: '2026-12-30T10:00:00Z' });
const LATE_OLD = item('old', 'overdue', true, { skill: 'writing', due: '2026-10-01T10:00:00Z' });
const LATE_NEW = item('new', 'overdue', true, { skill: 'writing', due: '2026-11-02T10:00:00Z' });

let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
function mount(items: unknown[], search = '') {
  get = vi.fn(async () => ({ has_class: true, items, repractice: [], homework_stale: false, degraded: [] }));
  post = vi.fn(async () => undefined);
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post } });
  window.history.replaceState(null, '', `/course/assigned${search}`);
  return render(<AssignedV2 accountId="learner-1" />);
}
const overdue = () => screen.findByRole('region', { name: 'Quá hạn' });
/** Overdue rows a learner can reach; `hidden` ones are left out by the role query. */
const rows = (region: HTMLElement) => within(region).queryAllByRole('listitem')
  .map((li) => li.textContent?.match(/Bài ([a-z]+\d*)/)?.[1]?.replace(/(Không|Quá).*/, ''));
const foldButton = () => screen.queryByRole('button', { name: /không còn nhận|Thu gọn/ });

beforeEach(() => {
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
});
afterEach(cleanup);

describe('order', () => {
  it('rows still taken first, closed after, each by most recent deadline', async () => {
    mount([...closed(3), LATE_OLD, LATE_NEW, TODO]);
    expect(rows(await overdue())).toEqual(['new', 'old', 'k3', 'k2', 'k1']);
  });
});

describe('fold', () => {
  it.each([0, 3])('%i closed rows: all shown, no button', async (n) => {
    mount([...closed(n), LATE_NEW]);
    expect(rows(await overdue())).toHaveLength(n + 1);
    expect(foldButton()).toBeNull();
  });

  it.each([4, 12])('%i closed rows: all of them fold, open on request, counts unchanged', async (n) => {
    mount([...closed(n), LATE_NEW, TODO]);
    const region = await overdue();
    expect(rows(region)).toEqual(['new']);
    const button = foldButton()!;
    expect(button.textContent).toBe(`Xem ${n} bài không còn nhận (vẫn tự luyện được)`);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    const panel = document.getElementById(button.getAttribute('aria-controls')!)!;
    expect(panel.hidden).toBe(true);
    const counts = () => [within(region).getByRole('heading', { level: 2 }).textContent, within(region).getByText(/bài chưa nộp/).textContent];
    expect(counts()).toEqual([`Quá hạn · ${n + 1}`, `Quá hạn · ${n + 1} bài chưa nộp`]);

    button.focus();
    fireEvent.click(button);
    expect(foldButton()).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.textContent).toBe('Thu gọn');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(rows(region)).toHaveLength(n + 1);
    expect(rows(region)[1]).toBe(`k${n}`);
    expect(button.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(counts()).toEqual([`Quá hạn · ${n + 1}`, `Quá hạn · ${n + 1} bài chưa nộp`]);

    fireEvent.click(button);
    expect(rows(region)).toEqual(['new']);
  });

  it('only closed rows, none to self-practise: heading, note and a button without the bracket', async () => {
    mount(closed(5, { action: 'none' }));
    expect(rows(await overdue())).toEqual([]);
    expect(foldButton()!.textContent).toBe('Xem 5 bài không còn nhận');
  });

  it('the "Quá hạn" state filter shows every row', async () => {
    mount([...closed(5), LATE_NEW, TODO]);
    await overdue();
    fireEvent.change(screen.getByLabelText('Trạng thái'), { target: { value: 'overdue' } });
    expect(rows(await overdue())).toHaveLength(6);
    expect(foldButton()).toBeNull();
  });

  it('a skill filter that leaves three shows them and keeps focus; the count follows the filter', async () => {
    mount([...closed(5), ...closed(3, { skill: 'listening' }).map((row, i) => ({ ...row, item_id: `l${i}` })), TODO]);
    await overdue();
    expect(foldButton()!.textContent).toContain('Xem 8 bài');
    const skill = screen.getByLabelText('Kỹ năng');
    skill.focus();
    fireEvent.change(skill, { target: { value: 'reading' } });
    expect(foldButton()!.textContent).toContain('Xem 5 bài');
    fireEvent.change(skill, { target: { value: 'listening' } });
    expect(rows(await overdue())).toHaveLength(3);
    expect(foldButton()).toBeNull();
    expect(document.activeElement).toBe(skill);
  });

  it('stays open through a redraw and a failed "Tự luyện"', async () => {
    const view = mount([...closed(4), TODO]);
    await overdue();
    fireEvent.click(foldButton()!);
    view.rerender(<AssignedV2 accountId="learner-1" />);
    expect(rows(await overdue())).toHaveLength(4);
    post.mockRejectedValue(Object.assign(new Error('x'), { status: 409 }));
    await act(async () => { fireEvent.click(within(await overdue()).getAllByRole('button', { name: 'Tự luyện bài này' })[0]); });
    await waitFor(() => expect(window.showToast).toHaveBeenCalled());
    expect(rows(await overdue())).toHaveLength(4);
    expect(foldButton()!.textContent).toBe('Thu gọn');
  });

  it('stays open when the data is read again for the same account, folds for another', async () => {
    const view = mount([...closed(4), TODO]);
    await overdue();
    fireEvent.click(foldButton()!);
    view.rerender(<AssignedV2 accountId="learner-2" />);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(rows(await overdue())).toHaveLength(0);
    view.rerender(<AssignedV2 accountId="learner-1" />);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    expect(rows(await overdue())).toHaveLength(4);
  });
});

describe('names and focus', () => {
  it('each row button is described by its assignment', async () => {
    mount([LATE_NEW, TODO]);
    const button = within(await overdue()).getByRole('button', { name: 'Làm bài' });
    expect(document.getElementById(button.getAttribute('aria-describedby')!)?.textContent).toBe('Bài new');
  });

  it('"Bỏ lọc" on the no-match screen moves focus to "Kỹ năng"', async () => {
    mount([LATE_NEW, TODO], '?skill=writing&state=todo');
    await screen.findByText('Không có bài nào khớp bộ lọc');
    fireEvent.click(within(screen.getByRole('region', { name: 'Không có bài nào khớp bộ lọc' })).getByRole('button', { name: 'Bỏ lọc' }));
    await overdue();
    expect(document.activeElement).toBe(screen.getByLabelText('Kỹ năng'));
  });

  it('"Thử tải lại" moves focus to the page heading', async () => {
    mount([TODO]);
    cleanup();
    get.mockRejectedValueOnce(new Error('down'));
    render(<AssignedV2 accountId="learner-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Thử tải lại' }));
    await screen.findByRole('region', { name: 'Cần làm' });
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
  });
});
