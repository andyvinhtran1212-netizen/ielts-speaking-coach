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

const aiApi = vi.hoisted(() => ({
  getAdminAiFailures1h: vi.fn(),
  getAdminAiUsage1h: vi.fn(),
}));

vi.mock('client-only', () => ({}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));
vi.mock('@/lib/admin-overview-api', () => overviewApi);
vi.mock('@/lib/admin-error-logs-api', () => errorLogsApi);
vi.mock('@/lib/admin-ai-api', () => aiApi);

import { AdminOverview } from '@/app/(authed-admin)/(overview)/admin/admin-overview';

function setupBaseMocks() {
  overviewApi.getAdminDashboardOverview.mockResolvedValue({
    total_users: 10,
    active_codes: 2,
    distinct_visitors: { count: 5, authenticated: 3, anonymous: 2, window_days: 30 },
    total_practices: 12,
    grading_minutes: 8,
    tokens_called: { count: 1000, window_days: 30 },
    attention: { errors_undismissed: 0, writing_pending: 0 },
    computed_at: '2026-12-21T10:00:00Z',
  });
  overviewApi.getAdminDashboardTrends.mockResolvedValue({ series: {} });
  overviewApi.getAdminContentOverview.mockResolvedValue({
    students: { total: 10, active_7d: 2, active_30d: 5, by_cohort: [] },
    skills: {},
    errors: { undismissed: 0, last_24h: 0, last_7d: 0 },
    access_codes: { active: 0, by_type: {} },
    recent_activity: [],
    generated_at: '2026-12-21T10:00:00Z',
  });
  errorLogsApi.getAdminErrorLogStats.mockResolvedValue({
    backend_5xx_24h: { routes_affected: 0, severity: 'none', top_routes: [], truncated: false, lookup_failed: false },
  });
}

describe('AdminOverview — "Máy chấm 1 giờ qua" card (#156 AI-ERROR-RATE-ALERT-1)', () => {
  beforeEach(() => {
    setupBaseMocks();
    aiApi.getAdminAiFailures1h.mockReset();
    aiApi.getAdminAiUsage1h.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows green ok status with optional call count context', async () => {
    aiApi.getAdminAiFailures1h.mockResolvedValue({ store_status: 'ok', by_provider_feature: [] });
    aiApi.getAdminAiUsage1h.mockResolvedValue({ totals: { calls: 15 } });

    render(<AdminOverview />);
    const card = await screen.findByTestId('attn-ai-grader-1h');
    await waitFor(() => expect(card.getAttribute('data-severity')).toBe('ok'));
    expect(card.getAttribute('href')).toBe('/admin/ai-models');
    expect(within(card).getByText('Ổn')).toBeTruthy();
    expect(within(card).getByText(/Máy chấm ổn trong 1 giờ qua · 15 lần gọi/)).toBeTruthy();
  });

  it('shows yellow warning on 3 fallbacks and red danger on 2 finals in the same feature', async () => {
    aiApi.getAdminAiFailures1h.mockResolvedValueOnce({
      store_status: 'ok',
      by_provider_feature: [
        { provider: 'anthropic', feature: 'speaking_grading', retry: 0, fallback: 2, final: 0 },
        { provider: 'gemini', feature: 'speaking_grading', retry: 0, fallback: 1, final: 0 },
      ],
    });
    aiApi.getAdminAiUsage1h.mockRejectedValueOnce(new Error('usage down'));

    render(<AdminOverview />);
    const yellowCard = await screen.findByTestId('attn-ai-grader-1h');
    await waitFor(() => expect(yellowCard.getAttribute('data-severity')).toBe('warning'));
    expect(within(yellowCard).getByText('3')).toBeTruthy();
    expect(within(yellowCard).getByText(/Speaking: 3 lần phải chuyển máy chấm trong 1 giờ qua/)).toBeTruthy();

    cleanup();
    aiApi.getAdminAiFailures1h.mockResolvedValueOnce({
      store_status: 'ok',
      by_provider_feature: [
        { provider: 'anthropic', feature: 'speaking_grading', retry: 0, fallback: 3, final: 2 },
      ],
    });
    aiApi.getAdminAiUsage1h.mockResolvedValueOnce({ totals: { calls: 9 } });

    render(<AdminOverview />);
    const redCard = await screen.findByTestId('attn-ai-grader-1h');
    await waitFor(() => expect(redCard.getAttribute('data-severity')).toBe('danger'));
    expect(within(redCard).getByText('2')).toBeTruthy();
    expect(within(redCard).getByText(/Speaking: 2 bài hỏng hẳn trong 1 giờ qua · 9 lần gọi/)).toBeTruthy();
  });

  it('shows warning icon and never "ổn" when failures request fails or store_status is not ok', async () => {
    aiApi.getAdminAiFailures1h.mockRejectedValueOnce(new Error('network error'));
    aiApi.getAdminAiUsage1h.mockResolvedValueOnce({ totals: { calls: 5 } });

    render(<AdminOverview />);
    const errCard = await screen.findByTestId('attn-ai-grader-1h');
    await waitFor(() => expect(errCard.getAttribute('data-severity')).toBe('warning'));
    expect(errCard.className).toContain('is-lookup-failed');
    expect(within(errCard).getByText('⚠')).toBeTruthy();
    expect(errCard.textContent).not.toMatch(/ổn/i);

    cleanup();
    aiApi.getAdminAiFailures1h.mockResolvedValueOnce({ store_status: 'not_migrated', by_provider_feature: [] });
    aiApi.getAdminAiUsage1h.mockResolvedValueOnce({ totals: { calls: 0 } });

    render(<AdminOverview />);
    const notMigCard = await screen.findByTestId('attn-ai-grader-1h');
    await waitFor(() => expect(notMigCard.getAttribute('data-severity')).toBe('warning'));
    expect(within(notMigCard).getByText('⚠')).toBeTruthy();
    expect(notMigCard.textContent).not.toMatch(/ổn/i);
  });
});
