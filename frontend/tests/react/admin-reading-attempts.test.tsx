import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  params: new URLSearchParams(),
  replace: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => mocks.params,
  useRouter: () => ({ replace: mocks.replace }),
}));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-d192', email: 'admin@example.test', role: 'admin' }),
}));

import { AdminReadingAttempts } from '@/app/(authed-admin)/(reading-attempts)/admin/dashboard/reading-attempts/admin-reading-attempts';

function payloadFixture(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    data_status: 'complete',
    window_days: 30,
    window_start: '2026-07-13T08:00:00Z',
    snapshot_to: '2026-08-12T08:00:00Z',
    computed_at: '2026-08-12T08:00:05Z',
    totals: {
      submitted_all_time: 90,
      submitted_window: 13,
      auth_attempts: 9,
      anon_attempts: 4,
      auth_distinct_users: 7,
      anon_distinct_sources: 3,
      truncated: false,
    },
    band_distribution: [],
    skill_performance: [],
    time_stats: { avg_minutes: 9, median_minutes: 1.4, count: 10 },
    per_test: [],
    recent: [],
    malformed_count: 0,
    lookup_failures: [],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.params = new URLSearchParams();
  mocks.replace.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('D-192 ADMIN-READING-ATTEMPTS-COPY-1', () => {
  it('displays median as primary time stat and exact unbanded submission count when complete and band_distribution is empty', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { get: vi.fn(async () => payloadFixture()) },
    });

    render(<AdminReadingAttempts />);
    expect(await screen.findByText('Thời gian làm bài (trung vị)')).toBeTruthy();
    expect(screen.getByText('1.4 phút')).toBeTruthy();
    expect(screen.getByText('Trung bình 9 phút · 10 lượt có giờ')).toBeTruthy();

    expect(screen.getByText('Chưa có lượt nào có band')).toBeTruthy();
    expect(screen.getByText('13 lượt nộp trong cửa sổ này chưa có band')).toBeTruthy();
  });

  it('keeps old empty-band copy when complete and submitted_window is 0, and renders count-only time detail when avgMinutes is null', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => payloadFixture({
          totals: {
            submitted_all_time: 10,
            submitted_window: 0,
            auth_attempts: 0,
            anon_attempts: 0,
            auth_distinct_users: 0,
            anon_distinct_sources: 0,
            truncated: false,
          },
          time_stats: { avg_minutes: null, median_minutes: 4.5, count: 6 },
        })),
      },
    });

    render(<AdminReadingAttempts />);
    expect(await screen.findByText('4.5 phút')).toBeTruthy();
    expect(screen.getByText('6 lượt có giờ')).toBeTruthy();
    expect(screen.getByText('Chưa có phân bố band')).toBeTruthy();
    expect(screen.getByText('Không có lượt nộp hợp lệ trong cửa sổ này.')).toBeTruthy();
  });

  it('hides unverified count in Distribution on partial coverage and shows dash when median is null while keeping avgMinutes subtext', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => payloadFixture({
          data_status: 'partial',
          totals: {
            submitted_all_time: 90,
            submitted_window: 13,
            auth_attempts: 9,
            anon_attempts: 4,
            auth_distinct_users: 7,
            anon_distinct_sources: 3,
            truncated: true,
          },
        })),
      },
    });

    const partialView = render(<AdminReadingAttempts />);
    const partialMsg = await screen.findByText('Chưa có band trong phần dữ liệu đã đọc');
    expect(partialMsg).toBeTruthy();
    expect(partialMsg.textContent).not.toMatch(/\d/);
    expect(screen.getAllByText('Không kết luận từ dữ liệu thiếu').length).toBeGreaterThanOrEqual(1);
    partialView.unmount();

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => payloadFixture({
          time_stats: { avg_minutes: 9, median_minutes: null, count: 12 },
        })),
      },
    });
    render(<AdminReadingAttempts />);
    const cardLabel = await screen.findByText('Thời gian làm bài (trung vị)');
    const card = cardLabel.closest('article')!;
    expect(card.querySelector('strong')?.textContent).toBe('—');
    expect(card.querySelector('small')?.textContent).toBe('Trung bình 9 phút · 12 lượt có giờ');
  });
});
