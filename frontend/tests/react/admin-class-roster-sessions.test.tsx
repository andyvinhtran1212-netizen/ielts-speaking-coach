import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { AdminClassDetail } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail';

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1', permissions: ['all'] }) }));
vi.mock('@/components/admin/admin-class-homework', () => ({ AdminClassHomework: () => null }));
vi.mock('@/components/admin/admin-class-submissions', () => ({ AdminClassSubmissions: () => null }));
vi.mock('@/components/admin/admin-class-student-work', () => ({ AdminClassStudentWork: () => null }));

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('renders Phiên nói (xong / mở) column and completed/opened counts in Sổ điểm danh', async () => {
  const get = vi.fn(async (path: string) => {
    if (path.endsWith('/members')) {
      return {
        cohort: { id: 'c1', name: 'Lớp Speaking', course_id: 'course-1', is_active: true },
        members: [
          { student_id: 'st-1', student_code: 'HV01', name: 'An', user_id: 'u1', sessions: 3, sessions_completed: 2, last_active: '2026-12-10T08:00:00Z', ai_cost_usd: 0.25 },
          { student_id: 'st-2', student_code: 'HV02', name: 'Bình', user_id: 'u2', sessions: null, sessions_completed: null, last_active: null, ai_cost_usd: null },
        ],
      };
    }
    if (path.endsWith('/repeat-errors')) return { cohort_id: 'c1', errors: [] };
    if (path.startsWith('/admin/courses')) return { courses: [] };
    if (path.startsWith('/admin/users?')) return [];
    return [];
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get } });

  const { container } = render(<AdminClassDetail cohortId="c1" />);
  const rosterPanel = await waitFor(() => {
    const el = container.querySelector('#acx-panel-roster') as HTMLElement | null;
    expect(el?.querySelector('tbody tr')).toBeTruthy();
    return el!;
  });

  expect(within(rosterPanel).getByRole('columnheader', { name: 'Phiên nói (xong / mở)' })).toBeTruthy();
  expect(within(rosterPanel).getByText('Phiên nói: 2 xong / 3 đã mở')).toBeTruthy();
  const binhRow = within(rosterPanel).getByText('Bình').closest('tr')!;
  expect(within(binhRow).getByText('Không đọc được', { selector: '.acd-unknown' })).toBeTruthy();
  expect(screen.queryByText(/khớp hạn mức/i)).toBeNull();
});
