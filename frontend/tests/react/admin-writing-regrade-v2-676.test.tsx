// Mục 676 · D-799: /admin/writing/regrade-requests on the v2 admin kit.
// UI-only change: reads, write payloads and error states stay as they were.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1', role: 'admin' }) }));
vi.mock('@/components/authed-shell', () => ({
  AuthedShell: ({ children, pageStylesheets }: { children: React.ReactNode; pageStylesheets: (string | { href: string })[] }) => (
    <div data-testid="shell" data-sheets={pageStylesheets.map((sheet) => (typeof sheet === 'string' ? sheet : sheet.href)).join(' ')}>{children}</div>
  ),
}));

import AdminWritingRegradeLayout from '@/app/(authed-admin-writing-regrade)/layout';
import { AdminWritingRegradeRequests } from '@/app/(authed-admin-writing-regrade)/admin/writing/regrade-requests/admin-writing-regrade-requests';

function mockApi(api: Record<string, unknown>) {
  Object.defineProperty(window, 'api', { configurable: true, value: api });
}

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
});

describe('/admin/writing/regrade-requests', () => {
  it('provides the v2 fonts and no longer loads its old sheet', () => {
    render(<AdminWritingRegradeLayout><p>nội dung</p></AdminWritingRegradeLayout>);
    expect(screen.getByText('nội dung').closest('.av2-font-test')).toBeTruthy();
    const sheets = screen.getByTestId('shell').dataset.sheets?.split(' ') ?? [];
    expect(sheets).toContain('/css/aver-design/admin-surface.css');
    expect(sheets).not.toContain('/css/admin-writing-regrade-next.css');
  });

  const LIST = '/admin/writing/regrade-requests';

  it('shows a failed first read as an error with retry, never as "no requests"', async () => {
    const get = vi.fn<(path: string) => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('máy chủ bận'))
      .mockResolvedValueOnce({ requests: [], capped: false, regrade_hours: 48, thresholds_failed: false });
    mockApi({ get });
    render(<AdminWritingRegradeRequests />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Không tải được hàng yêu cầu');
    expect(alert.textContent).toContain('máy chủ bận');
    expect(screen.queryByText('Chưa có yêu cầu chấm lại nào cần xử lý')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('Chưa có yêu cầu chấm lại nào cần xử lý')).toBeTruthy();
    expect(get.mock.calls).toEqual([[LIST], [LIST]]);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('says when the overdue threshold or the 300-row cap makes the list partial', async () => {
    mockApi({ get: vi.fn(async () => ({ requests: [], capped: true, regrade_hours: null, thresholds_failed: true })) });
    render(<AdminWritingRegradeRequests />);
    expect(await screen.findByText('Có lane chạm ngưỡng 300')).toBeTruthy();
    expect(screen.getByText('Chưa đọc được ngưỡng')).toBeTruthy();
  });
});
