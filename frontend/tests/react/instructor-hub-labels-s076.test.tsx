import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InstructorDashboard } from '@/app/(authed-v2-instructor)/instructor/instructor-dashboard';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'inst-s076' } }),
}));
vi.mock('@/lib/auth-api', () => ({
  getAuthorizationIdentity: async () => ({ id: 'inst-s076', role: 'instructor', email: 'teacher@example.com' }),
}));
vi.mock('@/components/staff-quick-search', () => ({ QuickSearchButton: () => null }));
vi.mock('@/components/theme-toggle-button', () => ({ ThemeToggleButton: () => null }));

const BASE_DATA: Record<string, unknown> = {
  '/instructor/cohorts': [{ id: 'c1', name: 'Lớp S076', created_at: null }],
  '/instructor/students': [{ id: 's1', full_name: 'Nguyễn An', student_code: 'HV076', cohort_id: 'c1', user_id: 'u1' }],
  '/instructor/prompts': [{ id: 'p1', title: 'Task 2 — Education', task_type: 'task2' }],
  '/instructor/codes': [],
  '/instructor/assignments': [],
  '/instructor/reviews/queue': [
    {
      essay_id: 'e-pending',
      student_email: 'pending@example.com',
      task_type: 'task2',
      submitted_at: '2026-12-09T09:00:00Z',
      review: { id: 'r-pending', status: 'pending' },
    },
    {
      essay_id: 'e-claimed',
      student_email: 'claimed@example.com',
      task_type: 'task1_academic',
      submitted_at: '2026-12-09T08:00:00Z',
      review: { id: 'r-claimed', status: 'claimed' },
    },
  ],
  '/instructor/students/s1/summary': {
    student: { id: 's1', full_name: 'Nguyễn An', student_code: 'HV076', target_band: 7 },
    stats: { total_essays: 1, graded_count: 1, flagged_count: 0, average_band_last5: 6.5 },
    recent_essays: [{ id: 'e-delivered', task_type: 'task1_academic', status: 'delivered' }],
  },
  '/instructor/repeat-errors': { classes: [] },
};

let get: ReturnType<typeof vi.fn>;

beforeEach(() => {
  get = vi.fn(async (path: string) => {
    const bare = path.split('?')[0];
    return BASE_DATA[bare] ?? [];
  });
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get } });
  Object.defineProperty(window, 'WritingRenderers', {
    configurable: true,
    writable: true,
    value: { SECTION_KEYS: {}, SECTION_RENDERERS: {} },
  });
  window.history.replaceState(null, '', '/instructor');
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  delete (window as { WritingRenderers?: unknown }).WritingRenderers;
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('InstructorDashboard localization (K-D52-S076)', () => {
  it('localizes classes, assign, and grade eyebrows/tier labels while keeping pinned contracts intact', async () => {
    render(<InstructorDashboard />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Học viên của tôi' })).toBeTruthy();

    // Tab: Lớp & Mã
    fireEvent.click(screen.getByRole('button', { name: 'Lớp & Mã' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Lớp & Mã ghi danh' })).toBeTruthy();
    expect(screen.getByText('Quản lý danh sách', { exact: true })).toBeTruthy();
    expect(screen.queryByText('Quản lý roster', { exact: true })).toBeNull();

    // Tab: Giao bài
    fireEvent.click(screen.getByRole('button', { name: 'Giao bài' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Giao bài' })).toBeTruthy();
    expect(screen.getByText('Quy trình bài viết', { exact: true })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Tiêu chuẩn — 1 lượt AI' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Chuyên sâu — 3 lượt AI' })).toBeTruthy();
    expect(screen.getByText(/Giáo viên đang review bài/)).toBeTruthy();
    expect(screen.getByText(/luôn vào mục Chấm bài để bạn chấm và trả/)).toBeTruthy();
    expect(screen.getByText(/dữ liệu bài giao.*đã quá hạn/)).toBeTruthy();

    expect(screen.queryByText('Writing workflow', { exact: true })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Standard — 1 lượt AI' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Deep — 3 lượt AI' })).toBeNull();
    expect(screen.queryByText(/Giảng viên đang review bài/)).toBeNull();
    expect(screen.queryByText(/Giảng viên đang chấm bài/)).toBeNull();
    expect(screen.queryByText(/assignment canonical/)).toBeNull();

    // Tab: Chấm bài — localized queue status and task type labels (incl. claimed row)
    fireEvent.click(screen.getByRole('button', { name: 'Chấm bài' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Hàng chờ chấm' })).toBeTruthy();
    expect(screen.getByText('Hàng chờ phụ trách', { exact: true })).toBeTruthy();
    expect(screen.queryByText('Owner-scoped queue', { exact: true })).toBeNull();
    expect(screen.getByText('Chờ nhận', { exact: true })).toBeTruthy();
    expect(screen.getByText('Đang chấm', { exact: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Chấm tiếp' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Nhận chấm' })).toBeTruthy();
    expect(screen.getByText('Task 2', { exact: true })).toBeTruthy();
    expect(screen.getByText('Task 1 (Academic)', { exact: true })).toBeTruthy();
    expect(screen.queryByText('pending', { exact: true })).toBeNull();
    expect(screen.queryByText('claimed', { exact: true })).toBeNull();
    expect(screen.queryByText('task2', { exact: true })).toBeNull();
    expect(screen.queryByText('task1_academic', { exact: true })).toBeNull();

    // Drawer recent essays — localized taskType and status labels
    fireEvent.click(screen.getByRole('button', { name: 'Học viên' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Nguyễn An' }));
    expect(await screen.findByText('Đã trả bài', { exact: true })).toBeTruthy();
    expect(screen.queryByText('delivered', { exact: true })).toBeNull();
  });
});
