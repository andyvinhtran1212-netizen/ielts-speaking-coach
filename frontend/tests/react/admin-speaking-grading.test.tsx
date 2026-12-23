// Item 432 ADMIN-SPEAKING-GRADING-PAGE-1 (G09-T38 lát 1): Chấm bài › Speaking.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const who = vi.hoisted(() => ({ role: 'admin' }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: who.role }),
}));

import { AdminSpeakingGrading } from '@/app/(authed-admin)/(speaking-grading)/admin/speaking/grading/admin-speaking-grading';

const QUEUE = '/admin/speaking/mock-queue';
const EXAM_A = { id: 'e-a', title: 'Mock tháng 12' };
const EXAM_B = { id: 'e-b', title: 'Mock lớp tối' };
const item = (over: Record<string, unknown> = {}) => ({
  sitting_id: '11111111-1111-4111-8111-111111111111', exam: EXAM_A, name: 'Lan', cohort: { id: 'c-1', name: 'Lớp Tue–Thu' },
  submitted_at: '2026-12-21T17:30:00Z', waited_hours: 27, overdue: true, flags: [], claimed_by: null, ...over,
});
const two = { items: [item(), item({ sitting_id: '22222222-2222-4222-8222-222222222222', name: 'Minh', exam: EXAM_B, overdue: false, claimed_by: { id: 'u-9', name: 'Andy' } })], overdue_hours: 24 };

let answer: (path: string) => unknown;
const getWith = vi.fn();

async function settle() {
  await act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
}

beforeEach(() => {
  who.role = 'admin';
  answer = () => two;
  getWith.mockReset().mockImplementation(async (path: string) => answer(path));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('AdminSpeakingGrading', () => {
  it('lists the queue with VN time, the overdue chip and a review-desk link per sitting', async () => {
    render(<AdminSpeakingGrading />);
    await settle();
    expect(getWith).toHaveBeenCalledWith(QUEUE, undefined, { signal: expect.any(AbortSignal) });
    expect(screen.getByText('Màn chấm Speaking riêng đang làm; tạm thời chấm ở bàn duyệt thi thử.')).toBeTruthy();
    const table = screen.getByRole('table', { name: 'Hàng chờ Speaking thi thử' });
    const lan = within(table).getByRole('row', { name: /Lan/ });
    expect(lan.textContent).toContain('Mock tháng 12');
    expect(lan.textContent).toContain('Lớp Tue–Thu');
    expect(lan.textContent).toContain('00:30, 22/12/2026');
    expect(lan.textContent).toContain('1 ngày 3 giờ');
    expect(within(lan).getByText('Quá hạn')).toBeTruthy();
    expect(lan.textContent).toContain('Chưa ai nhận');
    expect(within(lan).getByRole('link', { name: 'Mở bàn duyệt thi thử: Lan' }).getAttribute('href'))
      .toBe('/admin/mock-reviews?mock_exam_id=e-a&sitting_id=11111111-1111-4111-8111-111111111111');
    const minh = within(table).getByRole('row', { name: /Minh/ });
    expect(within(minh).queryByText('Quá hạn')).toBeNull();
    expect(minh.textContent).toContain('Andy');
    expect(screen.queryByText(/Chưa đọc được ngưỡng quá hạn/)).toBeNull();
  });

  it('an empty queue says so', async () => {
    answer = () => ({ items: [], overdue_hours: 24 });
    render(<AdminSpeakingGrading />);
    await settle();
    expect(screen.getByText('Không có bài Speaking thi thử nào đang chờ')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('a 503 shows an error with Tải lại, never an empty table, and Tải lại reads again', async () => {
    let calls = 0;
    answer = () => { calls += 1; if (calls === 1) throw Object.assign(new Error('Chưa tải được hàng chờ Speaking. Thử tải lại sau ít phút.'), { status: 503 }); return two; };
    render(<AdminSpeakingGrading />);
    await settle();
    const alert = screen.getByRole('alert');
    expect(screen.queryByText('Không có bài Speaking thi thử nào đang chờ')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: 'Tải lại' }));
    await settle();
    expect(calls).toBe(2);
    expect(screen.getByRole('table', { name: 'Hàng chờ Speaking thi thử' })).toBeTruthy();
  });

  it('unknown overdue shows no chip and an unreadable threshold adds a note', async () => {
    answer = () => ({ items: [item({ overdue: null })], overdue_hours: null });
    render(<AdminSpeakingGrading />);
    await settle();
    expect(screen.queryByText('Quá hạn')).toBeNull();
    expect(screen.getByText(/Chưa đọc được ngưỡng quá hạn/)).toBeTruthy();
  });

  it('the exam filter comes from the queue; changing it re-reads with exam_id and aborts the older read', async () => {
    render(<AdminSpeakingGrading />);
    await settle();
    const select = screen.getByRole('combobox', { name: 'Lọc theo kỳ thi' }) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Tất cả kỳ thi', 'Mock tháng 12', 'Mock lớp tối']);

    let firstSignal: AbortSignal | null = null;
    getWith.mockImplementation((path: string, _h: unknown, opts: { signal: AbortSignal }) => {
      if (path.includes('exam_id=e-b') && !firstSignal) { firstSignal = opts.signal; return new Promise(() => {}); }
      return Promise.resolve({ items: [item({ exam: EXAM_A })], overdue_hours: 24 });
    });
    fireEvent.change(select, { target: { value: 'e-b' } });
    await settle();
    expect(getWith).toHaveBeenLastCalledWith(`${QUEUE}?exam_id=e-b`, undefined, { signal: expect.any(AbortSignal) });
    fireEvent.change(select, { target: { value: 'e-a' } });
    await settle();
    expect(firstSignal!.aborted).toBe(true);
    expect(getWith).toHaveBeenLastCalledWith(`${QUEUE}?exam_id=e-a`, undefined, { signal: expect.any(AbortSignal) });
    // The choices stay those of the whole queue.
    expect([...select.options].map((o) => o.textContent)).toEqual(['Tất cả kỳ thi', 'Mock tháng 12', 'Mock lớp tối']);
  });

  it('a teacher sees the rows with "Chờ admin chấm" and no link to the admin desk', async () => {
    who.role = 'instructor';
    render(<AdminSpeakingGrading />);
    await settle();
    expect(screen.queryByRole('link', { name: /Mở bàn duyệt thi thử/ })).toBeNull();
    expect(screen.getAllByText('Chờ admin chấm')).toHaveLength(2);
  });

  it('renders inside av2-root with one h1 and read-only queue requests', async () => {
    const { container } = render(<AdminSpeakingGrading />);
    await settle();
    expect(container.querySelector('main.av2-root')).not.toBeNull();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(getWith).toHaveBeenCalledTimes(1);
    expect(getWith).toHaveBeenCalledWith(QUEUE, undefined, { signal: expect.any(AbortSignal) });
  });
});
