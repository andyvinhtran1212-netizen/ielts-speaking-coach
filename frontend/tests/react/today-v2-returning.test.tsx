import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: nav.push }) }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'u-1', email: 'a@x.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

import { TodayV2 } from '@/app/(authed-home)/home/today-v2';

const baseToday = (overrides: Record<string, unknown> = {}) => ({
  student: { name: 'Minh Anh' },
  next_lesson: null,
  assigned: [],
  assigned_total_open: 0,
  assigned_due_soon: 0,
  assigned_due_later: 0,
  resume: [],
  state: 'learning',
  has_class: true,
  banner: null,
  access: [],
  credits: null,
  orders_open: [],
  goal: null,
  new_results: [],
  new_results_cursor: null,
  repeat_error: null,
  returning: null,
  trial_today_left: null,
  open_surveys: [],
  mock_exams: [],
  degraded: [],
  ...overrides,
});

function mockTodayApi(payload: Record<string, unknown>) {
  Object.assign(window, {
    api: {
      getWith: vi.fn(async () => payload),
      postWith: vi.fn(async () => ({})),
    },
  });
}

beforeEach(() => {
  nav.push.mockReset();
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).api;
});

it('renders nothing extra when returning is null', async () => {
  mockTodayApi(baseToday({ returning: null }));
  render(<TodayV2 />);
  expect(await screen.findByText('Hôm nay không có bài đến hạn.')).toBeTruthy();
  expect(screen.queryByText(/Chào bạn quay lại sau/)).toBeNull();
});

it('renders greeting, last link, and priority 1 assigned CTA', async () => {
  mockTodayApi(baseToday({
    returning: {
      days_away: 14,
      last_day: '2026-11-09',
      last: { skill: 'reading', title: 'Bài Reading', review_href: '/reading/review?attempt_id=r1&from=full' },
    },
    assigned: [{
      item_id: 'item-1', state: 'assigned', submitted_at: null, score: null, passed_at: null,
      is_late: false, is_missing: false, writing_expected: null,
      assignment: { id: 'a-1', cohort_id: 'c1', title: 'Task 2', skill: 'writing', due_at: null, content_config: {} },
    }],
    resume: [{ kind: 'speaking', title: 'Part 1', href: '/core-player/launch?session_id=s1' }],
    next_lesson: {
      course_code: 'C1', course_name: 'Course 1', stage_no: 1, lesson_code: 'L1',
      lesson_no: 1, lesson_count: 5, title: 'Lesson 1', video_seconds: 120,
      practice_items: 3, resume_seconds: 0, href: '/course/learn/C1/L1',
    },
  }));
  render(<TodayV2 />);
  expect(await screen.findByRole('heading', { name: 'Chào bạn quay lại sau 14 ngày' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Bài Reading' }).getAttribute('href')).toBe('/reading/review?attempt_id=r1&from=full');
  expect(screen.getByRole('button', { name: 'Làm bài được giao' })).toBeTruthy();
});

it('falls through priority 2 resume -> 3 next_lesson -> 4 last.skill hub / practice', async () => {
  // Priority 2: resume[0]
  mockTodayApi(baseToday({
    returning: { days_away: 10, last_day: '2026-11-13', last: null },
    resume: [{ kind: 'speaking', title: 'Part 1', href: '/core-player/launch?session_id=s1' }],
    next_lesson: {
      course_code: 'C1', course_name: 'Course 1', stage_no: 1, lesson_code: 'L1',
      lesson_no: 1, lesson_count: 5, title: 'Lesson 1', video_seconds: 120,
      practice_items: 3, resume_seconds: 0, href: '/course/learn/C1/L1',
    },
  }));
  render(<TodayV2 />);
  expect(await screen.findByRole('heading', { name: 'Chào bạn quay lại sau 10 ngày' })).toBeTruthy();
  expect(screen.queryByText(/Lần trước:/)).toBeNull();
  expect(screen.getByRole('link', { name: 'Tiếp tục bài đang dở' }).getAttribute('href')).toBe('/core-player/launch?session_id=s1');
  cleanup();

  // Priority 3: next_lesson
  mockTodayApi(baseToday({
    returning: { days_away: 8, last_day: '2026-11-15', last: { skill: 'reading', title: 'Bài Reading', review_href: null } },
    next_lesson: {
      course_code: 'C1', course_name: 'Course 1', stage_no: 1, lesson_code: 'L1',
      lesson_no: 1, lesson_count: 5, title: 'Lesson 1', video_seconds: 120,
      practice_items: 3, resume_seconds: 0, href: '/course/learn/C1/L1',
    },
  }));
  render(<TodayV2 />);
  expect(await screen.findByRole('heading', { name: 'Chào bạn quay lại sau 8 ngày' })).toBeTruthy();
  expect(screen.getByText(/Lần trước:\s*Bài Reading/)).toBeTruthy();
  const returningSection = screen.getByRole('region', { name: 'Chào bạn quay lại sau 8 ngày' });
  expect(within(returningSection).getByRole('link', { name: 'Bắt đầu bài' }).getAttribute('href')).toBe('/course/learn/C1/L1');
  cleanup();

  // Priority 4a: last.skill hub
  mockTodayApi(baseToday({
    returning: { days_away: 7, last_day: '2026-11-16', last: { skill: 'reading', title: 'Bài Reading', review_href: '/reading/review?attempt_id=r1' } },
  }));
  render(<TodayV2 />);
  expect(await screen.findByRole('link', { name: 'Luyện Reading' })).toBeTruthy();
  cleanup();

  // Priority 4b: fallback /practice
  mockTodayApi(baseToday({
    returning: { days_away: 9, last_day: '2026-11-14', last: null },
  }));
  render(<TodayV2 />);
  const fallbackSection = await screen.findByRole('region', { name: 'Chào bạn quay lại sau 9 ngày' });
  expect(within(fallbackSection).getByRole('link', { name: 'Luyện tập' }).getAttribute('href')).toBe('/practice');
});

it('skips assigned[0] CTA when degraded includes assigned', async () => {
  mockTodayApi(baseToday({
    returning: { days_away: 12, last_day: '2026-11-11', last: null },
    degraded: ['assigned'],
    assigned: [{
      item_id: 'i1', assignment_id: 'a1', skill: 'reading', title: 'Stale Assignment',
      due_at: '2026-11-24T12:00:00Z', state: 'assigned',
    }],
    resume: [{ kind: 'speaking', title: 'Part 1', href: '/core-player/launch?session_id=s2' }],
  }));
  render(<TodayV2 />);
  const section = await screen.findByRole('region', { name: 'Chào bạn quay lại sau 12 ngày' });
  expect(within(section).queryByRole('button', { name: 'Làm bài được giao' })).toBeNull();
  expect(within(section).getByRole('link', { name: 'Tiếp tục bài đang dở' }).getAttribute('href')).toBe('/core-player/launch?session_id=s2');
});
