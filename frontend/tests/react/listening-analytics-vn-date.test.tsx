/**
 * LIS-ANALYTICS-VN-DATE-1 (backlog 365): /listening/analytics shows Vietnamese
 * dates: dd/mm on the 14-day chart (label, title and accessible name) and
 * dd/mm/yyyy on the Vietnam calendar day in the recent-activity list.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningAnalyticsBehavior, vnDayMonth } from '@/app/(authed-listening)/listening/analytics/listening-analytics-behavior';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-vn-date' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

beforeEach(() => {
  Object.assign(window, { api: { getWith: vi.fn(async () => ({
    total_attempts: 3,
    weakest_mode: null,
    by_mode: {},
    by_day: [
      { date: '2026-12-07', count: 0, avg_score: null },
      { date: '2026-12-19', count: 3, avg_score: 0.75 },
      { date: '19/12', count: 1, avg_score: null },
    ],
    recent_attempts: [
      // 23:30 UTC on 18/12 is 06:30 on 19/12 in Vietnam.
      { id: 'a-1', title: 'Late night mini', type: 'mini', status: 'submitted', accuracy: 0.5, created_at: '2026-12-18T23:30:00Z' },
      { id: 'a-2', title: 'No date drill', type: 'drill', status: 'in_progress', created_at: null },
    ],
    report_only: {},
  })) } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('LIS-ANALYTICS-VN-DATE-1', () => {
  it('turns a yyyy-mm-dd day key into dd/mm and anything else into ""', () => {
    expect(vnDayMonth('2026-12-07')).toBe('07/12');
    expect(vnDayMonth('19/12')).toBe('');
    expect(vnDayMonth('2026-12-07T00:00:00Z')).toBe('');
    expect(vnDayMonth('')).toBe('');
  });

  it('labels the chart columns and their accessible names in dd/mm', async () => {
    const { container } = render(<ListeningAnalyticsBehavior />);
    expect(await screen.findByRole('img', { name: '19/12 — 3 lượt, TB 75%' })).toBeTruthy();
    expect(screen.getByRole('img', { name: '07/12 — 0 lượt' })).toBeTruthy();
    const labels = Array.from(container.querySelectorAll('#day-labels > div')).map((node) => node.textContent);
    expect(labels).toEqual(['07/12', '19/12', '']);
    expect(container.textContent).not.toContain('12-07');
  });

  it('dates recent attempts on the Vietnam calendar day, blank when missing', async () => {
    const { container } = render(<ListeningAnalyticsBehavior />);
    await screen.findByText('Late night mini');
    const dates = Array.from(container.querySelectorAll('.recent-date')).map((node) => node.textContent);
    expect(dates).toEqual(['19/12/2026', '']);
  });
});
