// Item 679: the v2 console and pacing pages never show a failed read as an
// empty result, and "Thử lại" reads again.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ searchParams: new URLSearchParams() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.searchParams }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-679' }) }));

import { AdminMockPacing } from '@/app/(authed-admin)/(mock-live)/admin/mock-pacing/admin-mock-pacing';
import { AdminMockTests } from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/admin-mock-tests';

const get = vi.fn();

beforeEach(() => {
  window.api = { get } as unknown as typeof window.api;
});

afterEach(() => {
  cleanup();
  get.mockReset();
  nav.searchParams = new URLSearchParams();
});

const exam = {
  id: 'e1', code: 'MOCK-01', title: 'Đề đang soạn', status: 'draft',
  is_open: false, active_section: 'not_started', exam_mode: 'sequential',
};

describe('mock console, exam list read', () => {
  it('shows "—" and no empty copy after a failed read, then the list after "Thử lại"', async () => {
    get.mockRejectedValueOnce(new Error('máy chủ bận')).mockResolvedValue({ exams: [exam] });
    render(<AdminMockTests />);

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('máy chủ bận')).toBeTruthy();
    const totals = screen.getByRole('region', { name: 'Tổng quan đề thi' });
    expect(within(totals).getAllByText('—')).toHaveLength(4);
    expect(within(totals).queryByText('0')).toBeNull();
    expect(screen.queryByText('Chưa có đề nào.')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('MOCK-01')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(within(totals).queryByText('—')).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('does not claim "no open room" on the live tab when the list could not be read', async () => {
    nav.searchParams = new URLSearchParams('tab=live');
    get.mockRejectedValue(new Error('máy chủ bận'));
    render(<AdminMockTests />);
    await screen.findByRole('alert');
    expect(screen.queryByText('Không có phòng thi đang mở')).toBeNull();
    expect(within(screen.getByRole('tabpanel')).getByText('Không tải được danh sách đề.')).toBeTruthy();
  });

  it('says the list is empty only when the API returned an empty list', async () => {
    get.mockResolvedValue({ exams: [] });
    render(<AdminMockTests />);
    expect(await screen.findByText('Chưa có đề nào.')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Tổng quan đề thi' })).getAllByText('0')).toHaveLength(4);
  });
});

describe('pacing read', () => {
  it('keeps one page heading while loading and after a failure, and reads again on "Thử lại"', async () => {
    get.mockRejectedValueOnce(new Error('máy chủ bận')).mockResolvedValue({
      sitting_id: 's1', exam_id: 'e1', student_name: 'Nguyễn An', exam_code: 'MOCK-01', status: 'released',
      caveats: { answered_at_is_last_touch: true, gap_is_time_since_previous_answer: true },
      sections: { writing: { started_at: null, ended_at: null, tasks: [{ task: 'task1', word_count: 165, last_saved_at: '2026-10-10T09:20:00Z' }] } },
    });
    render(<AdminMockPacing sittingId="s1" />);
    expect(screen.getAllByRole('heading', { level: 1 }).map((node) => node.textContent)).toEqual(['Nhịp làm bài']);

    expect((await screen.findByRole('alert')).textContent).toContain('máy chủ bận');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Nguyễn An' })).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('offers no retry when the address has no sitting, and sends no request', async () => {
    render(<AdminMockPacing sittingId="" />);
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });
});
