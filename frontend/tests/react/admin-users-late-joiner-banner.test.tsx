import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdminUsersPanel } from '@/app/(authed-admin)/(users)/admin/users/admin-users-panel';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-self', email: 'admin@example.test', role: 'admin' }),
}));

const UNCODED_USER = {
  id: 'u-target',
  email: 'learner@example.test',
  display_name: 'Learner Target',
  role: 'student',
  is_active: true,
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
};

function setupApi(postResult: unknown, { failReload = false } = {}) {
  let getCalls = 0;
  const getWith = vi.fn(async (path: string) => {
    if (path === '/admin/users') {
      getCalls += 1;
      if (failReload && getCalls >= 2) throw new Error('reload down');
      return [UNCODED_USER];
    }
    throw new Error(`unexpected getWith ${path}`);
  });
  const post = vi.fn(async () => postResult);
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get: vi.fn(), getWith, post },
  });
  return { getWith, post };
}

async function submitGenerateWithCohort(cohortId: string | null) {
  render(
    <AdminUsersPanel
      profileId="admin-self"
      cohorts={[{ id: 'coh-1', name: 'IELTS 6.0' }]}
      cohortsError={null}
    />,
  );
  const emailCell = await screen.findByText('learner@example.test');
  const row = emailCell.closest('tr') as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: 'Tạo + gán mã' }));
  const dialog = await screen.findByRole('dialog', { name: 'Tạo và gán mã' });

  if (cohortId) {
    const typeSelect = within(dialog).getByLabelText(/Loại mã/);
    fireEvent.change(typeSelect, { target: { value: 'direct' } });
    const cohortSelect = within(dialog).getByLabelText(/^Lớp$/);
    fireEvent.change(cohortSelect, { target: { value: cohortId } });
  }
  fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo + gán mã' }));
}

beforeEach(() => {
  cleanup();
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('shows joined + backfilled banner when cohort join succeeds', async () => {
  setupApi({
    ok: true,
    code: 'AVER-446A',
    cohort_joined: true,
    cohort_join_reason: null,
    backfilled: 3,
    backfill_failed: false,
    backfill_partial: false,
  });
  await submitGenerateWithCohort('coh-1');
  const banner = await screen.findByText(/Đã tạo và gán mã AVER-446A, đã thêm vào lớp\. Đã thêm 3 bài đang mở/);
  expect(banner).toBeTruthy();
});

it('shows warning banner when backfill fails after joining cohort', async () => {
  setupApi({
    ok: true,
    code: 'AVER-446B',
    cohort_joined: true,
    cohort_join_reason: null,
    backfilled: 0,
    backfill_failed: true,
    backfill_partial: false,
  });
  await submitGenerateWithCohort('coh-1');
  const banner = await screen.findByText(/AVER-446B.*Chưa thêm được bài đang mở/);
  expect(banner).toBeTruthy();
});

it('shows exact warning banner for no_student_profile and keeps reload failure notice', async () => {
  setupApi(
    {
      ok: true,
      code: 'AVER-446C',
      cohort_joined: false,
      cohort_join_reason: 'no_student_profile',
      backfilled: 0,
      backfill_failed: false,
      backfill_partial: false,
    },
    { failReload: true },
  );
  await submitGenerateWithCohort('coh-1');
  const banner = await screen.findByText(/Đã tạo và gán mã AVER-446C, nhưng chưa thêm vào lớp vì tài khoản này chưa có hồ sơ học viên\. Hãy tạo hồ sơ rồi thêm vào lớp ở trang lớp\./);
  expect(banner.textContent).toContain('chưa tải lại được dữ liệu chuẩn');
});

it.each([
  ['student_archived', 'Đã tạo và gán mã AVER-446D, nhưng chưa thêm vào lớp vì hồ sơ học viên đang lưu trữ.'],
  ['cohort_archived', 'Đã tạo và gán mã AVER-446D, nhưng chưa thêm vào lớp vì lớp đã lưu trữ.'],
  ['join_failed', 'Đã tạo và gán mã AVER-446D, nhưng chưa thêm được vào lớp. Hãy thêm ở trang lớp.'],
])('shows exact banner for cohort_join_reason=%s', async (reason, expectedText) => {
  setupApi({
    ok: true,
    code: 'AVER-446D',
    cohort_joined: false,
    cohort_join_reason: reason,
    backfilled: 0,
    backfill_failed: false,
    backfill_partial: false,
  });
  await submitGenerateWithCohort('coh-1');
  await waitFor(() => {
    expect(screen.getByText(expectedText)).toBeTruthy();
  });
});

it('keeps the plain success banner when no cohort is selected', async () => {
  setupApi({ ok: true, code: 'AVER-446E' });
  await submitGenerateWithCohort(null);
  await screen.findByText('Đã tạo và gán mã AVER-446E cho người dùng.');
});
