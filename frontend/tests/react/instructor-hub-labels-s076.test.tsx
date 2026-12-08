import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InstructorDashboard } from '@/app/(authed-instructor)/instructor/instructor-dashboard';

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
  '/instructor/reviews/queue': [],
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
    expect(screen.getByText(/Giảng viên đang chấm bài/)).toBeTruthy();
    expect(screen.getByText(/luôn vào mục Chấm bài để bạn chấm và trả/)).toBeTruthy();

    expect(screen.queryByText('Writing workflow', { exact: true })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Standard — 1 lượt AI' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Deep — 3 lượt AI' })).toBeNull();
    expect(screen.queryByText(/Giảng viên đang review bài/)).toBeNull();

    // Tab: Chấm bài
    fireEvent.click(screen.getByRole('button', { name: 'Chấm bài' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Hàng chờ chấm' })).toBeTruthy();
    expect(screen.getByText('Hàng chờ phụ trách', { exact: true })).toBeTruthy();
    expect(screen.queryByText('Owner-scoped queue', { exact: true })).toBeNull();
  });
});
