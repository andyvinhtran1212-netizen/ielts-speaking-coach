import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AdminFootTraffic } from '@/app/(authed-admin)/(foot-traffic)/admin/foot-traffic/admin-foot-traffic';

const params = new URLSearchParams('from=2026-08-01&to=2026-08-12');

vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-a' }) }));

function mockTrafficGet(makeBody: (searchParams: URLSearchParams) => unknown) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        const searchParams = new URL(path, 'http://localhost').searchParams;
        return makeBody(searchParams);
      }),
    },
  });
}

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('renders Vietnamese subtitle and empty top-pages state without event traffic or page-view jargon', async () => {
  mockTrafficGet((qs) => ({
    data_status: 'complete',
    truncated: false,
    date_from: qs.get('date_from'),
    date_to: qs.get('date_to'),
    route: null,
    snapshot_to: '2026-08-12T08:00:00Z',
    effective_to: '2026-08-12T07:59:55Z',
    total_views: 0,
    unique_visitors: 0,
    anonymous_hits: 0,
    top_pages: [],
    daily: [],
  }));

  render(<AdminFootTraffic />);
  expect(screen.getByRole('heading', { name: 'Lưu lượng truy cập' })).toBeTruthy();
  expect(screen.getByText('Theo dõi lượt xem trang, khách đăng nhập và lưu lượng ẩn danh. Đây là số lượt xem trang theo sự kiện, không phải số phiên học.')).toBeTruthy();
  expect(screen.queryByText(/event traffic/i)).toBeNull();
  expect(await screen.findByText('Không có lượt xem trang phù hợp với bộ lọc hiện tại.')).toBeTruthy();
  expect(screen.queryByText(/page-view/i)).toBeNull();
  expect(screen.getByRole('button', { name: 'Áp dụng' })).toBeTruthy();
});

it('renders Vietnamese unavailable copy without analytics jargon while preserving zero-guard text', async () => {
  mockTrafficGet((qs) => ({
    data_status: 'unavailable',
    truncated: false,
    date_from: qs.get('date_from'),
    date_to: qs.get('date_to'),
    route: null,
    snapshot_to: '2026-08-12T08:00:00Z',
    effective_to: '2026-08-12T07:59:55Z',
    total_views: null,
    unique_visitors: null,
    anonymous_hits: null,
    top_pages: [],
    daily: [],
  }));

  render(<AdminFootTraffic />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Số liệu hiện không khả dụng');
  expect(alert.textContent).toContain('Nguồn thống kê không đọc được; dấu — không có nghĩa là 0 lượt xem.');
  expect(alert.textContent).not.toContain('Nguồn analytics');
});

it('renders the partial/truncated warning notice with lower-bound totals and escapes malicious paths', async () => {
  mockTrafficGet((qs) => ({
    data_status: 'partial',
    truncated: true,
    date_from: qs.get('date_from'),
    date_to: qs.get('date_to'),
    route: null,
    snapshot_to: '2026-08-12T08:00:00Z',
    effective_to: '2026-08-12T07:59:55Z',
    total_views: 2350,
    unique_visitors: 37,
    anonymous_hits: 4,
    top_pages: [{ path: '/home<script>alert(1)</script>', views: 1200 }],
    daily: [{ date: '2026-08-01', views: 10 }],
  }));

  const { container } = render(<AdminFootTraffic />);
  const title = await screen.findByText('Số liệu chưa đầy đủ.');
  const banner = title.closest('[role="status"]');
  expect(banner).toBeTruthy();
  expect(banner?.textContent).toContain('thu hẹp khoảng ngày');
  expect(screen.getByText('≥ 2.350')).toBeTruthy();
  expect(screen.getByText('/home<script>alert(1)</script>').tagName).toBe('CODE');
  expect(container.querySelectorAll('script, iframe').length).toBe(0);
});
