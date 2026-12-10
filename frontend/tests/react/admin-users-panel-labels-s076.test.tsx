import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminUsersPanel } from '@/app/(authed-admin)/(users)/admin/users/admin-users-panel';

let getWith: ReturnType<typeof vi.fn>;

beforeEach(() => {
  getWith = vi.fn(async (path: string) => {
    if (path === '/admin/users') {
      return [
        {
          id: 'u-coded',
          email: 'coded@example.test',
          display_name: 'Coded User',
          role: 'student',
          is_active: true,
          created_at: '2026-10-01T00:00:00Z',
          sessions_today: 2,
          cohort_names: ['IELTS 6.5'],
          cohort_lookup_failed: true,
          code_summary: {
            codes: [{ id: 'c-1', code: 'CODE-1', expires_at: null }],
            code_count: 1,
            code_type: 'mass',
            permissions: ['all'],
            has_active_code: true,
          },
        },
        {
          id: 'u-uncoded',
          email: 'uncoded@example.test',
          display_name: 'Uncoded User',
          role: 'instructor',
          is_active: false,
          created_at: '2026-10-02T00:00:00Z',
          sessions_today: 0,
          cohort_names: [],
          cohort_lookup_failed: false,
          code_summary: {
            codes: [],
            code_count: 0,
            code_type: null,
            permissions: [],
            has_active_code: false,
          },
        },
      ];
    }
    throw new Error(`unexpected GET ${path}`);
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('AdminUsersPanel localization (K-D52-S076)', () => {
  it('localizes stats, column header, active code pill, and generate-code limit label while keeping pinned contracts', async () => {
    render(<AdminUsersPanel profileId="admin-self" cohorts={[]} cohortsError={null} />);
    await screen.findByText('coded@example.test');

    // Localized labels
    const summaryRegion = within(screen.getByLabelText('Tổng quan người dùng'));
    expect(summaryRegion.getByText('Quản trị & giảng viên', { exact: true })).toBeTruthy();
    expect(summaryRegion.getByText('Có mã hiệu lực', { exact: true })).toBeTruthy();

    expect(screen.getByRole('columnheader', { name: 'Phiên hôm nay' })).toBeTruthy();

    const codedRow = screen.getByText('coded@example.test').closest('tr') as HTMLElement;
    const uncodedRow = screen.getByText('uncoded@example.test').closest('tr') as HTMLElement;

    expect(within(codedRow).getByText('Có mã hiệu lực', { exact: true })).toBeTruthy();
    // Pinned labels preserved
    expect(within(uncodedRow).getByText('Không có mã active', { exact: true })).toBeTruthy();
    expect(within(codedRow).getByText('⚠ lookup failed', { exact: true })).toBeTruthy();
    expect(within(codedRow).getByText('Active', { exact: true })).toBeTruthy();
    expect(within(uncodedRow).getByText('Inactive', { exact: true })).toBeTruthy();

    // Replaced strings absent in the main view
    expect(screen.queryByText('Admin & giảng viên', { exact: true })).toBeNull();
    expect(screen.queryByText('Có mã active', { exact: true })).toBeNull();
    expect(screen.queryByText('Sessions hôm nay', { exact: true })).toBeNull();

    // Generate-and-assign modal uses localized limit label
    fireEvent.click(within(uncodedRow).getByRole('button', { name: 'Tạo + gán mã' }));
    const dialog = await screen.findByRole('dialog', { name: 'Tạo và gán mã' });
    expect(within(dialog).getByLabelText(/Giới hạn lượt/)).toBeTruthy();
    expect(within(dialog).queryByLabelText(/Giới hạn sessions/)).toBeNull();
  });
});
