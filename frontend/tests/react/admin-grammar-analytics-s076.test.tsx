import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  search: 'days=7',
  replace: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.com', role: 'admin' }),
}));

import { AdminGrammarAnalytics } from '@/app/(authed-admin)/(grammar-analytics)/admin/grammar/analytics/admin-grammar-analytics';

const ANALYTICS_PAYLOAD = {
  days: 7,
  articles_total: 12,
  views_total: 42,
  active_view_records_recent: 8,
  saves_total: 5,
  zero_view_total: 1,
  top_viewed: [{ slug: 'past-perfect', title: 'Past Perfect', category: 'tenses', count: 42 }],
  top_saved: [{ slug: 'past-perfect', title: 'Past Perfect', category: 'tenses', count: 5 }],
  zero_view_slugs: [{ slug: 'modals', title: 'Modals', category: 'verbs', count: 0 }],
  analytics_status: { views: 'complete', recent_activity: 'complete', saves: 'complete' },
  recent_activity_basis: 'user_article_records_with_last_viewed_at_in_window',
};

beforeEach(() => {
  nav.search = 'days=7';
  nav.replace.mockReset();
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: { get: vi.fn(async () => ANALYTICS_PAYLOAD) },
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

it('labels the read-only activity window pill in Vietnamese ("Chỉ đọc") without "READ-ONLY"', async () => {
  const { container } = render(<AdminGrammarAnalytics />);
  expect(await screen.findByText('Modals')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Thống kê sử dụng', exact: true })).toBeTruthy();
  expect(screen.queryByText('Analytics snapshot')).toBeNull();

  const windowSection = screen.getByRole('region', { name: 'Cửa sổ hoạt động' });
  const scope = within(windowSection);
  const pill = scope.getByText('Chỉ đọc');
  expect(pill.className).toContain('adm-status-pill');
  expect(pill.className).toContain('is-readonly');
  expect(scope.queryByText('READ-ONLY')).toBeNull();
  expect(container.textContent).not.toContain('READ-ONLY');
});
