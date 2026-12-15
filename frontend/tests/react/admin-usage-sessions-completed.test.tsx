import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AdminUsage } from '@/app/(authed-admin)/(usage)/admin/usage/admin-usage';

const nav = { params: new URLSearchParams() };

vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-a' }) }));

function setApiGet(impl: (path: string) => Promise<unknown>) {
  Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(impl) } });
}

afterEach(() => {
  cleanup();
  nav.params = new URLSearchParams();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('renders Phiên nói: X xong / Y đã mở in summary and table without quota-match copy and keeps opened-count sort', async () => {
  setApiGet(async () => [
    { user_id: 'u-more-done', name: 'An', email: 'an@test', role: 'student', sessions: 3, sessions_completed: 3, last_active: '2026-12-10T08:00:00Z', ai_cost_usd: 0.1 },
    { user_id: 'u-more-opened', name: 'Bình', email: 'binh@test', role: 'student', sessions: 5, sessions_completed: 1, last_active: '2026-12-10T09:00:00Z', ai_cost_usd: 0.2 },
    { user_id: 'u-degraded', name: 'Chi', email: 'chi@test', role: 'student', sessions: null, sessions_completed: null, last_active: null, ai_cost_usd: 0 },
  ]);

  const { container } = render(<AdminUsage />);

  await screen.findByText('Bình');
  expect(screen.getByRole('columnheader', { name: 'Phiên nói (xong / mở)' })).toBeTruthy();
  expect(screen.getByText('Phiên nói: 1 xong / 5 đã mở')).toBeTruthy();
  expect(screen.getByText('Phiên nói: 3 xong / 3 đã mở')).toBeTruthy();

  const rowNames = Array.from(container.querySelectorAll('tbody tr td:first-child strong')).map((el) => el.textContent);
  expect(rowNames).toEqual(['Bình', 'An', 'Chi']);
  expect(screen.queryByText(/khớp hạn mức/i)).toBeNull();
});

it('renders code aggregate completed/opened counts and date-filter notice without quota-match copy', async () => {
  nav.params = new URLSearchParams('date_from=2026-12-01&date_to=2026-12-15');
  const getMock = vi.fn(async () => [
    { user_id: 'u1', name: 'An', email: 'an@test', role: 'student', sessions: 4, sessions_completed: 2, last_active: '2026-12-10T08:00:00Z', ai_cost_usd: 0.1 },
  ]);
  Object.defineProperty(window, 'api', { configurable: true, value: { get: getMock } });

  const first = render(<AdminUsage />);
  await screen.findByText('Phiên nói: 2 xong / 4 đã mở', { selector: 'strong' });
  expect(getMock).toHaveBeenCalledWith('/admin/usage/users?date_from=2026-12-01&date_to=2026-12-15');
  expect(screen.getByText('Đang lọc theo ngày mở phiên: đếm phiên mở và phiên xong trong khoảng ngày đã chọn (hạn mức vẫn tính trên toàn lịch sử).')).toBeTruthy();
  expect(screen.queryByText(/khớp hạn mức/i)).toBeNull();
  first.unmount();

  nav.params = new URLSearchParams('code_id=code-9');
  setApiGet(async () => ({
    code: { id: 'code-9', code: 'CODE-9', session_limit: 10, code_type: 'direct', cohort_id: null },
    assigned_users: [
      { user_id: 'u1', name: 'An', email: 'an@test', role: 'student', sessions: 3, sessions_completed: 2, last_active: null, ai_cost_usd: 0.1 },
    ],
    aggregate: { assigned_user_count: 1, total_sessions: 3, total_sessions_completed: 2, total_ai_cost_usd: 0.1 },
  }));
  render(<AdminUsage />);
  await screen.findByText('Phiên nói: 2 xong / 3 đã mở', { selector: 'strong' });
  expect(screen.queryByText(/khớp hạn mức/i)).toBeNull();
});
