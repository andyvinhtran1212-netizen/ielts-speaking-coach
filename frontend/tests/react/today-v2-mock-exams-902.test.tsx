// Mục 902 (D-1174, STUDENT-TODAY-MOCK-EXAMS-1): Today mock-exams block rules.
import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { TodayV2 } from '@/app/(authed-home)/home/today-v2';
import { emptyDay, hasAssignedWork, normalizeToday, todayCount } from '@/lib/today-v2-model.mjs';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: ReactNode }) => <div data-testid="learner-frame">{children}</div>,
}));

const NOW = Date.parse('2026-12-25T08:00:00Z');

function payload(over: Record<string, unknown> = {}) {
  return {
    student: { name: 'Minh Anh' },
    next_lesson: null,
    completed_course: null,
    assigned: [],
    assigned_total_open: 0,
    assigned_due_soon: 0,
    assigned_due_later: 0,
    assigned_overdue_old: 0,
    resume: [],
    state: 'learning',
    banner: null,
    access: [],
    credits: null,
    orders_open: [],
    goal: null,
    new_results: [],
    new_results_cursor: null,
    repeat_error: null,
    trial_today_left: null,
    open_surveys: [],
    mock_exams: [],
    degraded: [],
    ...over,
  };
}

function mount(body: unknown) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => body),
      getWith: vi.fn(async () => body),
      post: vi.fn(async () => undefined),
    },
  });
  return render(<TodayV2 accountId="learner-902" />);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

it('shows "Thi tiếp" for in-progress sitting and "Mở kỳ thi" for open exam without adding to N', async () => {
  const body = payload({
    assigned_due_soon: 1,
    mock_exams: [
      { title: 'Kỳ thi đang làm', href: '/mock-exam?sitting=sit-1', state: 'open', closes_at: null, has_sitting_in_progress: true },
      { title: 'Kỳ thi mới mở', href: '/mock-exam?code=M2', state: 'open', closes_at: '2026-12-27T08:00:00Z', has_sitting_in_progress: false },
    ],
  });
  const model = normalizeToday(body)!;
  expect(todayCount(model)).toBe(1);

  mount(body);
  expect(await screen.findByRole('heading', { name: 'Chào Minh Anh. Hôm nay bạn có 1 việc.' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Thi tiếp' }).getAttribute('href')).toBe('/mock-exam?sitting=sit-1');
  expect(screen.getByRole('link', { name: 'Mở kỳ thi' }).getAttribute('href')).toBe('/mock-exam?code=M2');
});

it('still renders mock exams below the error notice when assigned is degraded', async () => {
  mount(payload({
    degraded: ['assigned'],
    mock_exams: [
      { title: 'Kỳ thi lớp 12', href: '/mock-exam?code=M3', state: 'open', closes_at: null, has_sitting_in_progress: false },
    ],
  }));
  expect(await screen.findByText('Kỳ thi lớp 12')).toBeTruthy();
  expect(screen.getByText('Bài được giao')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Mở kỳ thi' }).getAttribute('href')).toBe('/mock-exam?code=M3');
});

it('shows degraded mock_exams copy with /tests link and avoids empty-day state', async () => {
  const body = payload({ degraded: ['mock_exams'] });
  const model = normalizeToday(body)!;
  expect(hasAssignedWork(model)).toBe(true);
  expect(emptyDay(model)).toBe(false);

  mount(body);
  expect(await screen.findByText(/Chưa tải được kỳ thi đang mở\./)).toBeTruthy();
  const link = screen.getByRole('link', { name: 'Bạn xem ở trang Thi thử.' });
  expect(link.getAttribute('href')).toBe('/tests');
});
