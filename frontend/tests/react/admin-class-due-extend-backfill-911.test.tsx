import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: vi.fn(async () => ({ cohorts: [] })),
}));

vi.mock('@/components/exercise-book/exercise-book-entry', () => ({
  ExerciseBookAdminEntry: () => null,
}));

import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';
import type { Member } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail-types';

const MEMBERS: Member[] = [
  { student_id: 'st-1', student_code: 'HV01', name: 'An', user_id: 'u-1', sessions: 1, last_active: null, ai_cost_usd: 0 },
];

const ASSIGNMENT = {
  id: 'asg-1',
  cohort_id: 'cohort-a',
  kind: 'daily',
  skill: 'speaking',
  title: 'Speaking 911',
  content_id: 'topic-1',
  content_config: {},
  status: 'published',
  recipient_scope: 'class',
  due_at: '2026-12-26T12:00:00+00:00',
  created_at: '2026-12-20T10:00:00+00:00',
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setupApi({
  assignment = ASSIGNMENT,
  patchImpl,
  postImpl = vi.fn(async () => ({ added: 4, student_count: 5 })),
}: {
  assignment?: typeof ASSIGNMENT;
  patchImpl: ReturnType<typeof vi.fn>;
  postImpl?: ReturnType<typeof vi.fn>;
}) {
  const get = vi.fn(async (path: string) => {
    if (path.endsWith('/assignments')) return { assignments: [assignment], reconcile_failed: false };
    return { items: [] };
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get, getWith: get, post: postImpl, patch: patchImpl, delete: vi.fn() },
  });
  return { get, patch: patchImpl, post: postImpl };
}

it('closes dialog, reloads list, shows missing count, and opens backfill dialog to submit POST /backfill', async () => {
  const patch = vi.fn(async () => ({
    due_at: '2026-12-30T12:00:00+00:00',
    audit_logged: true,
    missing_students: 4,
    missing_students_error: false,
  }));
  const post = vi.fn(async () => ({ added: 4, student_count: 5 }));
  const { get } = setupApi({ patchImpl: patch, postImpl: post });

  render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId="course-1"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );

  await screen.findByText('Speaking 911');
  const initialReads = get.mock.calls.filter(([p]) => String(p).endsWith('/assignments')).length;

  fireEvent.click(screen.getByRole('button', { name: 'Đổi hạn' }));
  const dialog = await screen.findByRole('dialog', { name: 'Đổi hạn nộp' });
  fireEvent.change(within(dialog).getByLabelText('Ngày hạn'), { target: { value: '2026-12-30' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đổi hạn' }));

  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Đổi hạn nộp' })).toBeNull());
  expect(await screen.findByText(/4 học viên trong lớp chưa có bài này\./)).toBeTruthy();

  await waitFor(() => {
    const readsAfterDue = get.mock.calls.filter(([p]) => String(p).endsWith('/assignments')).length;
    expect(readsAfterDue).toBeGreaterThan(initialReads);
  });

  const readsBeforeBackfill = get.mock.calls.filter(([p]) => String(p).endsWith('/assignments')).length;
  fireEvent.click(screen.getByRole('button', { name: 'Bù học viên vào bài đã giao' }));
  const backfillDialog = await screen.findByRole('dialog', { name: 'Bù học viên vào bài đã giao' });
  fireEvent.click(within(backfillDialog).getByRole('button', { name: /Bù/ }));

  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(post.mock.calls[0][0]).toBe('/admin/cohorts/cohort-a/assignments/asg-1/backfill');
  expect(await screen.findByText('Đã thêm 4 học viên vào bài này.')).toBeTruthy();
  expect(screen.queryByRole('dialog', { name: 'Bù học viên vào bài đã giao' })).toBeNull();
  await waitFor(() => {
    const readsAfterBackfill = get.mock.calls.filter(([p]) => String(p).endsWith('/assignments')).length;
    expect(readsAfterBackfill).toBeGreaterThan(readsBeforeBackfill);
  });
});

it('shows normal success copy when missing_students is 0 and no backfill button', async () => {
  const patch = vi.fn(async () => ({
    due_at: '2026-12-30T12:00:00+00:00',
    audit_logged: true,
    missing_students: 0,
    missing_students_error: false,
  }));
  setupApi({ patchImpl: patch });

  render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId="course-1"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );

  await screen.findByText('Speaking 911');
  fireEvent.click(screen.getByRole('button', { name: 'Đổi hạn' }));
  const dialog = await screen.findByRole('dialog', { name: 'Đổi hạn nộp' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đổi hạn' }));

  expect(await screen.findByText('Đã đổi hạn theo giờ Việt Nam.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bù học viên vào bài đã giao' })).toBeNull();
});

it('keeps both audit-log warning and missing-student notice in the single banner when both occur', async () => {
  const patch = vi.fn(async () => ({
    due_at: '2026-12-30T12:00:00+00:00',
    audit_logged: false,
    missing_students: 3,
    missing_students_error: false,
  }));
  setupApi({ patchImpl: patch });

  render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId="course-1"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );

  await screen.findByText('Speaking 911');
  fireEvent.click(screen.getByRole('button', { name: 'Đổi hạn' }));
  const dialog = await screen.findByRole('dialog', { name: 'Đổi hạn nộp' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đổi hạn' }));

  const banner = await screen.findByText(/Đã đổi hạn nhưng không ghi được nhật ký thao tác\./);
  expect(banner.textContent).toContain('3 học viên trong lớp chưa có bài này.');
  expect(screen.getByRole('button', { name: 'Bù học viên vào bài đã giao' })).toBeTruthy();
});

it('shows count-error warning when missing_students_error is true without breaking due change', async () => {
  const patch = vi.fn(async () => ({
    due_at: null,
    audit_logged: true,
    missing_students: null,
    missing_students_error: true,
  }));
  setupApi({ patchImpl: patch });

  render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId="course-1"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );

  await screen.findByText('Speaking 911');
  fireEvent.click(screen.getByRole('button', { name: 'Đổi hạn' }));
  const dialog = await screen.findByRole('dialog', { name: 'Đổi hạn nộp' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đổi hạn' }));

  expect(await screen.findByText(/Chưa đếm được học viên thiếu bài\./)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bù học viên vào bài đã giao' })).toBeNull();
});

it('shows missing-student count and button on reopen', async () => {
  const patch = vi.fn(async () => ({
    id: 'asg-1',
    status: 'published',
    missing_students: 2,
    missing_students_error: false,
  }));
  setupApi({ assignment: { ...ASSIGNMENT, status: 'archived' }, patchImpl: patch });

  render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId="course-1"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );

  await screen.findByText('Speaking 911');
  fireEvent.click(screen.getByRole('button', { name: 'Mở lại' }));

  expect(await screen.findByText(/2 học viên trong lớp chưa có bài này\./)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Bù học viên vào bài đã giao' })).toBeTruthy();
});

it('drops the backfill button once another action replaces the notice', async () => {
  const progress = { assigned: 1, submitted: 0, late: 0, missing: 0, no_account: 0, left: 0 };
  setupApi({
    assignment: { ...ASSIGNMENT, progress } as typeof ASSIGNMENT,
    patchImpl: vi.fn(async () => ({
      due_at: '2026-12-30T12:00:00+00:00', audit_logged: true, missing_students: 4, missing_students_error: false,
    })),
  });
  render(
    <AdminClassHomework cohortId="cohort-a" courseId="course-1" members={MEMBERS} refreshKey={0} onMutation={vi.fn()} />,
  );

  await screen.findByText('Speaking 911');
  fireEvent.click(screen.getByRole('button', { name: 'Đổi hạn' }));
  const dialog = await screen.findByRole('dialog', { name: 'Đổi hạn nộp' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đổi hạn' }));
  expect(await screen.findByRole('button', { name: 'Bù học viên vào bài đã giao' })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Xóa' }));
  const confirm = await screen.findByRole('dialog', { name: 'Xóa bài giao?' });
  fireEvent.click(within(confirm).getByRole('button', { name: 'Xóa bài giao' }));

  expect(await screen.findByText('Đã xóa bài giao chưa có bài nộp.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bù học viên vào bài đã giao' })).toBeNull();
});
