import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getAdminDashboardOverview: vi.fn(),
  getAdminDashboardTrends: vi.fn(),
  getAdminContentOverview: vi.fn(),
}));

vi.mock('client-only', () => ({}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('') }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));
vi.mock('@/lib/admin-overview-api', () => api);

import { AdminOverview } from '@/app/(authed-admin)/(overview)/admin/admin-overview';

function makeOps(overrides: Record<string, unknown> = {}) {
  return {
    total_users: 120,
    activated_codes: 80,
    distinct_visitors: { count: 7, authenticated: 3, anonymous: 4, window_days: 30 },
    practices_completed: { count: 24, window_days: 30 },
    grading_minutes: { minutes: 45, window_days: 30 },
    tokens_called: { total: 12500, window_days: 30 },
    attention: { errors_undismissed: 2, writing_pending: 3 },
    computed_at: '2026-12-23T08:00:00Z',
    ...overrides,
  };
}

function makeTrends() {
  return {
    series: {
      visitors: [{ value: 2 }, { value: 3 }, { value: 5 }, { value: 7 }],
      practices: [{ value: 8 }, { value: 10 }, { value: 12 }, { value: 16 }],
      tokens: [{ value: 1000 }, { value: 1500 }, { value: 2500 }, { value: 4000 }],
    },
  };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  api.getAdminContentOverview.mockResolvedValue({
    students: { total: 10, active_7d: 5, active_30d: 8, by_cohort: [] },
    skills: {
      speaking: { sessions_total: 1, sessions_7d: 1, avg_band_7d: 6.5 },
      writing: { essays_total: 1, essays_7d: 1, feedback_pending: 0 },
      listening: { attempts_total: 1, attempts_7d: 1, content_count: 1, avg_score_7d: 0.8, dictation_total: 0, dictation_7d: 0 },
      reading: { attempts_total: 1, attempts_7d: 1, avg_score_7d: 0.8 },
      vocab: { words_total: 10, due_review_today: 2 },
      grammar: { articles_viewed_7d: 3 },
    },
    errors: { undismissed: 0, last_24h: 0, last_7d: 0 },
    access_codes: { active: 2, by_type: { mass: 2, direct: 0, staff: 0 } },
    recent_activity: [],
    generated_at: '2026-12-23T08:00:00Z',
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function findMetricCard(label: string) {
  const card = Array.from(document.querySelectorAll('.db-card')).find(
    (el) => el.querySelector('.db-card__label')?.textContent?.startsWith(label),
  );
  expect(card).toBeTruthy();
  return card as HTMLElement;
}

describe('AdminOverview behavioral contract (671 · TESTPOLICY-0057)', () => {
  it('renders sparkline SVG and delta slots on the three trend-having tiles', async () => {
    api.getAdminDashboardOverview.mockResolvedValue(makeOps());
    api.getAdminDashboardTrends.mockResolvedValue(makeTrends());

    render(<AdminOverview />);
    await waitFor(() => expect(screen.getByText('120')).toBeTruthy());

    for (const label of ['Người xem', 'Bài practice đã hoàn thành', 'Token đã gọi']) {
      const card = findMetricCard(label);
      expect(card.querySelector('.db-card__spark svg.av-spark')).not.toBeNull();
      expect(card.querySelector('.db-delta')).not.toBeNull();
      expect(card.querySelector('.db-delta')?.textContent).toContain('▲');
    }
  });

  it('renders total visitors and inline honestly-unit-labelled auth/anon split', async () => {
    api.getAdminDashboardOverview.mockResolvedValue(makeOps());
    api.getAdminDashboardTrends.mockResolvedValue(makeTrends());

    render(<AdminOverview />);
    await waitFor(() => expect(screen.getByText('120')).toBeTruthy());

    const card = findMetricCard('Người xem');
    expect(within(card).getByText('7')).toBeTruthy();
    const split = card.querySelector('.db-card__split');
    expect(split).not.toBeNull();
    expect(split?.textContent).toContain('3 đăng nhập · 4 lượt ẩn danh');
  });

  it('shows shimmer loading class, aria-busy, and disables refresh while fetching', async () => {
    const opsDeferred = makeDeferred<unknown>();
    const trendsDeferred = makeDeferred<unknown>();
    api.getAdminDashboardOverview.mockReturnValue(opsDeferred.promise);
    api.getAdminDashboardTrends.mockReturnValue(trendsDeferred.promise);

    render(<AdminOverview />);
    const refreshBtn = document.querySelector('.db-refresh') as HTMLButtonElement;
    expect(refreshBtn).not.toBeNull();
    expect(refreshBtn.disabled).toBe(true);

    const loadingCards = document.querySelectorAll('.db-card.is-loading');
    expect(loadingCards.length).toBeGreaterThanOrEqual(3);
    expect(loadingCards[0].getAttribute('aria-busy')).toBe('true');

    opsDeferred.resolve(makeOps());
    trendsDeferred.resolve(makeTrends());
    await waitFor(() => {
      expect(refreshBtn.disabled).toBe(false);
      expect(document.querySelectorAll('.db-card.is-loading').length).toBe(0);
    });
  });

  it('persists overview load error banner until the next load clears it', async () => {
    api.getAdminDashboardOverview
      .mockRejectedValueOnce(new Error('Máy chủ bận'))
      .mockResolvedValueOnce(makeOps());
    api.getAdminDashboardTrends.mockResolvedValue(makeTrends());

    render(<AdminOverview />);
    const alert = await screen.findByRole('alert');
    expect(alert.classList.contains('db-banner')).toBe(true);
    expect(alert.textContent).toContain('Máy chủ bận');

    // Waiting without user action must not auto-dismiss the error banner.
    await new Promise((r) => setTimeout(r, 25));
    expect(screen.getByRole('alert').textContent).toContain('Máy chủ bận');

    fireEvent.click(document.querySelector('.db-refresh') as HTMLButtonElement);
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByText('120')).toBeTruthy();
    });
  });
});
