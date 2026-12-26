// Mục 1100 Commit 4: /admin/error-logs?view=do stays open under ADMIN_FRAME_V2,
// shows only the two measurement cards (no error list / dismiss buttons),
// and QA tools links directly to it.
import type { ReactNode } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  search: '',
  redirect: vi.fn((href: string): never => {
    throw new Error(`NEXT_REDIRECT:${href}`);
  }),
}));

vi.mock('client-only', () => ({}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.search),
  redirect: nav.redirect,
}));
vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import AdminErrorLogsPage from '@/app/(authed-admin)/(error-logs)/admin/error-logs/page';
import { AdminErrorLogs } from '@/app/(authed-admin)/(error-logs)/admin/error-logs/admin-error-logs';
import { AdminQaTools } from '@/app/(authed-admin)/(qa-tools)/admin/qa-tools/admin-qa-tools';

describe('1100 Commit 4 — Hai thẻ đo lỗi', () => {
  const prevFlag = process.env.ADMIN_FRAME_V2;

  beforeEach(() => {
    process.env.ADMIN_FRAME_V2 = '1';
    nav.redirect.mockClear();
    nav.search = '';
  });

  afterEach(() => {
    cleanup();
    if (prevFlag === undefined) delete process.env.ADMIN_FRAME_V2;
    else process.env.ADMIN_FRAME_V2 = prevFlag;
  });

  it('redirects bare /admin/error-logs but keeps ?view=do open', async () => {
    await expect(AdminErrorLogsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('NEXT_REDIRECT:/admin/incidents?source=errors');
    expect(nav.redirect).toHaveBeenCalledTimes(1);

    nav.redirect.mockClear();
    await AdminErrorLogsPage({ searchParams: Promise.resolve({ view: 'do' }) });
    expect(nav.redirect).not.toHaveBeenCalled();
  });

  it('renders only the two measurement cards in measureOnly mode and skips log/stats fetches', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.startsWith('/admin/error-logs/migration-stats')) {
        return { window_days: 7, scanned: 0, truncated: false, rows: [] };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    nav.search = 'view=do';
    render(<AdminErrorLogs measureOnly />);
    await waitFor(() => expect(get).toHaveBeenCalledWith('/admin/error-logs/migration-stats'));

    expect(screen.getByRole('heading', { name: /Lỗi 7 ngày theo phiên bản triển khai/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Chỉ số quay lui theo đường dẫn/ })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /Danh sách báo lỗi/ })).toBeNull();
    expect(screen.queryByRole('region', { name: /Tổng quan báo lỗi/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Đánh dấu xử lý/ })).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('links to /admin/error-logs?view=do from QA tools', () => {
    render(<AdminQaTools />);
    const link = screen.getByRole('link', { name: /Đo lỗi và quay lui/ });
    expect(link.getAttribute('href')).toBe('/admin/error-logs?view=do');
  });
});
