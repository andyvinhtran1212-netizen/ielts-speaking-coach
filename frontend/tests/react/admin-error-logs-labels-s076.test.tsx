import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

import { AdminErrorLogs } from '@/app/(authed-admin)/(error-logs)/admin/error-logs/admin-error-logs';

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const sampleLog = {
  id: '11111111-1111-1111-1111-111111111111',
  level: 'error',
  source: 'frontend',
  message: "Cannot read properties of null (reading 'essay')",
  stack: null,
  url: '/writing/dashboard',
  user_id: null,
  user_agent: null,
  request_id: null,
  occurred_at: '2026-08-12T01:02:03Z',
  dismissed_at: null,
  extra: null,
};

const rollbackPayload = {
  route: '/',
  match: 'exact',
  match_coerced_from: null,
  window_minutes: 30,
  window_minutes_requested: 30,
  window_clamped: false,
  windows: { table: 30, table_max: 129600, error_trigger: 30, vitals_trigger: 1440 },
  exposure: { evaluated_implementation: 'next', evaluated_views: 42, by_implementation: { next: 42 }, all_views: 42, exact: true, window_minutes: 30 },
  implementations: {
    next: { page_views: 42, errors: 2, error_rate: 0.0476, vitals: { lcp_p75: 1800, cls_p75: 0.03, inp_p75: 130, samples: 14 } },
  },
  error_verdict: { status: 'ok', basis: 'relative', delta_x: 1, threshold_x: 2, baseline_source: 'legacy-window' },
  vitals_verdict: { status: 'ok', basis: 'relative', delta_x: 1.06, threshold_x: 1.5, baseline_source: 'legacy-window' },
  truncated: false,
};

const installApi = (opts: { failMigration?: boolean; failRollback?: boolean; pending?: boolean } = {}) => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (opts.pending) return new Promise(() => {});
        if (url === '/admin/error-logs/stats') return { total: 5, undismissed: 1, last_24h: 1, last_7d: 5 };
        if (url === '/admin/error-logs/migration-stats') {
          if (opts.failMigration) throw new Error('migration boom');
          return {
            window_days: 7,
            scanned: 5,
            truncated: false,
            rows: [{ implementation: 'next', release: 'rel12345', total: 5, undismissed: 1, by_level: { error: 5 } }],
          };
        }
        if (url.startsWith('/admin/error-logs/rollback-metrics')) {
          if (opts.failRollback) throw new Error('rollback boom');
          return rollbackPayload;
        }
        return { items: [sampleLog], limit: 50, offset: 0 };
      }),
      post: vi.fn(),
    },
  });
};

describe('K-D52-S076 AdminErrorLogs Vietnamese labels', () => {
  it('renders localized subtitle, migration panel, rollback metrics table, log table and detail view while keeping pinned controls', async () => {
    installApi();

    const { container } = render(<AdminErrorLogs />);

    expect(await screen.findByText('rel12345')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Báo lỗi' })).toBeTruthy();
    expect(screen.getByText('Nhật ký lỗi giao diện và máy chủ. Đánh dấu xử lý sau khi rà soát.')).toBeTruthy();

    expect(screen.getByRole('heading', { name: 'Lỗi 7 ngày theo phiên bản triển khai' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Phiên bản web' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Bản phát hành' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Theo mức độ' })).toBeTruthy();

    expect(screen.getByText('Ngưỡng an toàn §4')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Chỉ số quay lui theo đường dẫn' })).toBeTruthy();
    expect(screen.getByText('Chọn đường dẫn rồi bấm “Đo”.')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Route' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Đo' }));
    expect(await screen.findByRole('columnheader', { name: 'Phiên bản' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Lượt xem' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Tỷ lệ lỗi' })).toBeTruthy();
    expect(screen.getByText('Error-rate (>2×/30ph):')).toBeTruthy();
    expect(screen.getByText('LCP p75 (>1.5×/24h):')).toBeTruthy();

    expect(screen.getByText('Rà soát lỗi')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Người dùng' })).toBeTruthy();
    expect(screen.getByText('ẩn danh')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Xem' }));
    const detail = container.querySelector('.el-detail') as HTMLElement;
    expect(within(detail).getByText('Thông báo gốc:')).toBeTruthy();
    expect(within(detail).getByText('Request ID:')).toBeTruthy();
    expect(within(detail).getByText('Người dùng:')).toBeTruthy();
    expect(within(detail).getByText('Ngăn xếp:')).toBeTruthy();
    expect(within(detail).getByText('Dữ liệu thêm:')).toBeTruthy();
    expect(within(detail).getByText('(ẩn danh)')).toBeTruthy();
    expect(within(detail).getAllByText('(không có)').length).toBe(4);
    expect(within(detail).getByRole('button', { name: 'Đánh dấu xử lý' })).toBeTruthy();

    for (const replaced of [
      'Frontend + backend exception log. Đánh dấu xử lý sau khi triage.',
      'Lỗi 7 ngày theo implementation/release',
      'Implementation',
      'Release',
      'Theo level',
      'Freeze §4',
      'Rollback trigger theo route',
      'Chọn route rồi bấm “Đo”.',
      'Impl',
      'Views',
      'Error rate',
      'Triage',
      'User',
      'anon',
      'Message gốc:',
      'User:',
      'Stack:',
      'Extra:',
      '(none)',
      '(anonymous)',
      '(no stack)',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('renders localized migration loading and migration/rollback error labels', async () => {
    installApi({ pending: true });
    const loadingView = render(<AdminErrorLogs />);
    expect(screen.getByText('Đang tải thống kê triển khai…')).toBeTruthy();
    expect(screen.queryByText('Đang tải migration stats…')).toBeNull();
    loadingView.unmount();

    installApi({ failMigration: true, failRollback: true });
    render(<AdminErrorLogs />);
    expect(await screen.findByText(/Không tải được thống kê triển khai: migration boom/)).toBeTruthy();
    expect(screen.queryByText(/Không tải được migration-stats:/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Đo' }));
    expect(await screen.findByText(/Không tải được chỉ số quay lui: rollback boom/)).toBeTruthy();
    expect(screen.queryByText(/Không tải được rollback-metrics:/)).toBeNull();
  });
});
