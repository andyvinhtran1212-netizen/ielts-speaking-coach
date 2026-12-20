import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-ra-1', email: 'admin@local', role: 'admin' }),
}));

import { AdminReadingAttempts } from '@/app/(authed-admin)/(reading-attempts)/admin/dashboard/reading-attempts/admin-reading-attempts';

function payload(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    data_status: 'complete',
    window_days: 30,
    window_start: '2026-07-13T08:00:00Z',
    snapshot_to: '2026-08-12T08:00:00Z',
    computed_at: '2026-08-12T08:00:05Z',
    totals: {
      submitted_all_time: 90,
      submitted_window: 12,
      auth_attempts: 8,
      anon_attempts: 4,
      auth_distinct_users: 6,
      anon_distinct_sources: 3,
      truncated: false,
    },
    band_distribution: [{ band: 6.5, count: 4 }],
    skill_performance: [{ skill_tag: 'inference', correct: 3, total: 8, accuracy: 0.375 }],
    time_stats: { avg_minutes: 48.2, median_minutes: 49, count: 10 },
    per_test: [{ test_id: 'T1', title: 'Reading Test 1', attempts: 12, auth: 8, anon: 4, avg_band: 6.5 }],
    recent: [{ submitted_at: '2026-08-12T07:00:00Z', test_title: 'Reading Test 1', who: 'learner@example.com', is_anonymous: false, band: 6.5, time_minutes: 48 }],
    malformed_count: 0,
    lookup_failures: [],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S076-READING-ATTEMPTS-LABELS — localized AdminReadingAttempts copy', () => {
  it('renders localized subtitle, toolbar timestamp, and recent panel subtitle', async () => {
    let resolveRead!: (value: unknown) => void;
    const get = vi.fn(() => new Promise((resolve) => { resolveRead = resolve; }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminReadingAttempts />);

    expect(screen.getByText('Theo dõi lượt nộp, nguồn truy cập, phân bố band và các kỹ năng cần hỗ trợ — trên cùng một mốc dữ liệu UTC.')).toBeTruthy();
    expect(screen.getByText('Đang chờ mốc dữ liệu')).toBeTruthy();
    expect(screen.queryByText('Đang chờ snapshot dữ liệu')).toBeNull();

    resolveRead(payload());

    expect(await screen.findByText(/^Mốc dữ liệu /)).toBeTruthy();
    expect(screen.getByText('Tối đa 20 lượt trong mốc dữ liệu này')).toBeTruthy();
    expect(screen.queryByText(/snapshot UTC|trong snapshot|^Snapshot /)).toBeNull();
  });

  it('localizes partial skill-ranking prompt while keeping pinned snapshot banners intact', async () => {
    const get = vi.fn()
      .mockResolvedValueOnce(payload({
        data_status: 'partial',
        totals: {
          submitted_all_time: 90,
          submitted_window: 12,
          auth_attempts: 8,
          anon_attempts: 4,
          auth_distinct_users: 6,
          anon_distinct_sources: 3,
          truncated: true,
        },
      }))
      .mockRejectedValueOnce(new Error('503'));
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminReadingAttempts />);

    expect(await screen.findByText('Thu hẹp cửa sổ để nhận dữ liệu đầy đủ.')).toBeTruthy();
    expect(screen.getByText('Snapshot chưa đầy đủ.')).toBeTruthy();
    expect(screen.queryByText(/nhận một snapshot đầy đủ/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(await screen.findByText('Không thể làm mới — đang giữ snapshot trước đó.')).toBeTruthy();
  });
});
