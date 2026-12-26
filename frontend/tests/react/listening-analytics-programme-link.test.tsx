/**
 * LIS-ANALYTICS-PROGRAMME-LINK-1 (D-444): in "Hoạt động gần đây" a submitted
 * programme (report_only) attempt links to its self-review result page; one
 * in progress or abandoned stays plain text; an ordinary submitted attempt
 * keeps the review page. The link says which page it opens.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ListeningAnalyticsBehavior } from '@/app/(authed-listening)/listening/analytics/listening-analytics-behavior';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-programme-link' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

beforeEach(() => {
  Object.assign(window, { api: { getWith: vi.fn(async () => ({
    total_attempts: 4, weakest_mode: null, by_mode: {}, by_day: [], report_only: {},
    recent_attempts: [
      { id: 'prog-done', title: 'Day 3 lesson', type: 'programme', scoring_policy: 'report_only', status: 'submitted', created_at: '2026-12-20T03:00:00Z' },
      { id: 'prog-open', title: 'Day 4 lesson', type: 'programme', scoring_policy: 'report_only', status: 'in_progress', created_at: '2026-12-20T04:00:00Z' },
      { id: 'prog-left', title: 'Day 5 lesson', type: 'programme', scoring_policy: 'report_only', status: 'abandoned', created_at: '2026-12-20T05:00:00Z' },
      { id: 'mini-done', title: 'Mini test', type: 'mini', status: 'submitted', accuracy: 0.5, created_at: '2026-12-20T06:00:00Z' },
    ],
  })) } });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('links a submitted programme attempt to its self-review result', async () => {
  render(<ListeningAnalyticsBehavior />);
  const link = await screen.findByRole('link', { name: 'Xem phần tự đối chiếu: Day 3 lesson' });
  expect(link.getAttribute('href')).toBe('/listening/programmes/result/prog-done');
});

it('leaves an in-progress programme attempt as plain text', async () => {
  render(<ListeningAnalyticsBehavior />);
  const title = await screen.findByText('Day 4 lesson');
  expect(title.closest('a')).toBeNull();
});

it('leaves an abandoned programme attempt as plain text', async () => {
  render(<ListeningAnalyticsBehavior />);
  const title = await screen.findByText('Day 5 lesson');
  expect(title.closest('a')).toBeNull();
});

it('keeps an ordinary submitted attempt on the review page', async () => {
  render(<ListeningAnalyticsBehavior />);
  const link = await screen.findByRole('link', { name: 'Xem chữa bài: Mini test' });
  expect(link.getAttribute('href')).toBe('/listening/review?attempt_id=mini-done');
  expect(screen.getAllByRole('link').filter((a) => a.getAttribute('href')?.startsWith('/listening/programmes/result/'))).toHaveLength(1);
});
