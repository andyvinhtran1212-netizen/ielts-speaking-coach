import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  search: 'days=30',
  replace: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.com', role: 'admin' }),
}));

import { AdminVocabStats } from '@/app/(authed-admin)/(vocab)/admin/vocab/stats/admin-vocab-stats';

function installApi(flashcardsPayload: unknown) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (url === '/admin/vocab/stats') {
          return { vocab_bank_total: 120, fp_reports_total: 4, fp_rate_percent: 3.3, users_with_vocab_enabled: 18 };
        }
        if (url === '/admin/cohorts?is_active=true') {
          return { cohorts: [] };
        }
        return flashcardsPayload;
      }),
    },
  });
}

beforeEach(() => {
  nav.search = 'days=30';
  nav.replace.mockReset();
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

it('places the three all-time tiles under Hoạt động instead of the N-day SRS section', async () => {
  installApi({
    period_days: 30,
    computed_at: '2026-12-22T00:00:00Z',
    partial: [],
    stats: {
      activity: { total_manual_stacks: 5, total_cards_in_manual_stacks: 42, total_active_users: 11, total_reviews_all_time: 230 },
      srs_health: {
        rating_total_count: 55,
        avg_ease_factor: 2.5,
        cards_mastered_30plus_days: 14,
        cards_with_lapses: 3,
        rating_distribution_percent: { again: 5, hard: 15, good: 50, easy: 30 },
      },
      engagement: { avg_reviews_per_user_last_7_days: 6, avg_dau_last_30_days: 4, top_reviewed_words: [] },
      timeseries: [],
    },
  });

  render(<AdminVocabStats />);
  const activitySection = await screen.findByRole('region', { name: 'Hoạt động' });
  const srsSection = screen.getByRole('region', { name: 'Sức khoẻ ôn tập SRS · 30 ngày' });

  for (const label of ['Độ dễ trung bình', 'Đã nhớ trên 30 ngày', 'Thẻ bị quên lại']) {
    expect(within(activitySection).getByText(label)).toBeTruthy();
    expect(within(srsSection).queryByText(label)).toBeNull();
  }
  expect(within(srsSection).getByText('Lượt đánh giá trong kỳ')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('shows warning banner and dashes only for reviews fields when partial includes reviews', async () => {
  installApi({
    period_days: 30,
    computed_at: '2026-12-22T00:00:00Z',
    partial: ['reviews'],
    stats: {
      activity: { total_manual_stacks: 5, total_cards_in_manual_stacks: 42, total_active_users: null, total_reviews_all_time: null },
      srs_health: {
        rating_total_count: 55,
        avg_ease_factor: null,
        cards_mastered_30plus_days: null,
        cards_with_lapses: null,
        rating_distribution_percent: { again: 5, hard: 15, good: 50, easy: 30 },
      },
      engagement: { avg_reviews_per_user_last_7_days: 6, avg_dau_last_30_days: 4, top_reviewed_words: [] },
      timeseries: [],
    },
  });

  render(<AdminVocabStats />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('trạng thái SRS');

  const activitySection = screen.getByRole('region', { name: 'Hoạt động' });
  expect(within(activitySection).getByText('5')).toBeTruthy();
  expect(within(activitySection).getByText('42')).toBeTruthy();
  expect(within(activitySection).getAllByText('—')).toHaveLength(5);

  const srsSection = screen.getByRole('region', { name: 'Sức khoẻ ôn tập SRS · 30 ngày' });
  expect(within(srsSection).getByText('55')).toBeTruthy();
});

it('renders dash fallback copy when review_log is partial', async () => {
  installApi({
    period_days: 30,
    computed_at: '2026-12-22T00:00:00Z',
    partial: ['review_log'],
    stats: {
      activity: { total_manual_stacks: 5, total_cards_in_manual_stacks: 42, total_active_users: 11, total_reviews_all_time: 230 },
      srs_health: {
        rating_total_count: null,
        avg_ease_factor: 2.5,
        cards_mastered_30plus_days: 14,
        cards_with_lapses: 3,
        rating_distribution_percent: null,
      },
      engagement: { avg_reviews_per_user_last_7_days: null, avg_dau_last_30_days: null, top_reviewed_words: null },
      timeseries: null,
    },
  });

  render(<AdminVocabStats />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('lịch sử ôn tập');
  expect(screen.getByText('Không tải được phân bổ rating (—).')).toBeTruthy();
  expect(screen.getByText('Không tải được danh sách từ (—).')).toBeTruthy();
  const activitySection = screen.getByRole('region', { name: 'Hoạt động' });
  expect(within(activitySection).getByText('230')).toBeTruthy();
});
