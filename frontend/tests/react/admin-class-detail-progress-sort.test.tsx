import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const profileState = vi.hoisted(() => ({ id: 'admin-p8', email: 'admin@test.local', role: 'admin' }));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => profileState,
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

const ROSTER = {
  cohort: { id: 'cohort-p8', name: 'Lớp P8', code_prefix: 'P8', description: null, course_id: null, is_active: true },
  member_count: 4,
  members: [
    { student_id: 'st-an', student_code: 'HV01', name: 'An', user_id: 'u-1', sessions: 2, last_active: '2026-12-01T10:00:00Z', ai_cost_usd: 0.2 },
    { student_id: 'st-binh', student_code: 'HV02', name: 'Bình', user_id: 'u-2', sessions: 0, last_active: null, ai_cost_usd: 0 },
    { student_id: 'st-chi', student_code: 'HV03', name: 'Chi', user_id: 'u-3', sessions: 1, last_active: '2026-12-05T10:00:00Z', ai_cost_usd: 0.1 },
    { student_id: 'st-dung', student_code: 'HV04', name: 'Dũng', user_id: 'u-4', sessions: 1, last_active: null, ai_cost_usd: 0 },
  ],
};

function rowNames(panel: HTMLElement) {
  return within(panel)
    .getAllByRole('row')
    .slice(1)
    .map((tr) => tr.querySelector('.acx-person strong')?.textContent || '');
}

beforeEach(() => {
  profileState.id = 'admin-p8';
  window.history.replaceState(null, '', '/admin/classes/cohort-p8?tab=progress');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

it('sorts progress by unsubmitted count and recent/inactive activity, showing missing count when on_time_pct is null', async () => {
  const get = vi.fn(async (path: string) => {
    if (path.endsWith('/members')) return ROSTER;
    if (path.endsWith('/progress')) {
      return {
        students: [
          {
            student_id: 'st-an',
            student_code: 'HV01',
            name: 'An',
            activated: true,
            target_band: 7,
            skills: {
              speaking: { attempts: 2, last_activity: '2026-12-02T10:00:00Z', recent_bands: [6.5] },
              writing: { attempts: 0, last_activity: null, recent_bands: [] },
              reading: { attempts: 0, last_activity: null, recent_bands: [] },
              listening: { attempts: 0, last_activity: null, recent_bands: [] },
            },
            homework: { assigned: 2, submitted: 2, late: 0, missing: 0, on_time_pct: 100 },
          },
          {
            student_id: 'st-binh',
            student_code: 'HV02',
            name: 'Bình',
            activated: true,
            target_band: 7,
            skills: {
              speaking: { attempts: 0, last_activity: null, recent_bands: [] },
              writing: { attempts: 0, last_activity: null, recent_bands: [] },
              reading: { attempts: 0, last_activity: null, recent_bands: [] },
              listening: { attempts: 0, last_activity: null, recent_bands: [] },
            },
            homework: { assigned: 1, submitted: 0, late: 0, missing: 1, on_time_pct: null },
          },
          {
            student_id: 'st-chi',
            student_code: 'HV03',
            name: 'Chi',
            activated: true,
            target_band: 7,
            skills: {
              speaking: { attempts: 1, last_activity: '2026-12-06T08:00:00Z', recent_bands: [7] },
              writing: { attempts: 0, last_activity: null, recent_bands: [] },
              reading: { attempts: 0, last_activity: null, recent_bands: [] },
              listening: { attempts: 0, last_activity: null, recent_bands: [] },
            },
            homework: { assigned: 4, submitted: 1, late: 0, missing: 3, on_time_pct: 100 },
          },
          {
            student_id: 'st-dung',
            student_code: 'HV04',
            name: 'Dũng',
            activated: true,
            target_band: 7,
            skills: { speaking: null, writing: null, reading: null, listening: null },
            homework: null,
          },
        ],
        degraded: [],
      };
    }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get } });

  const { container } = render(<AdminClassDetail cohortId="cohort-p8" />);
  const panel = await waitFor(() => {
    const el = container.querySelector('#acx-panel-progress') as HTMLElement | null;
    expect(el?.querySelector('tbody tr')).toBeTruthy();
    return el!;
  });

  expect(rowNames(panel)).toEqual(['An', 'Bình', 'Chi', 'Dũng']);
  expect(within(panel).getByText('1 chưa nộp')).toBeTruthy();

  const sortSelect = within(panel).getByLabelText('Sắp xếp') as HTMLSelectElement;
  fireEvent.change(sortSelect, { target: { value: 'missing_desc' } });
  expect(rowNames(panel)).toEqual(['Chi', 'Bình', 'An', 'Dũng']);

  fireEvent.change(sortSelect, { target: { value: 'activity_desc' } });
  expect(rowNames(panel)).toEqual(['Chi', 'An', 'Bình', 'Dũng']);

  fireEvent.change(sortSelect, { target: { value: 'activity_asc' } });
  expect(rowNames(panel)).toEqual(['Bình', 'An', 'Chi', 'Dũng']);

  const filterSelect = within(panel).getByLabelText('Bài tập') as HTMLSelectElement;
  fireEvent.change(filterSelect, { target: { value: 'unsubmitted' } });
  fireEvent.change(sortSelect, { target: { value: 'missing_desc' } });
  expect(rowNames(panel)).toEqual(['Chi', 'Bình']);
});

it('distinguishes load errors, degraded homework filter state, and valid zero-unsubmitted empty state', async () => {
  let progressMode: 'error' | 'degraded' | 'all_done' = 'error';
  const get = vi.fn(async (path: string) => {
    if (path.endsWith('/members')) return ROSTER;
    if (path.endsWith('/progress')) {
      if (progressMode === 'error') throw Object.assign(new Error('503 progress unavailable'), { status: 503 });
      if (progressMode === 'degraded') {
        return {
          students: [
            {
              student_id: 'st-an',
              name: 'An',
              activated: true,
              skills: { speaking: null, writing: null, reading: null, listening: null },
              homework: null,
            },
          ],
          degraded: ['homework'],
        };
      }
      return {
        students: [
          {
            student_id: 'st-an',
            name: 'An',
            activated: true,
            skills: { speaking: { attempts: 1, last_activity: '2026-12-02T10:00:00Z', recent_bands: [7] } },
            homework: { assigned: 2, submitted: 2, late: 0, missing: 0, on_time_pct: 100 },
          },
        ],
        degraded: [],
      };
    }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get } });

  const { container, rerender } = render(<AdminClassDetail cohortId="cohort-p8" />);
  await screen.findByText('Không đọc được tiến độ mới nhất');
  expect(screen.queryByText('Chưa có dữ liệu tiến độ')).toBeNull();
  expect(screen.queryByText('Không có học viên chưa nộp bài')).toBeNull();

  progressMode = 'degraded';
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  const panel = await waitFor(() => {
    const el = container.querySelector('#acx-panel-progress') as HTMLElement | null;
    expect(el?.querySelector('tbody tr')).toBeTruthy();
    return el!;
  });

  const filterSelect = within(panel).getByLabelText('Bài tập') as HTMLSelectElement;
  fireEvent.change(filterSelect, { target: { value: 'unsubmitted' } });
  expect(within(panel).getByText('Không lọc được trạng thái chưa nộp')).toBeTruthy();
  expect(within(panel).queryByText('Không có học viên chưa nộp bài')).toBeNull();

  progressMode = 'all_done';
  fireEvent.click(within(panel).getByRole('button', { name: 'Thử lại' }));
  await waitFor(() => expect(within(panel).getByText('Không có học viên chưa nộp bài')).toBeTruthy());

  // Account switch resets sort/filter back to default
  profileState.id = 'admin-p8-b';
  rerender(<AdminClassDetail cohortId="cohort-p8" />);
  const nextPanel = await waitFor(() => {
    const el = container.querySelector('#acx-panel-progress') as HTMLElement | null;
    expect(el?.querySelector('tbody tr')).toBeTruthy();
    return el!;
  });
  expect((within(nextPanel).getByLabelText('Bài tập') as HTMLSelectElement).value).toBe('all');
  expect((within(nextPanel).getByLabelText('Sắp xếp') as HTMLSelectElement).value).toBe('default');
});
