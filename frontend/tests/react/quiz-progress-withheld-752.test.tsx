// `/quiz/progress` withheld state (752): show "Chờ giáo viên công bố", never "/20", "null/20", or "0".
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
const nav = vi.hoisted(() => ({ params: new URLSearchParams('skill_area=course') }));
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-752' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { QuizProgressBehavior } from '@/app/(authed-quiz-progress)/quiz/progress/quiz-progress-behavior';
import { QuizProgressV2 } from '@/app/(authed-quiz-progress)/quiz/progress/quiz-progress-v2';

const WITHHELD_PROGRESS = {
  totals: { sessions: 1, time_sec: 300, words_mastered: 0, avg_accuracy: null },
  banks: [
    {
      bank_id: 'b-withheld',
      code: 'C1',
      title: 'Midterm Course Test',
      skill_area: 'course',
      words_count: 20,
      mastered: null,
      in_progress: null,
      withheld_until_released: true,
    },
  ],
  recent_sessions: [
    {
      code: 'C1',
      accuracy: null,
      words_mastered: null,
      withheld_until_released: true,
      duration_sec: 300,
      ended_at: '2026-12-24T09:00:00Z',
      ended_by: 'completed',
    },
  ],
};

function serveWithheld() {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) =>
        path.includes('/mistakes') ? { items: [] } : WITHHELD_PROGRESS,
      ),
    },
  });
}

beforeEach(() => {
  nav.params = new URLSearchParams('skill_area=course');
  serveWithheld();
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
});

it('QuizProgressBehavior shows "Chờ giáo viên công bố" instead of /20, null/20, or 0', async () => {
  const { container } = render(<QuizProgressBehavior />);
  const bankMatches = await screen.findAllByText('Midterm Course Test');
  const bankRow = bankMatches.map((el) => el.closest('.pg-bank')).find(Boolean) as HTMLElement;
  expect(bankRow.textContent).toContain('Chờ giáo viên công bố');
  expect(bankRow.textContent).not.toContain('/20');
  expect(bankRow.textContent).not.toContain('null');
  expect(bankRow.querySelector('[role="progressbar"]')).toBeNull();

  const row = container.querySelector('.pg-sess tbody tr') as HTMLElement;
  expect(row.textContent).toContain('Chờ giáo viên công bố');
  expect(within(row).getByText('—')).toBeTruthy();
  expect(row.textContent).not.toContain('0%');
});

it('QuizProgressV2 shows "Chờ giáo viên công bố" instead of /20, null/20, or Đã nắm 0 / Đã thuộc 0', async () => {
  render(<QuizProgressV2 />);
  const overview = await screen.findByRole('region', { name: 'Tổng quan' });
  expect(overview.textContent).toContain('Midterm Course Test');
  expect(overview.textContent).toContain('Chờ giáo viên công bố');
  expect(overview.textContent).not.toContain('/20');
  expect(overview.textContent).not.toContain('null');
  expect(within(overview).queryByRole('progressbar')).toBeNull();

  const sessions = screen.getByRole('region', { name: 'Phiên gần đây' });
  expect(sessions.textContent).toContain('Chờ giáo viên công bố');
  expect(sessions.textContent).not.toContain('Đã thuộc 0');
  expect(sessions.textContent).not.toContain('Đã nắm 0');
  expect(sessions.textContent).not.toContain('null');
});
