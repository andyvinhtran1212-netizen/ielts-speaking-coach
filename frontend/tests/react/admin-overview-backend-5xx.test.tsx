import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const overviewApi = vi.hoisted(() => ({
  getAdminDashboardOverview: vi.fn(),
  getAdminDashboardTrends: vi.fn(),
  getAdminContentOverview: vi.fn(),
}));

const errorLogsApi = vi.hoisted(() => ({
  getAdminErrorLogStats: vi.fn(),
}));

const navState = vi.hoisted(() => ({
  search: '',
  redirectCalls: [] as string[],
}));

vi.mock('client-only', () => ({}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(navState.search),
  redirect: (target: string) => {
    navState.redirectCalls.push(target);
    throw new Error(`NEXT_REDIRECT:${target}`);
  },
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: unknown }) => children,
  useAdminProfile: () => ({ id: 'admin-1' }),
}));
vi.mock('@/lib/admin-overview-api', () => overviewApi);
vi.mock('@/lib/admin-error-logs-api', () => errorLogsApi);
vi.mock('@/lib/admin-ai-api', () => ({
  getAdminAiFailures1h: vi.fn().mockResolvedValue({ store_status: 'ok', by_provider_feature: [] }),
  getAdminAiUsage1h: vi.fn().mockResolvedValue({ totals: { calls: 0 } }),
}));

import { AdminErrorLogs } from '@/app/(authed-admin)/(error-logs)/admin/error-logs/admin-error-logs';
import AdminErrorLogsPage from '@/app/(authed-admin)/(error-logs)/admin/error-logs/page';
import { AdminOverview } from '@/app/(authed-admin)/(overview)/admin/admin-overview';

function baseOpsPayload() {
  return {
    total_users: 100,
    active_codes: 40,
    distinct_visitors: { count: 50, authenticated: 30, anonymous: 20, window_days: 30 },
    total_practices: 200,
    grading_minutes: 60,
    tokens_called: { count: 12000, window_days: 30 },
    attention: { errors_undismissed: 4, writing_pending: 2 },
    computed_at: '2026-12-18T02:00:00Z',
  };
}

function baseContentPayload() {
  return {
    students: { total: 40, active_7d: 12, active_30d: 25, by_cohort: [] },
    skills: {
      speaking: { sessions_total: 0, sessions_7d: 0, avg_band_7d: null },
      writing: { essays_total: 10, essays_7d: 2, feedback_pending: 1 },
      listening: { attempts_total: 5, attempts_7d: 1, content_count: 5, avg_score_7d: 0.75, dictation_total: 0, dictation_7d: 0 },
      reading: { attempts_total: 8, attempts_7d: 2, avg_score_7d: 0.8 },
      vocab: { words_total: 100, due_review_today: 10 },
      grammar: { articles_viewed_7d: 6 },
    },
    errors: { undismissed: 4, last_24h: 3, last_7d: 5 },
    access_codes: { active: 7, by_type: { mass: 5, direct: 1, staff: 1 } },
    recent_activity: [],
    generated_at: '2026-12-18T02:00:00Z',
  };
}

describe('AdminOverview — "Lỗi máy chủ 24 giờ" card (BACKEND-5XX-BY-ROUTE-1)', () => {
  beforeEach(() => {
    navState.search = '';
    navState.redirectCalls = [];
    overviewApi.getAdminDashboardOverview.mockReset().mockResolvedValue(baseOpsPayload());
    overviewApi.getAdminDashboardTrends.mockReset().mockResolvedValue({
      series: { visitors: [1, 2], practices: [2, 3], tokens: [10, 20] },
    });
    overviewApi.getAdminContentOverview.mockReset().mockResolvedValue(baseContentPayload());
    errorLogsApi.getAdminErrorLogStats.mockReset();
  });

  afterEach(() => {
    cleanup();
    delete process.env.ADMIN_FRAME_V2;
  });

  it('renders second attention card with routes_affected, heaviest route subline, danger styling, and filtered href', async () => {
    errorLogsApi.getAdminErrorLogStats.mockResolvedValue({
      total: 50,
      undismissed: 4,
      last_24h: 30,
      last_7d: 45,
      backend_5xx_24h: {
        routes_affected: 2,
        severity: 'danger',
        truncated: false,
        lookup_failed: false,
        top_routes: [
          {
            url: '/reading/tests',
            error_code: 'cambridge_service_unavailable_timeout',
            status_code: 503,
            is_learner: true,
            rows: 140,
            minutes: 140,
            first_at: '2026-12-17T20:00:00Z',
            last_at: '2026-12-18T02:00:00Z',
          },
        ],
      },
    });

    render(<AdminOverview />);

    const card = await screen.findByTestId('attn-backend-5xx-24h');
    await waitFor(() => {
      expect(within(card).getByText('2')).toBeTruthy();
    });
    expect(within(card).getByText('Lỗi máy chủ 24 giờ')).toBeTruthy();
    expect(card.textContent).toContain('/reading/tests · 140 phút · 503 cambridge_service_unava…');
    expect(card.classList.contains('is-danger')).toBe(true);
    expect(card.getAttribute('href')).toBe('/admin/error-logs?source=backend&level=error');

    const attentionSection = screen.getByRole('region', { name: 'Cần chú ý' });
    const attentionLinks = within(attentionSection).getAllByRole('link');
    expect(attentionLinks).toHaveLength(4);
    expect(attentionLinks[1]).toBe(card);
  });

  it('applies warning styling for yellow threshold', async () => {
    errorLogsApi.getAdminErrorLogStats.mockResolvedValue({
      total: 10,
      undismissed: 1,
      last_24h: 4,
      last_7d: 10,
      backend_5xx_24h: {
        routes_affected: 1,
        severity: 'warning',
        truncated: false,
        lookup_failed: false,
        top_routes: [
          {
            url: '/admin/cohorts',
            error_code: 'unhandled',
            status_code: 500,
            is_learner: false,
            rows: 12,
            minutes: 10,
            first_at: '2026-12-18T01:00:00Z',
            last_at: '2026-12-18T01:10:00Z',
          },
        ],
      },
    });

    render(<AdminOverview />);

    const card = await screen.findByTestId('attn-backend-5xx-24h');
    await waitFor(() => {
      expect(card.classList.contains('is-warning')).toBe(true);
    });
    expect(card.classList.contains('is-danger')).toBe(false);
    expect(card.textContent).toContain('/admin/cohorts · 10 phút · 500 unhandled');
  });

  it('shows "Không đọc được" (never "0") when lookup_failed is true or stats fetch fails', async () => {
    errorLogsApi.getAdminErrorLogStats.mockResolvedValue({
      total: 10,
      undismissed: 2,
      last_24h: 1,
      last_7d: 5,
      backend_5xx_24h: {
        routes_affected: null,
        severity: 'none',
        top_routes: [],
        truncated: false,
        lookup_failed: true,
      },
    });

    const { unmount } = render(<AdminOverview />);
    const card = await screen.findByTestId('attn-backend-5xx-24h');
    await waitFor(() => {
      expect(within(card).getByText('Không đọc được')).toBeTruthy();
    });
    expect(card.querySelector('.db-attn-card__count')?.textContent).toBe('Không đọc được');
    expect(card.classList.contains('is-warning')).toBe(true);
    unmount();

    errorLogsApi.getAdminErrorLogStats.mockRejectedValue(new Error('network timeout'));
    render(<AdminOverview />);
    const rejectedCard = await screen.findByTestId('attn-backend-5xx-24h');
    await waitFor(() => {
      expect(rejectedCard.querySelector('.db-attn-card__count')?.textContent).toBe('Không đọc được');
    });
  });
});

describe('AdminErrorLogs — URL filter init & ADMIN_FRAME_V2 redirect', () => {
  const originalApi = (window as unknown as { api?: unknown }).api;

  beforeEach(() => {
    navState.search = '';
    navState.redirectCalls = [];
  });

  afterEach(() => {
    cleanup();
    (window as unknown as { api?: unknown }).api = originalApi;
    delete process.env.ADMIN_FRAME_V2;
  });

  it('initializes level and source filters from URL searchParams and ignores non-whitelisted values', async () => {
    const getMock = vi.fn(async (endpoint: string) => {
      if (endpoint === '/admin/error-logs/stats') {
        return { total: 2, undismissed: 1, last_24h: 1, last_7d: 2 };
      }
      if (endpoint === '/admin/error-logs/migration-stats') {
        return { window_days: 7, rows: [], scanned: 0, truncated: false };
      }
      return { items: [], limit: 50, offset: 0 };
    });
    (window as unknown as { api: unknown }).api = { get: getMock, post: vi.fn() };

    navState.search = 'source=backend&level=error';
    const { unmount } = render(<AdminErrorLogs />);

    await waitFor(() => {
      expect(getMock).toHaveBeenCalledWith(
        '/admin/error-logs?limit=50&offset=0&dismissed=false&level=error&source=backend',
      );
    });
    expect((screen.getByLabelText('Mức độ') as HTMLSelectElement).value).toBe('error');
    expect((screen.getByLabelText('Nguồn') as HTMLSelectElement).value).toBe('backend');
    expect((screen.getByLabelText('Trạng thái') as HTMLSelectElement).value).toBe('false');
    unmount();

    getMock.mockClear();
    navState.search = 'source=unknown_src&level=critical&dismissed=true';
    render(<AdminErrorLogs />);

    await waitFor(() => {
      expect(getMock).toHaveBeenCalledWith('/admin/error-logs?limit=50&offset=0&dismissed=false');
    });
    expect((screen.getByLabelText('Mức độ') as HTMLSelectElement).value).toBe('');
    expect((screen.getByLabelText('Nguồn') as HTMLSelectElement).value).toBe('');
  });

  it('only redirects under ADMIN_FRAME_V2=1 and preserves source=errors while keeping level', async () => {
    delete process.env.ADMIN_FRAME_V2;
    const element = await AdminErrorLogsPage({
      searchParams: Promise.resolve({ source: 'backend', level: 'error' }),
    });
    expect(navState.redirectCalls).toEqual([]);
    expect(element.props.active).toBe('error-logs');

    process.env.ADMIN_FRAME_V2 = '1';

    await expect(
      AdminErrorLogsPage({
        searchParams: Promise.resolve({ source: 'backend', level: 'error' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/incidents?source=errors&origin=backend&level=error');

    await expect(
      AdminErrorLogsPage({
        searchParams: Promise.resolve({ source: 'invalid', level: 'invalid' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/incidents?source=errors');

    expect(navState.redirectCalls).toEqual([
      '/admin/incidents?source=errors&origin=backend&level=error',
      '/admin/incidents?source=errors',
    ]);
  });

  it('renders localized undismissed error card subtitle without error_logs jargon (#137)', async () => {
    render(<AdminOverview />);
    expect(await screen.findByText('lỗi hệ thống chưa xem')).toBeTruthy();
    expect(screen.queryByText('error_logs chưa dismiss')).toBeNull();
  });
});
