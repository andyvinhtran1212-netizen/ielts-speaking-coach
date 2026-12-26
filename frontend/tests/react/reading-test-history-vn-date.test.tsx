/**
 * LIS-ANALYTICS-VN-DATE-1 (backlog 365, Reading part): /reading/test "Lịch sử
 * bài làm" dates a submission on the Vietnam calendar day (dd/mm/yyyy); a
 * missing or unreadable date keeps the "ĐÃ NỘP" label.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-rd-date' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { ReadingTestBehavior } from '@/app/(authed-reading)/reading/test/reading-test-behavior';

beforeEach(() => {
  window.history.replaceState(null, '', '/reading/test');
  Object.assign(window, { api: { getWith: vi.fn(async (path: string) => {
    if (path.startsWith('/api/reading/test')) return { total: 0, items: [] };
    if (path.startsWith('/api/student/skill-hub')) {
      return {
        skill: 'reading',
        resume: [],
        degraded: [],
        history: [
          // 23:30 UTC on 18/12 is 06:30 on 19/12 in Vietnam.
          { title: 'Late night test', kind: 'Bài đã nộp', submitted_at: '2026-12-18T23:30:00Z', href: '/reading/review?attempt_id=r1' },
          { title: 'No date test', kind: 'Bài đã nộp', submitted_at: null, href: '/reading/review?attempt_id=r2' },
          { title: 'Bad date test', kind: 'Bài đã nộp', submitted_at: 'not-a-date', href: '/reading/review?attempt_id=r3' },
        ],
      };
    }
    return {};
  }) } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  window.history.replaceState(null, '', '/');
});

describe('LIS-ANALYTICS-VN-DATE-1 — Reading history', () => {
  it('shows the Vietnam day, and "ĐÃ NỘP" when the date is missing or unreadable', async () => {
    const { container } = render(<ReadingTestBehavior />);
    await screen.findByText('Late night test');
    const codes = Array.from(container.querySelectorAll('#recent-attempts .rv-card__top .rv-card__code')).map((node) => node.textContent);
    expect(codes).toEqual(['19/12/2026', 'ĐÃ NỘP', 'ĐÃ NỘP']);
    expect(container.textContent).not.toContain('2026-12-18');
  });
});
