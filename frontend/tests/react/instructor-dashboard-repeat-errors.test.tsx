import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { InstructorDashboard } from '@/app/(authed-instructor)/instructor/instructor-dashboard';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'teacher-1' } }) }));
vi.mock('@/lib/auth-api', () => ({ getAuthorizationIdentity: async () => ({ id: 'teacher-1', role: 'instructor', email: 'teacher1@example.com' }) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('') }));
vi.mock('@/components/staff-quick-search', () => ({ QuickSearchButton: () => null }));
vi.mock('@/components/theme-toggle-button', () => ({ ThemeToggleButton: () => null }));

const SUMMARY = {
  student: { id: 'st-a', full_name: 'Trần Văn An', student_code: 'HV01', target_band: 7.0 },
  stats: { total_essays: 2, graded_count: 1, flagged_count: 0, average_band_last5: 6.5 },
  recent_essays: [],
};

beforeEach(() => {
  window.history.replaceState(null, '', '/instructor');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

it('shows scoped class repeat errors for an instructor account in Lớp & Mã and expands learners + opens student drawer', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path === '/instructor/cohorts') return [{ id: 'cohort-1', name: 'Lớp thầy 1', created_at: null }];
        if (path === '/instructor/students') {
          return [{ id: 'st-a', full_name: 'Trần Văn An', student_code: 'HV01', cohort_id: 'cohort-1', user_id: 'u-a' }];
        }
        if (path === '/instructor/prompts') return [];
        if (path === '/instructor/codes') return [];
        if (path === '/instructor/assignments') return [];
        if (path === '/instructor/reviews/queue') return [];
        if (path === '/instructor/repeat-errors') {
          return {
            classes: [
              {
                cohort_id: 'cohort-1',
                cohort_name: 'Lớp thầy 1',
                window_days: 30,
                items: [
                  {
                    slug: 'present-perfect-vs-past',
                    title: 'Thì hiện tại hoàn thành',
                    category: 'tenses & verbs',
                    grammar_href: '/grammar/tenses%20%26%20verbs/present-perfect-vs-past',
                    student_count: 1,
                    students: [
                      { ref: 'u-a', student_id: 'st-a', name: 'Trần Văn An', count: 2, of: 4 },
                    ],
                  },
                ],
              },
            ],
          };
        }
        if (path === '/instructor/students/st-a/summary') return SUMMARY;
        return {};
      }),
      post: vi.fn(),
      patch: vi.fn(),
    },
  });
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: { SECTION_KEYS: {}, SECTION_RENDERERS: {} } });

  render(<InstructorDashboard />);
  await screen.findByText('Trần Văn An');

  fireEvent.click(screen.getByRole('button', { name: 'Lớp & Mã' }));
  const heading = await screen.findByRole('heading', { name: 'Lớp thầy 1 · Lỗi cả lớp đang lặp lại' });
  const section = heading.closest('section') as HTMLElement;
  expect(section).toBeTruthy();

  const toggle = within(section).getByRole('button', { name: /Thì hiện tại hoàn thành/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(within(section).queryByText('Gặp ở 2 trên 4 bài gần đây')).toBeNull();

  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(within(section).getByText('Trần Văn An')).toBeTruthy();
  expect(within(section).getByText('Gặp ở 2 trên 4 bài gần đây')).toBeTruthy();
  expect(
    within(section).getByRole('link', { name: /Thì hiện tại hoàn thành.*Grammar Wiki/ }).getAttribute('href'),
  ).toBe('/grammar/tenses%20%26%20verbs/present-perfect-vs-past');

  fireEvent.click(within(section).getByRole('button', { name: 'Mở hồ sơ' }));
  expect(await screen.findByRole('complementary', { name: 'Hồ sơ học viên' })).toBeTruthy();
});

it('fails soft without blocking instructor dashboard when /instructor/repeat-errors errors', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path === '/instructor/cohorts') return [{ id: 'cohort-1', name: 'Lớp thầy 1', created_at: null }];
        if (path === '/instructor/students') return [];
        if (path === '/instructor/prompts') return [];
        if (path === '/instructor/codes') return [];
        if (path === '/instructor/assignments') return [];
        if (path === '/instructor/reviews/queue') return [];
        if (path === '/instructor/repeat-errors') throw Object.assign(new Error('503'), { status: 503 });
        return {};
      }),
      post: vi.fn(),
      patch: vi.fn(),
    },
  });
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: { SECTION_KEYS: {}, SECTION_RENDERERS: {} } });

  render(<InstructorDashboard />);
  await screen.findByRole('heading', { name: 'Học viên của tôi' });
  fireEvent.click(screen.getByRole('button', { name: 'Lớp & Mã' }));
  await screen.findByRole('heading', { name: 'Lớp & Mã ghi danh' });
  expect(screen.queryByText(/Lỗi cả lớp đang lặp lại/)).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});
