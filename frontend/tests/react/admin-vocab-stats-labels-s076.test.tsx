import { cleanup, render, screen } from '@testing-library/react';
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
import { metadata as statsMetadata } from '@/app/(authed-admin)/(vocab)/admin/vocab/stats/page';

beforeEach(() => {
  nav.search = 'days=30';
  nav.replace.mockReset();
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (url === '/admin/vocab/stats') {
          return { vocab_bank_total: 120, fp_reports_total: 4, fp_rate_percent: 3.3, users_with_vocab_enabled: 18 };
        }
        return {
          period_days: 30,
          computed_at: '2026-12-08T00:00:00Z',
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
        };
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

it('localizes metric tiles and section headings in Vietnamese while keeping flow-pinned anchors', async () => {
  const { container } = render(<AdminVocabStats />);
  expect(await screen.findByText('Báo lỗi sai')).toBeTruthy();

  expect(statsMetadata.title).toBe('Thống kê Từ vựng · Quản trị');
  expect(screen.getByRole('link', { name: '← Không gian Từ vựng' }).getAttribute('href')).toBe('/admin/vocab');
  expect(screen.getByRole('heading', { level: 1, name: 'Thống kê Từ vựng & Flashcards' })).toBeTruthy();
  expect(screen.getByText('Manual stacks')).toBeTruthy();
  expect(screen.getByText('Lifetime reviews')).toBeTruthy();
  expect(screen.getByText('Người dùng đã bật')).toBeTruthy();

  for (const label of [
    'Ngân hàng từ vựng',
    'Báo lỗi sai',
    'Số lượt học viên báo lỗi từ vựng',
    'Tỉ lệ báo lỗi',
    'Tài khoản đã bật tính năng từ vựng',
    'Hoạt động',
    'Số thẻ trong bộ tự tạo',
    'Người học đang hoạt động',
    'Sức khoẻ ôn tập SRS · 30 ngày',
    'Lượt đánh giá trong kỳ',
    'Độ dễ trung bình',
    'Đã nhớ trên 30 ngày',
    'Thẻ bị quên lại',
    'Mức độ gắn bó',
    'Lượt ôn TB / người · 7 ngày',
    'Người dùng hoạt động TB/ngày',
  ]) {
    expect(screen.getByText(label)).toBeTruthy();
  }

  const text = container.textContent || '';
  for (const forbidden of [
    'Vocab bank',
    'Vocab + Flashcards Stats',
    'Users enabled',
    'FP reports',
    'FP rate',
    'vocab_fp_reported',
    'feature_flags.vocab_enabled',
    'Cards in stacks',
    'Active users',
    'SRS health',
    'Ratings in period',
    'Average ease',
    'Mastered >30 days',
    'Cards with lapses',
    'Engagement',
    'Avg reviews / user · 7d',
    'Average DAU',
  ]) {
    expect(text).not.toContain(forbidden);
  }
  expect(screen.queryByRole('heading', { name: 'Activity' })).toBeNull();
});

it('says which numbers and word names could not be read instead of showing none (849)', async () => {
  const get = (window as any).api.get;
  (window as any).api.get = vi.fn(async (url: string) => {
    if (url === '/admin/vocab/stats') {
      return { vocab_bank_total: 120, fp_reports_total: null, fp_rate_percent: null, users_with_vocab_enabled: 18, failures: ['fp_reports_total'] };
    }
    const body = await get(url);
    body.stats.engagement.top_reviewed_words = [
      { headword: null, headword_lookup_failed: true, review_count: 9 },
      { headword: null, headword_lookup_failed: true, review_count: 7 },
    ];
    return body;
  });
  render(<AdminVocabStats />);
  expect(await screen.findAllByText('Chưa đọc được tên từ')).toHaveLength(2);
  expect(screen.queryByText('Chưa có lượt ôn trong khoảng thời gian này.')).toBeNull();
  expect(screen.getByText(/Số hiện dấu — là số chưa đọc được/)).toBeTruthy();
  expect(screen.getByText('120')).toBeTruthy();
});
