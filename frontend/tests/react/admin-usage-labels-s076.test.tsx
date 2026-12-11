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

it('shows Vietnamese empty-users copy without Backend jargon while keeping pinned heading', async () => {
  setApiGet(async () => []);
  render(<AdminUsage />);

  expect(screen.getByRole('heading', { name: 'Hoạt động người dùng' })).toBeTruthy();
  expect(await screen.findByText('Chưa có tài khoản nào')).toBeTruthy();
  expect(screen.getByText('Hệ thống chưa trả về tài khoản.')).toBeTruthy();
  expect(screen.queryByText(/Backend chưa trả về tài khoản/i)).toBeNull();
});

it('shows Vietnamese empty-code-roster copy without roster jargon while preserving activation-codes link', async () => {
  nav.params = new URLSearchParams('code_id=code-1');
  setApiGet(async () => ({
    code: { id: 'code-1', code: 'COURSE-1', session_limit: 20, code_type: 'direct', cohort_id: null },
    assigned_users: [],
    aggregate: { assigned_user_count: 0, total_sessions: 0, total_ai_cost_usd: 0 },
  }));

  render(<AdminUsage />);
  expect(await screen.findByRole('heading', { name: 'Hoạt động mã COURSE-1' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '← Mã kích hoạt' }).getAttribute('href')).toBe('/admin/activation-codes');
  expect(screen.getByText('Tổng hợp những tài khoản đang gắn với mã này; lịch sử kích hoạt đã gỡ không được tính vào danh sách hiện tại.')).toBeTruthy();
  expect(screen.getByText('Mã chưa có người dùng đang gắn')).toBeTruthy();
  expect(screen.getByText('Đây là danh sách hiện tại, không phải lịch sử kích hoạt.')).toBeTruthy();
  expect(screen.queryByText(/\broster\b/i)).toBeNull();
});
