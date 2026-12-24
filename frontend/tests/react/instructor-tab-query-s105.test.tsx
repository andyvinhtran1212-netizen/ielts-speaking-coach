import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InstructorDashboard } from '@/app/(authed-v2-instructor)/instructor/instructor-dashboard';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'admin-s105' } }),
}));
vi.mock('@/lib/auth-api', () => ({
  getAuthorizationIdentity: async () => ({ id: 'admin-s105', role: 'admin', email: 'admin@example.com' }),
}));
vi.mock('@/components/staff-quick-search', () => ({ QuickSearchButton: () => null }));
vi.mock('@/components/theme-toggle-button', () => ({ ThemeToggleButton: () => null }));

const BASE_DATA: Record<string, unknown> = {
  '/instructor/cohorts': [{ id: 'c1', name: 'Lớp S105', created_at: null }],
  '/instructor/students': [{ id: 's1', full_name: 'Nguyễn An', student_code: 'HV105', cohort_id: 'c1', user_id: 'u1' }],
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
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('K-D52-S105 /instructor ?tab= query synchronization', () => {
  it.each([
    ['today', 'Học viên', 'Học viên của tôi'],
    ['students', 'Học viên', 'Học viên của tôi'],
    ['roster', 'Học viên', 'Học viên của tôi'],
    ['classes', 'Lớp & Mã', 'Lớp & Mã ghi danh'],
    ['assign', 'Giao bài', 'Giao bài'],
    ['grading', 'Chấm bài', 'Hàng chờ chấm'],
    ['grade', 'Chấm bài', 'Hàng chờ chấm'],
    ['unknown-tab', 'Học viên', 'Học viên của tôi'],
  ])('opens matching tab for ?tab=%s while preserving as_instructor', async (tabParam, buttonLabel, headingText) => {
    window.history.replaceState(null, '', `/instructor?tab=${tabParam}&as_instructor=gv-1`);
    render(<InstructorDashboard />);

    expect(await screen.findByRole('heading', { level: 1, name: headingText })).toBeTruthy();
    const tabsNav = screen.getByRole('navigation', { name: 'Không gian giảng viên' });
    const activeBtn = within(tabsNav).getByRole('button', { name: buttonLabel });
    expect(activeBtn.classList.contains('is-active')).toBe(true);
    expect(get).toHaveBeenCalledWith('/instructor/cohorts?as_instructor=gv-1');
  });

  it('syncs window.location.search on tab clicks while preserving other params and responds to popstate', async () => {
    window.history.replaceState(null, '', '/instructor?as_instructor=gv-1');
    render(<InstructorDashboard />);

    expect(await screen.findByRole('heading', { level: 1, name: 'Học viên của tôi' })).toBeTruthy();
    expect(window.location.search).toBe('?as_instructor=gv-1');

    fireEvent.click(screen.getByRole('button', { name: 'Giao bài' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Giao bài' })).toBeTruthy();
    expect(window.location.search).toBe('?as_instructor=gv-1&tab=assign');

    fireEvent.click(screen.getByRole('button', { name: 'Chấm bài' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Hàng chờ chấm' })).toBeTruthy();
    expect(window.location.search).toBe('?as_instructor=gv-1&tab=grading');

    fireEvent.click(screen.getByRole('button', { name: 'Học viên' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Học viên của tôi' })).toBeTruthy();
    expect(window.location.search).toBe('?as_instructor=gv-1&tab=students');

    act(() => {
      window.history.replaceState(null, '', '/instructor?tab=classes&as_instructor=gv-1');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Lớp & Mã ghi danh' })).toBeTruthy();
  });
});
