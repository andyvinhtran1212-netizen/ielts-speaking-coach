import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const profileState = vi.hoisted(() => ({ id: 'admin-a2', email: 'teacher@test.local', role: 'admin' }));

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
  cohort: { id: 'cohort-a2', name: 'Lớp IELTS 6.0 tối 2-4', code_prefix: 'I60', description: null, course_id: null, is_active: true },
  member_count: 2,
  members: [
    { student_id: 'st-a', student_code: 'HV01', name: 'Trần Văn An', user_id: 'u-a', sessions: 4, last_active: '2026-12-05T10:00:00Z', ai_cost_usd: 0.4 },
    { student_id: 'st-b', student_code: 'HV02', name: 'Lê Minh Bình', user_id: 'u-b', sessions: 2, last_active: '2026-12-04T10:00:00Z', ai_cost_usd: 0.2 },
  ],
};

beforeEach(() => {
  profileState.id = 'admin-a2';
  window.history.replaceState(null, '', '/admin/classes/cohort-a2');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

it('shows up to 3 class repeat errors collapsed by default, expands to sorted students & profile/wiki links on click', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path.endsWith('/members')) return ROSTER;
        if (path.endsWith('/repeat-errors')) {
          return {
            cohort_id: 'cohort-a2',
            window_days: 30,
            items: [
              {
                slug: 'present-perfect-vs-past',
                title: 'Thì hiện tại hoàn thành',
                category: 'tenses & verbs',
                grammar_href: '/grammar/tenses%20%26%20verbs/present-perfect-vs-past',
                student_count: 2,
                students: [
                  { ref: 'u-a', student_id: 'st-a', name: 'Trần Văn An', count: 2, of: 4 },
                  { ref: 'u-b', student_id: 'st-b', name: 'Lê Minh Bình', count: 2, of: 2 },
                ],
              },
              {
                slug: 'article-a-an-the',
                title: 'Mạo từ a, an, the',
                category: 'nouns & determiners',
                grammar_href: '/grammar/nouns%20%26%20determiners/article-a-an-the',
                student_count: 1,
                students: [
                  { ref: 'u-b', student_id: 'st-b', name: 'Lê Minh Bình', count: 2, of: 2 },
                ],
              },
              {
                slug: 'subject-verb-agreement',
                title: 'Hoà hợp chủ ngữ và động từ',
                category: 'clause & structure',
                grammar_href: '/grammar/clause%20%26%20structure/subject-verb-agreement',
                student_count: 1,
                students: [
                  { ref: 'u-a', student_id: 'st-a', name: 'Trần Văn An', count: 2, of: 4 },
                ],
              },
              {
                slug: 'passive-voice',
                title: 'Câu bị động',
                category: 'tenses & verbs',
                grammar_href: '/grammar/tenses%20%26%20verbs/passive-voice',
                student_count: 1,
                students: [
                  { ref: 'u-a', student_id: 'st-a', name: 'Trần Văn An', count: 2, of: 4 },
                ],
              },
            ],
          };
        }
        return {};
      }),
    },
  });

  render(<AdminClassDetail cohortId="cohort-a2" />);
  const heading = await screen.findByRole('heading', { name: 'Lỗi cả lớp đang lặp lại' });
  const section = heading.closest('section') as HTMLElement;
  expect(section).toBeTruthy();

  const toggleButtons = within(section).getAllByRole('button');
  expect(toggleButtons).toHaveLength(3);
  expect(within(section).queryByText('Câu bị động')).toBeNull();
  expect(within(section).getByText('2 học viên đang có lỗi này')).toBeTruthy();
  // Students hidden until row clicked
  expect(within(section).queryByText('Gặp ở 2 trên 4 bài gần đây')).toBeNull();
  expect(within(section).queryByRole('link', { name: 'Mở hồ sơ' })).toBeNull();

  // Click first grammar row -> expands student list & wiki link
  fireEvent.click(toggleButtons[0]);
  expect(toggleButtons[0].getAttribute('aria-expanded')).toBe('true');
  expect(within(section).getByText('Trần Văn An')).toBeTruthy();
  expect(within(section).getByText('Gặp ở 2 trên 4 bài gần đây')).toBeTruthy();
  expect(within(section).getByText('Lê Minh Bình')).toBeTruthy();
  expect(within(section).getByText('Gặp ở 2 trên 2 bài gần đây')).toBeTruthy();
  const profileLinks = within(section).getAllByRole('link', { name: 'Mở hồ sơ' });
  expect(profileLinks.map((a) => a.getAttribute('href'))).toEqual([
    '/admin/learners/u-a',
    '/admin/learners/u-b',
  ]);
  expect(
    within(section).getByRole('link', { name: /Thì hiện tại hoàn thành.*Grammar Wiki/ }).getAttribute('href'),
  ).toBe('/grammar/tenses%20%26%20verbs/present-perfect-vs-past');

  // Click again -> collapses
  fireEvent.click(toggleButtons[0]);
  expect(toggleButtons[0].getAttribute('aria-expanded')).toBe('false');
  expect(within(section).queryByText('Gặp ở 2 trên 4 bài gần đây')).toBeNull();
});

it('hides the class repeat errors block completely when empty or when the endpoint fails', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path.endsWith('/members')) return ROSTER;
        if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-a2', window_days: 30, items: [] };
        return {};
      }),
    },
  });

  const view = render(<AdminClassDetail cohortId="cohort-a2" />);
  await screen.findByRole('heading', { name: 'Lớp IELTS 6.0 tối 2-4' });
  expect(screen.queryByRole('heading', { name: 'Lỗi cả lớp đang lặp lại' })).toBeNull();
  expect(screen.queryByText(/0 học viên/)).toBeNull();
  view.unmount();

  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path.endsWith('/members')) return ROSTER;
        if (path.endsWith('/repeat-errors')) throw Object.assign(new Error('Không tìm thấy lớp'), { status: 404 });
        return {};
      }),
    },
  });

  render(<AdminClassDetail cohortId="cohort-a2" />);
  await screen.findByRole('heading', { name: 'Lớp IELTS 6.0 tối 2-4' });
  expect(screen.queryByRole('heading', { name: 'Lỗi cả lớp đang lặp lại' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('does not block roster load or class refresh when /repeat-errors never resolves', async () => {
  let memberCalls = 0;
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path.endsWith('/members')) {
          memberCalls += 1;
          return ROSTER;
        }
        if (path.endsWith('/repeat-errors')) {
          return await new Promise(() => {});
        }
        return {};
      }),
    },
  });

  render(<AdminClassDetail cohortId="cohort-a2" />);
  await screen.findByRole('heading', { name: 'Lớp IELTS 6.0 tối 2-4' });
  expect(screen.getByText('Trần Văn An')).toBeTruthy();
  expect(screen.queryByText(/Đang mở lớp/)).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Lỗi cả lớp đang lặp lại' })).toBeNull();

  const reloadBtn = screen.getByRole('button', { name: 'Tải lại' });
  fireEvent.click(reloadBtn);
  await vi.waitFor(() => {
    expect(memberCalls).toBe(2);
  });
});
