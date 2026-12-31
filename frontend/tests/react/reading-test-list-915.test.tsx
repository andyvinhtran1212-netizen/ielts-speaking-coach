import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/reading/test',
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-915', email: 'a@example.test' } }),
}));

import { ReadingFullTestsV2, ReadingMiniTestsV2 } from '@/components/learner/practice-list/reading-test-list-v2';

let replies: Record<string, unknown>;

beforeEach(() => {
  replies = {
    '/api/student/skill-hub': { resume: [], history: [] },
    '/api/reading/test': {
      total: 3,
      attempts_lookup_failed: false,
      items: [
        {
          id: 't1', test_id: 'RT-1', title: 'Done With Review', module: 'academic',
          passage_count: 3, total_questions: 40, time_limit_minutes: 60,
          user_best_score: 34, user_best_total: 40, user_attempt_count: 2, user_submitted_attempt_count: 2,
          user_has_resumable_attempt: false, user_latest_attempt_id: 'att-ok',
        },
        {
          id: 't2', test_id: 'RT-2', title: 'Done Capture Blocked', module: 'academic',
          passage_count: 3, total_questions: 40, time_limit_minutes: 60,
          user_best_score: 31, user_best_total: 40, user_attempt_count: 1, user_submitted_attempt_count: 1,
          user_has_resumable_attempt: false, user_latest_attempt_id: null,
        },
        {
          id: 't3', test_id: 'RT-3', title: 'Unstarted Test', module: 'academic',
          passage_count: 3, total_questions: 40, time_limit_minutes: 60,
          user_best_score: null, user_attempt_count: 0, user_submitted_attempt_count: 0,
          user_has_resumable_attempt: false, user_latest_attempt_id: null,
        },
      ],
    },
  };
  const getWith = vi.fn(async (path: string) => {
    const value = replies[path.split('?')[0]];
    if (value instanceof Error) throw value;
    return value ?? {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

it('D-1187 full tests: shows score, submitted count, review CTA, retry CTA, and hides review when blocked', async () => {
  render(<ReadingFullTestsV2 accountId="learner-915" />);
  const doneRow = (await screen.findByRole('link', { name: 'Done With Review' })).closest('[role="row"]') as HTMLElement;
  expect(doneRow.textContent).toContain('34/40 câu');
  expect(doneRow.textContent).toContain('đã nộp 2 lần');
  expect(within(doneRow).getByRole('link', { name: 'Làm lại: Done With Review' })).toBeTruthy();
  expect(within(doneRow).getByRole('link', { name: 'Xem chữa bài: Done With Review' }).getAttribute('href')).toBe('/reading/review?attempt_id=att-ok');

  const blockedRow = screen.getByRole('link', { name: 'Done Capture Blocked' }).closest('[role="row"]') as HTMLElement;
  expect(blockedRow.textContent).toContain('31/40 câu');
  expect(blockedRow.textContent).toContain('đã nộp 1 lần');
  expect(within(blockedRow).queryByRole('link', { name: /Xem chữa bài/ })).toBeNull();
  expect(within(blockedRow).getByRole('link', { name: 'Làm lại: Done Capture Blocked' })).toBeTruthy();

  const todoRow = screen.getByRole('link', { name: 'Unstarted Test' }).closest('[role="row"]') as HTMLElement;
  expect(todoRow.textContent).toContain('Chưa làm');
  expect(within(todoRow).getByRole('link', { name: 'Làm bài: Unstarted Test' })).toBeTruthy();
});

it('1324 full tests: uses user_best_total instead of current total_questions (45 or 20 questions still shows 35/40)', async () => {
  const reply = replies['/api/reading/test'] as { items: Array<Record<string, unknown>> };
  reply.items[0].total_questions = 45;
  reply.items[0].user_best_score = 35;
  reply.items[0].user_best_total = 40;
  reply.items[1].total_questions = 20;
  reply.items[1].user_best_score = 35;
  reply.items[1].user_best_total = 40;
  render(<ReadingFullTestsV2 accountId="learner-915" />);
  const largerRow = (await screen.findByRole('link', { name: 'Done With Review' })).closest('[role="row"]') as HTMLElement;
  expect(largerRow.textContent).toContain('35/40 câu');
  expect(largerRow.textContent).not.toContain('35/45');
  expect(largerRow.textContent).toContain('45 câu');

  // Intentionally updated from #3943 expectation ("35 câu"): with user_best_total=40,
  // shrinking the test to 20 questions still displays the attempt's own "35/40 câu".
  const smallerRow = screen.getByRole('link', { name: 'Done Capture Blocked' }).closest('[role="row"]') as HTMLElement;
  expect(smallerRow.textContent).toContain('35/40 câu');
  expect(smallerRow.textContent).not.toContain('35/20');
  expect(smallerRow.textContent).toContain('20 câu');
});

it('1324 full tests: missing user_best_total or score > user_best_total shows bare score without total_questions', async () => {
  const reply = replies['/api/reading/test'] as { items: Array<Record<string, unknown>> };
  reply.items[0].total_questions = 40;
  reply.items[0].user_best_score = 35;
  reply.items[0].user_best_total = null;
  reply.items[1].total_questions = 40;
  reply.items[1].user_best_score = 35;
  reply.items[1].user_best_total = 20;
  render(<ReadingFullTestsV2 accountId="learner-915" />);
  const nullTotalRow = (await screen.findByRole('link', { name: 'Done With Review' })).closest('[role="row"]') as HTMLElement;
  expect(nullTotalRow.textContent).toContain('35 câu');
  expect(nullTotalRow.textContent).not.toContain('35/40');

  const overTotalRow = screen.getByRole('link', { name: 'Done Capture Blocked' }).closest('[role="row"]') as HTMLElement;
  expect(overTotalRow.textContent).toContain('35 câu');
  expect(overTotalRow.textContent).not.toContain('35/20');
  expect(overTotalRow.textContent).not.toContain('35/40');
});

it('D-1187 full tests: dual failure shows ONE notice ("Chưa đọc được lịch sử làm bài") and hides "Chưa làm"', async () => {
  replies['/api/student/skill-hub'] = new Error('skill-hub 500');
  replies['/api/reading/test'] = {
    total: 1,
    attempts_lookup_failed: true,
    items: [
      {
        id: 't1', test_id: 'RT-1', title: 'Hidden History Test', module: 'academic',
        passage_count: 3, total_questions: 40, time_limit_minutes: 60,
        user_best_score: 99, user_attempt_count: 5, user_submitted_attempt_count: 5,
        user_has_resumable_attempt: false, user_latest_attempt_id: 'att-bad',
      },
    ],
  };

  render(<ReadingFullTestsV2 accountId="learner-915" />);
  const notices = await screen.findAllByText('Chưa đọc được lịch sử làm bài');
  expect(notices).toHaveLength(1);
  expect(screen.queryByText('Chưa tải được bài đang làm và lịch sử.')).toBeNull();
  expect(screen.queryByText(/Chưa làm/i)).toBeNull();
  expect(screen.queryByText(/99\/40/)).toBeNull();
  expect(screen.queryByRole('link', { name: 'Xem chữa bài' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Mở đề: Hidden History Test' })).toBeTruthy();
});

it('D-1187 mini tests: carries from=mini on both start/retry and review links', async () => {
  replies['/api/reading/test'] = {
    total: 2,
    attempts_lookup_failed: false,
    items: [
      {
        id: 'm1', test_id: 'ILR-RDG-LSN-L01', title: 'Mini Done', module: 'academic',
        passage_count: 1, total_questions: 13, time_limit_minutes: 20,
        user_best_score: 11, user_best_total: 13, user_attempt_count: 1, user_submitted_attempt_count: 1,
        user_has_resumable_attempt: false, user_latest_attempt_id: 'mini-att-1',
      },
      {
        id: 'm2', test_id: 'ILR-RDG-LSN-L02', title: 'Mini New', module: 'academic',
        passage_count: 1, total_questions: 13, time_limit_minutes: 20,
        user_best_score: null, user_attempt_count: 0, user_submitted_attempt_count: 0,
        user_has_resumable_attempt: false, user_latest_attempt_id: null,
      },
    ],
  };

  render(<ReadingMiniTestsV2 accountId="learner-915" />);
  const doneRow = (await screen.findByRole('link', { name: 'Mini Done' })).closest('[role="row"]') as HTMLElement;
  expect(doneRow.textContent).toContain('11/13 câu');
  expect(within(doneRow).getByRole('link', { name: 'Làm lại: Mini Done' }).getAttribute('href')).toContain('from=mini');
  expect(within(doneRow).getByRole('link', { name: 'Xem chữa bài: Mini Done' }).getAttribute('href')).toBe('/reading/review?attempt_id=mini-att-1&from=mini');

  const newRow = screen.getByRole('link', { name: 'Mini New' }).closest('[role="row"]') as HTMLElement;
  expect(within(newRow).getByRole('link', { name: 'Làm bài: Mini New' }).getAttribute('href')).toContain('from=mini');

  // Verify retry button on mini list when attempts_lookup_failed is true.
  cleanup();
  replies['/api/reading/test'] = {
    total: 1,
    attempts_lookup_failed: true,
    items: [
      { id: 'm1', test_id: 'ILR-RDG-LSN-L01', title: 'Mini Fail', module: 'academic', passage_count: 1, total_questions: 13, time_limit_minutes: 20 },
    ],
  };
  render(<ReadingMiniTestsV2 accountId="learner-915" />);
  expect(await screen.findByText('Chưa đọc được lịch sử làm bài')).toBeTruthy();
  expect(screen.queryByText(/Chưa làm/i)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
});
