// Mục 674 · D-820: /admin/instructors on the v2 admin kit.
// UI-only change: reads, write payloads and error states stay as they were.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = { params: new URLSearchParams(), replace: vi.fn() };

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => nav.params,
}));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@local', role: 'admin' }),
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));

import { AdminInstructors } from '@/app/(authed-admin)/(instructors)/admin/instructors/admin-instructors';
import AdminInstructorsLayout from '@/app/(authed-admin)/(instructors)/layout';

function mockApi(api: Record<string, unknown>) {
  Object.defineProperty(window, 'api', { configurable: true, value: api });
}

afterEach(() => {
  cleanup();
  nav.params = new URLSearchParams();
  nav.replace.mockReset();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('/admin/instructors', () => {
  const teacher = { instructor_id: 'gv-1', email: 'an@example.com', display_name: 'Cô An', students: 4, prompts: 2, graded: 9, regraded: 1, regrade_events: 2, tokens: 1500, cost_usd: 0.125 };

  it('shows a failed first read as an error with retry, never as an empty directory', async () => {
    const get = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockRejectedValueOnce(new Error('mất mạng')).mockResolvedValueOnce([teacher]);
    mockApi({ get });
    render(<AdminInstructors />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Không tải được danh sách giảng viên.');
    expect(alert.textContent).toContain('mất mạng');
    expect(screen.queryByText('Chưa có tài khoản giảng viên')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('heading', { level: 3, name: 'Cô An' })).toBeTruthy();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('keeps the loaded rows when a refresh fails', async () => {
    mockApi({ get: vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValueOnce([teacher]).mockRejectedValueOnce(new Error('mất mạng')) });
    render(<AdminInstructors />);
    await screen.findByText('Cô An');
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Không thể làm mới — đang giữ dữ liệu cũ.');
    expect(screen.getByText('Cô An')).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });
});

it('the layout provides the v2 fonts and no longer loads the old page stylesheet', () => {
  render(<AdminInstructorsLayout><p>nội dung</p></AdminInstructorsLayout>);
  expect(screen.getByText('nội dung').closest('.av2-font-test')).toBeTruthy();
  expect(document.querySelector('link[rel="stylesheet"]')).toBeNull();
});
