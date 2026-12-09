import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-inst-1', email: 'admin@local', role: 'admin' }),
}));

import { AdminInstructors } from '@/app/(authed-admin)/(instructors)/admin/instructors/admin-instructors';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S076-INSTRUCTORS-LABELS — localized AdminInstructors copy', () => {
  it('renders localized subtitle, audit notice, metric notes, and preserved pinned aria-label', async () => {
    const get = vi.fn(async () => [
      {
        instructor_id: 'gv-1',
        email: 'an@example.com',
        display_name: 'Cô An',
        students: 4,
        prompts: 2,
        graded: 9,
        regraded: 1,
        regrade_events: 2,
        tokens: 1500,
        cost_usd: 0.125,
      },
    ]);
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminInstructors />);

    expect(await screen.findByText('Cô An')).toBeTruthy();
    expect(screen.getByText('Đối chiếu danh sách, khối lượng chấm và chi phí Writing theo phạm vi phụ trách chuẩn của từng giảng viên.')).toBeTruthy();
    expect(screen.getByText(/Khi mở trang giảng viên, mỗi lượt truy cập thay mặt đều được hệ thống ghi nhật ký kiểm tra/)).toBeTruthy();
    expect(screen.getByText('Tất cả phiên bản nhận xét')).toBeTruthy();
    expect(screen.getByText('Nhận xét Writing · USD')).toBeTruthy();

    const workspaceLink = screen.getByRole('link', { name: 'Mở workspace đã audit của Cô An' });
    expect(workspaceLink.getAttribute('href')).toBe('/instructor?as_instructor=gv-1');
    expect(workspaceLink.textContent).toContain('Mở trang giảng viên');
    expect(workspaceLink.textContent).not.toContain('Mở workspace');

    expect(screen.queryByText(/roster|canonical|impersonation|phiên bản feedback|Writing feedback|role instructor/i)).toBeNull();
  });

  it('renders localized empty state when backend returns zero instructors', async () => {
    Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(async () => []) } });

    render(<AdminInstructors />);

    expect(await screen.findByText('Chưa có tài khoản giảng viên')).toBeTruthy();
    expect(screen.getByText('Hệ thống chưa trả về tài khoản có vai trò giảng viên.')).toBeTruthy();
    expect(screen.queryByText(/Backend chưa trả về|role instructor/)).toBeNull();
  });
});
