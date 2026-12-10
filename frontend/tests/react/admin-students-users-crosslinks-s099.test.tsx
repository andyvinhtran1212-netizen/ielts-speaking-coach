import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  profile: { id: 'admin-s099', email: 'admin@aver.test', role: 'admin' },
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => mocks.profile,
}));

vi.mock('@/lib/admin-students-api', () => ({
  getAdminStudents: vi.fn(async () => []),
}));

vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: vi.fn(async () => []),
}));

vi.mock('@/lib/admin-users-api', () => ({
  getAdminUsers: vi.fn(async () => []),
}));

import { AdminStudentsDirectory } from '@/app/(authed-admin)/(students)/admin/students/admin-students-directory';
import { AdminUsers } from '@/app/(authed-admin)/(users)/admin/users/admin-users';

beforeEach(() => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => []),
      getWith: vi.fn(async () => []),
      post: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('K-D52-S099: /admin/students and /admin/users cross-links & boundary guidance', () => {
  it('/admin/students clarifies student roster/class/CSV scope and links to /admin/users for accounts/permissions/sessions', async () => {
    render(<AdminStudentsDirectory />);

    expect(
      await screen.findByText(/Trang này quản lý hồ sơ học viên, xếp lớp và nhập CSV\. Tài khoản đăng nhập, phân quyền và bảo mật phiên nằm ở trang riêng:/),
    ).toBeTruthy();

    const usersLink = screen.getByRole('link', { name: 'Mở quản trị tài khoản' });
    expect(usersLink.getAttribute('href')).toBe('/admin/users');
  });

  it('/admin/users clarifies login account/role/session scope, preserves activation-codes link, and links to /admin/students', async () => {
    render(<AdminUsers />);

    expect(
      await screen.findByText('Quản lý tài khoản đăng nhập, phân quyền và bảo mật phiên từ cùng một nguồn dữ liệu backend.'),
    ).toBeTruthy();
    expect(
      screen.getByText(/Hồ sơ học viên, xếp lớp và nhập CSV nằm ở trang riêng:/),
    ).toBeTruthy();

    const codesLink = screen.getByRole('link', { name: 'Mở sổ tra cứu mã kích hoạt' });
    expect(codesLink.getAttribute('href')).toBe('/admin/activation-codes');

    const studentsLink = screen.getByRole('link', { name: 'Mở danh bạ học viên' });
    expect(studentsLink.getAttribute('href')).toBe('/admin/students');
  });
});
