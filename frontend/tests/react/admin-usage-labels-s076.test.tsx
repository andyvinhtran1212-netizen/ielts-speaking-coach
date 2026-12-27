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

it('maps role="user" to "Học viên" alongside student, instructor, admin, and null fallback', async () => {
  setApiGet(async () => [
    { user_id: 'u-user', name: 'Nguyễn Minh', email: 'minh@example.test', role: 'user', sessions: 3, last_active: '2026-12-10T08:00:00Z', ai_cost_usd: 0.12 },
    { user_id: 'u-student', name: 'Lê Hoa', email: 'hoa@example.test', role: 'student', sessions: 2, last_active: '2026-12-10T09:00:00Z', ai_cost_usd: 0.05 },
    { user_id: 'u-inst', name: 'Thầy Nam', email: 'nam@example.test', role: 'instructor', sessions: 1, last_active: null, ai_cost_usd: 0 },
    { user_id: 'u-admin', name: 'Quản trị', email: 'adm@example.test', role: 'admin', sessions: 0, last_active: null, ai_cost_usd: 0 },
    { user_id: 'u-null', name: 'Chưa gán', email: 'none@example.test', role: null, sessions: 0, last_active: null, ai_cost_usd: 0 },
  ]);

  render(<AdminUsage />);

  const userName = await screen.findByText('Nguyễn Minh');
  const userRow = userName.closest('tr')!;
  expect(userRow.querySelector('.adm-chip')?.textContent).toBe('Học viên');
  expect(screen.queryByText('user')).toBeNull();

  const studentRow = screen.getByText('Lê Hoa').closest('tr')!;
  expect(studentRow.querySelector('.adm-chip')?.textContent).toBe('Học viên');

  const instRow = screen.getByText('Thầy Nam').closest('tr')!;
  expect(instRow.querySelector('.adm-chip')?.textContent).toBe('Giảng viên');

  const adminRow = screen.getByText('adm@example.test').closest('tr')!;
  expect(adminRow.querySelector('.adm-chip')?.textContent).toBe('Quản trị');

  const nullRow = screen.getByText('Chưa gán').closest('tr')!;
  expect(nullRow.querySelector('.adm-chip')?.textContent).toBe('Chưa rõ vai trò');
});

it('#162 labels Speaking last-session column as "Phiên nói gần nhất" on desktop and mobile', async () => {
  nav.params = new URLSearchParams('code_id=code-1');
  setApiGet(async () => ({
    code: { id: 'code-1', code: 'COURSE-1', session_limit: 20, code_type: 'direct', cohort_id: null },
    assigned_users: [
      { user_id: 'u-1', name: 'Trần An', email: 'an@example.test', role: 'student', sessions: 2, last_active: '2026-12-10T08:00:00Z', ai_cost_usd: 0.1 },
    ],
    aggregate: { assigned_user_count: 1, total_sessions: 2, total_ai_cost_usd: 0.1 },
  }));

  render(<AdminUsage />);
  const header = await screen.findByRole('columnheader', { name: 'Phiên nói gần nhất' });
  expect(header.getAttribute('title')).toBe('Tính lúc bắt đầu phiên, kể cả phiên chưa xong');
  const cell = screen.getByText('Trần An').closest('tr')!.querySelector('td[data-label="Phiên nói gần nhất"]');
  expect(cell).not.toBeNull();
  expect(cell?.querySelector('.aus-mobile-label')?.textContent).toBe('Phiên nói gần nhất');
  expect(screen.queryByRole('columnheader', { name: 'Hoạt động gần nhất' })).toBeNull();
});
