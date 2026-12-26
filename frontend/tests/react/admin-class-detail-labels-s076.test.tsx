import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-acd-1', email: 'admin@test.local', role: 'admin' }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('@/lib/admin-courses-api', () => ({
  getAdminCourses: vi.fn(async () => ({ courses: [] })),
}));

import { AdminClassDetail } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail';

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/classes/cohort-s076');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  window.history.replaceState(null, '', '/');
});

describe('K-D52-S076-CLASS-DETAIL-LABELS — localized AdminClassDetail copy', () => {
  it('renders localized roster mismatch warning and workspace launcher hint without backend/native jargon', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path.endsWith('/members')) {
            return {
              cohort: { id: 'cohort-s076', name: 'Lớp IELTS 6.5', code_prefix: 'I65', description: null, course_id: null, is_active: true },
              member_count: 3,
              members: [
                { student_id: 'st-1', student_code: 'HV01', name: 'Trần Văn An', user_id: 'u-1', sessions: 2, last_active: '2026-12-05T10:00:00Z', ai_cost_usd: 0.2 },
              ],
            };
          }
          if (path.endsWith('/lessons')) return { lessons: [] };
          if (path.endsWith('/progress')) {
            return {
              students: [
                { student_id: 'st-1', student_code: 'HV01', name: 'Trần Văn An', last_activity: '2026-12-05T10:00:00Z', skills: {} },
              ],
              degraded: [],
            };
          }
          if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-s076', window_days: 30, items: [] };
          return {};
        }),
      },
    });

    render(<AdminClassDetail cohortId="cohort-s076" />);

    expect(await screen.findByText('Sĩ số máy chủ báo 3 nhưng chỉ đọc được 1 hồ sơ hợp lệ. Bảng và KPI có thể thiếu học viên.')).toBeTruthy();
    const markingButton = screen.getByRole('button', { name: /Nhận bài & Chấm bài/ });
    expect(markingButton.textContent).toContain('Chọn một bài trong khu vực làm việc trực tiếp');
    expect(screen.queryByText(/Sĩ số backend|workspace native/)).toBeNull();
    // #162: Sổ điểm danh uses "Phiên nói gần nhất" while Tiến độ keeps "Hoạt động gần nhất".
    const rosterRegion = screen.getByRole('region', { name: /Bảng sổ điểm danh/ });
    const rosterCol = within(rosterRegion).getByRole('columnheader', { name: 'Phiên nói gần nhất' });
    expect(rosterCol.getAttribute('title')).toBe('Tính lúc bắt đầu phiên, kể cả phiên chưa xong');
    expect(within(rosterRegion).queryByRole('columnheader', { name: 'Hoạt động gần nhất' })).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: /Tiến độ/ }));
    const progressRegion = await screen.findByRole('region', { name: /Bảng tiến độ bốn kỹ năng/ });
    expect(within(progressRegion).getByRole('columnheader', { name: 'Hoạt động gần nhất' })).toBeTruthy();
  });

  it('CLASS-LATE-JOINER-BACKFILL-1: shows backfilled count on success and yellow warning banner when backfill_failed', async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({
        ok: true, student_id: 'st-2', cohort_id: 'cohort-s076',
        backfilled: 3, backfill_failed: false, backfill_partial: false,
      })
      .mockResolvedValueOnce({
        ok: true, student_id: 'st-3', cohort_id: 'cohort-s076',
        backfilled: 0, backfill_failed: true, backfill_partial: false,
      });

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        post,
        get: vi.fn(async (path: string) => {
          if (path.endsWith('/members')) {
            return {
              cohort: { id: 'cohort-s076', name: 'Lớp IELTS 6.5', code_prefix: 'I65', description: null, course_id: null, is_active: true },
              member_count: 1,
              members: [
                { student_id: 'st-1', student_code: 'HV01', name: 'Trần Văn An', user_id: 'u-1', sessions: 2, last_active: '2026-12-05T10:00:00Z', ai_cost_usd: 0.2 },
              ],
            };
          }
          if (path.startsWith('/admin/students')) {
            return [
              { id: 'st-2', student_code: 'HV02', full_name: 'Lê Minh Bình', cohorts: [] },
              { id: 'st-3', student_code: 'HV03', full_name: 'Phạm Thu Chi', cohorts: [] },
            ];
          }
          if (path.endsWith('/lessons')) return { lessons: [] };
          if (path.endsWith('/progress')) {
            return {
              students: [
                { student_id: 'st-1', student_code: 'HV01', name: 'Trần Văn An', last_activity: '2026-12-05T10:00:00Z', skills: {} },
              ],
              degraded: [],
            };
          }
          if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-s076', window_days: 30, items: [] };
          return {};
        }),
      },
    });

    render(<AdminClassDetail cohortId="cohort-s076" />);
    await screen.findByText('Trần Văn An');

    // 1) Success with backfilled=3 shows "Đã thêm 3 bài đang mở cho học viên."
    fireEvent.click(screen.getByRole('button', { name: 'Thêm học viên' }));
    let dialog = within(await screen.findByRole('dialog'));
    await dialog.findByRole('option', { name: /Lê Minh Bình/ });
    fireEvent.change(dialog.getByRole('combobox'), { target: { value: 'st-2' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Thêm vào lớp' }));

    const okBanner = await screen.findByRole('status');
    expect(okBanner.className).toContain('is-success');
    expect(okBanner.textContent).toContain('Đã thêm 3 bài đang mở cho học viên.');

    // 2) backfill_failed=true shows yellow warning banner (is-warning, role="alert") pointing to the Bù button.
    fireEvent.click(screen.getByRole('button', { name: 'Thêm học viên' }));
    dialog = within(await screen.findByRole('dialog'));
    await dialog.findByRole('option', { name: /Phạm Thu Chi/ });
    fireEvent.change(dialog.getByRole('combobox'), { target: { value: 'st-3' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Thêm vào lớp' }));

    const warnBanner = await screen.findByRole('alert');
    expect(warnBanner.className).toContain('is-warning');
    expect(warnBanner.textContent).toContain('Chưa thêm được bài đang mở. Dùng nút Bù ở từng bài.');
  });
});
