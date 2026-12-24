import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getAdminDashboardOverview: vi.fn(),
  getAdminDashboardTrends: vi.fn(),
  getAdminContentOverview: vi.fn(),
}));

vi.mock('client-only', () => ({}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('pane=content') }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s079' }) }));
vi.mock('@/lib/admin-overview-api', () => api);
vi.mock('@/lib/admin-error-logs-api', () => ({
  getAdminErrorLogStats: vi.fn().mockResolvedValue({ backend_5xx_24h: { routes_affected: 0, severity: 'none', top_routes: [] } }),
}));
vi.mock('@/lib/admin-ai-api', () => ({
  getAdminAiFailures1h: vi.fn().mockResolvedValue({ store_status: 'ok', by_provider_feature: [] }),
  getAdminAiUsage1h: vi.fn().mockResolvedValue({ totals: { calls: 0 } }),
}));

import { AdminOverview } from '@/app/(authed-admin)/(overview)/admin/admin-overview';

beforeEach(() => {
  api.getAdminDashboardOverview.mockResolvedValue({});
  api.getAdminDashboardTrends.mockResolvedValue({ series: {} });
  api.getAdminContentOverview.mockResolvedValue({
    students: { total: 10, active_7d: 2, active_30d: 5, by_cohort: [] },
    skills: {},
    errors: { undismissed: 0, last_24h: 0, last_7d: 0 },
    access_codes: { active: 0, by_type: {} },
    recent_activity: [],
    generated_at: '2026-12-08T00:00:00Z',
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('K-D52-S079: /admin Truy cập + Hệ thống link labels', () => {
  it('renders clean labels without · LIVE traces on the 5 admin quick-access links', async () => {
    render(<AdminOverview />);

    const sectionHeading = await screen.findByRole('heading', { name: 'Truy cập + Hệ thống' });
    await waitFor(() => expect(api.getAdminContentOverview).toHaveBeenCalled());

    const quickRow = sectionHeading.parentElement!.querySelector('.placeholder-row') as HTMLElement;
    expect(quickRow).not.toBeNull();
    expect(quickRow.textContent).not.toContain('LIVE');

    const expectedLinks: Array<[string, string]> = [
      ['Học viên', '/admin/students'],
      ['Tất cả người dùng', '/admin/users'],
      ['Hệ thống', '/admin/system'],
      ['Reading — Lượt làm bài', '/admin/dashboard/reading-attempts'],
      ['Lớp & Học viên', '/admin/classes'],
      ['Hoạt động người dùng', '/admin/usage'],
      ['AI và mô hình', '/admin/ai-models'],
      ['Công cụ QA', '/admin/qa-tools'],
    ];

    const links = within(quickRow).getAllByRole('link');
    expect(links).toHaveLength(expectedLinks.length);
    for (const [label, href] of expectedLinks) {
      const link = within(quickRow).getByRole('link', { name: label });
      expect(link.getAttribute('href')).toBe(href);
    }
  });
});
