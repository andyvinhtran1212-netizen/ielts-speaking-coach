import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  searchParams: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace, refresh: vi.fn() }),
  useSearchParams: () => nav.searchParams,
}));

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

import { AdminListeningAttempts } from '@/app/(authed-admin-listening)/admin/listening/attempts/admin-listening-attempts';

afterEach(() => {
  cleanup();
  nav.push.mockReset();
  nav.replace.mockReset();
  nav.searchParams = new URLSearchParams();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const baseRow = {
  id: 'attempt-1',
  status: 'submitted',
  scoring_policy: 'diagnostic',
  score: 8,
  total_questions: 10,
  accuracy: 0.8,
  duration_seconds: 750,
  started_at: '2026-08-14T00:00:00Z',
  submitted_at: '2026-08-14T00:12:30Z',
  created_at: '2026-08-14T00:00:00Z',
  user: { id: 'user-1', email: 'learner@example.com', display_name: 'Học viên A' },
  test: { id: 'test-1', test_id: 'ILR-LIS-001', title: 'Test 1', test_type: 'full' },
};

const detailPayload = {
  ...baseRow,
  grading_details: [{ q_num: 1, correct: true, user_answer: 'A', expected: 'A', trap_caught: true }],
  trap_analytics: { trap_mechanism: { caught: 1, missed: 0 } },
  band_estimate: 7,
  association_lookup_failed: false,
  association_lookup_failures: [],
};

const installApi = (rows: unknown[], detailLoader?: () => Promise<unknown>) => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (url.startsWith('/admin/listening/attempts/')) {
          return detailLoader ? detailLoader() : detailPayload;
        }
        return {
          items: rows,
          total: rows.length,
          limit: 50,
          offset: 0,
          association_lookup_failed: false,
          association_lookup_failures: [],
        };
      }),
    },
  });
};

describe('K-D52-S076 AdminListeningAttempts Vietnamese labels', () => {
  it('renders localized hero, action link, filter placeholder and detail Trap labels while keeping pinned controls', async () => {
    nav.searchParams = new URLSearchParams('attempt=attempt-1');
    installApi([baseRow]);

    const { container } = render(<AdminListeningAttempts />);

    expect(await screen.findByRole('heading', { name: 'Chi tiết lượt làm bài' })).toBeTruthy();
    const questionTable = await screen.findByRole('region', { name: 'Đáp án từng câu' });

    expect(screen.getByRole('heading', { name: 'Lượt làm bài Listening' })).toBeTruthy();
    expect(screen.getByText('Listening · Bằng chứng học viên')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Báo cáo chép chính tả' }).getAttribute('href')).toBe('/admin/listening/dictation');
    expect(screen.getByRole('searchbox', { name: 'Bài Listening' }).getAttribute('placeholder')).toBe('Mã bài hoặc tiêu đề');

    expect(screen.getByText('Bằng chứng từng câu')).toBeTruthy();
    expect(screen.getAllByText('Bẫy').length).toBe(2);
    expect(within(questionTable).getByRole('columnheader', { name: 'Bẫy' })).toBeTruthy();
    expect(container.querySelector('td[data-label="Bẫy"]')).toBeTruthy();

    // Pinned controls and labels remain intact
    expect(screen.getByRole('link', { name: 'Kho test' }).getAttribute('href')).toBe('/admin/listening/tests');
    expect(screen.getByRole('button', { name: 'Áp dụng' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xem từng câu' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Đóng' })).toBeTruthy();
    expect(screen.getByText('1 tránh · 0 dính')).toBeTruthy();
    expect(screen.getByText('Tránh được')).toBeTruthy();

    for (const replaced of [
      'Listening · Learner evidence',
      'Báo cáo dictation',
      'Test ID hoặc tiêu đề',
      'Per-question evidence',
      'Trap',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('renders localized empty-filter hint and detail loading state', async () => {
    nav.searchParams = new URLSearchParams('attempt=attempt-1');
    installApi([], () => new Promise(() => {}));

    render(<AdminListeningAttempts />);

    expect(await screen.findByText('Không có lượt làm bài phù hợp')).toBeTruthy();
    expect(screen.getByText('Thử bỏ bớt bộ lọc hoặc kiểm tra lại mã bài.')).toBeTruthy();
    expect(screen.getByText('Đang đọc chi tiết lượt làm bài…')).toBeTruthy();

    expect(screen.queryByText('Thử bỏ bớt bộ lọc hoặc kiểm tra lại Test ID.')).toBeNull();
    expect(screen.queryByText('Đang đọc chi tiết attempt…')).toBeNull();
  });
});
