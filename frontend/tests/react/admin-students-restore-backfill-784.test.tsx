import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-784', email: 'admin@test.local', role: 'admin' }),
}));

const ARCHIVED_STUDENT = {
  id: 'st-archived',
  student_code: 'HV784',
  full_name: 'Trần Minh Khôi',
  user_id: 'u-784',
  cohort_id: null,
  cohort_name: null,
  cohort_lookup_failed: false,
  membership_lookup_failed: false,
  cohorts: [],
  target_band: 6.5,
  current_band_estimate: 5.5,
  target_date: null,
  persona_notes: null,
  archived_at: '2026-12-01T00:00:00Z',
  archive_reason: 'Tạm nghỉ',
};

vi.mock('@/lib/admin-students-api', () => ({
  getAdminStudents: vi.fn(async () => [ARCHIVED_STUDENT]),
}));

vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: vi.fn(async () => ({ cohorts: [{ id: 'c1', name: 'IELTS C1' }] })),
}));

import { AdminStudentsDirectory } from '@/app/(authed-admin)/(students)/admin/students/admin-students-directory';

let post: ReturnType<typeof vi.fn>;

beforeEach(() => {
  post = vi.fn();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => []),
      post,
      patch: vi.fn(),
      delete: vi.fn(),
      upload: vi.fn(),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

async function submitRestoreFor(receipt: Record<string, unknown>) {
  post.mockResolvedValueOnce(receipt);
  render(<AdminStudentsDirectory />);
  fireEvent.change(screen.getByLabelText('Trạng thái hồ sơ'), { target: { value: 'archived' } });
  await screen.findByText('Trần Minh Khôi');
  fireEvent.click(screen.getByRole('button', { name: 'Khôi phục Trần Minh Khôi' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Khôi phục' }));
}

describe('Mục 784 — AdminStudentsDirectory restore backfill banner', () => {
  it('keeps cohort count and appends backfilled count as success banner', async () => {
    await submitRestoreFor({
      status: 'restored',
      restored_cohort_ids: ['c1', 'c2'],
      account_reactivated: false,
      backfilled: 3,
      backfill_failed: false,
      backfill_partial: false,
    });

    const banner = await screen.findByRole('status');
    expect(banner.textContent).toBe(
      'Đã khôi phục Trần Minh Khôi; 2 lớp cũ được trả lại. Đã thêm 3 bài đang mở cho học viên.',
    );
    expect(banner.className).toContain('is-success');
    expect(post).toHaveBeenCalledWith('/admin/students/st-archived/restore', { reactivate_account: false });
  });

  it('shows warning alert (not success) when backfill_failed is true', async () => {
    await submitRestoreFor({
      status: 'restored',
      restored_cohort_ids: ['c1'],
      account_reactivated: false,
      backfilled: 1,
      backfill_failed: true,
      backfill_partial: false,
    });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(
      'Đã khôi phục Trần Minh Khôi; 1 lớp cũ được trả lại. Chưa thêm được bài đang mở. Dùng nút Bù ở từng bài.',
    );
    expect(alert.className).toContain('is-warning');
    expect(alert.className).not.toContain('is-success');
  });

  it('shows warning alert when backfill_partial is true', async () => {
    await submitRestoreFor({
      status: 'restored',
      restored_cohort_ids: ['c1'],
      account_reactivated: false,
      backfilled: 1,
      backfill_failed: false,
      backfill_partial: true,
    });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(
      'Đã khôi phục Trần Minh Khôi; 1 lớp cũ được trả lại. Đã thêm bài sổ lớp; bài Writing đang mở hãy bù ở màn Writing.',
    );
    expect(alert.className).toContain('is-warning');
  });
});
