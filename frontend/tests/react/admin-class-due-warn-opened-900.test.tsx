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
  title: 'Education Part 1',
  content_id: 'topic-1',
  content_config: {},
  status: 'published',
  recipient_scope: 'class',
  due_at: '2026-12-30T12:00:00+00:00',
  created_at: '2026-12-20T10:00:00+00:00',
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setupApi(patchImpl: ReturnType<typeof vi.fn>, actionLog: Array<Record<string, unknown>> = []) {
  const get = vi.fn(async (path: string) => {
    if (path.endsWith('/assignments')) return { assignments: [ASSIGNMENT], reconcile_failed: false };
    if (path.includes('/action-log')) return { actions: actionLog, has_more: false, next_before: null };
    return { items: [] };
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get, getWith: get, post: vi.fn(), patch: patchImpl, delete: vi.fn() },
  });
  return { get, patch: patchImpl };
}

it('D-1172 shows exact opened-unsubmitted warning only (no flips clause, no forbidden copy) and sends confirmed_opened_unsubmitted', async () => {
  const patch = vi.fn()
    .mockRejectedValueOnce({
      detail: {
        needs_confirm: true,
        flips: { to_ontime: 0, to_late: 0 },
        opened_unsubmitted: 3,
        current_due_at: ASSIGNMENT.due_at,
      },
    })
    .mockResolvedValueOnce({ due_at: '2026-12-28T12:00:00+00:00', audit_logged: true });

  setupApi(patch);
  render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId="course-1"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );

  await screen.findByText('Education Part 1');
  fireEvent.click(screen.getByRole('button', { name: 'Đổi hạn' }));
  const dialog = await screen.findByRole('dialog', { name: 'Đổi hạn nộp' });
  fireEvent.change(within(dialog).getByLabelText('Ngày hạn'), { target: { value: '2026-12-28' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đổi hạn' }));

  const warningText = await within(dialog).findByText(/3 em đã mở bài mà chưa nộp\. Bài nộp sau hạn mới sẽ không được tính\./);
  expect(warningText.textContent).not.toContain('không nộp được nữa');
  expect(warningText.textContent).not.toContain('lượt trễ sẽ thành đúng hạn');

  expect(patch.mock.calls[0][1]).toMatchObject({
    confirm_rewrites: false,
    confirmed_flips: null,
    confirmed_opened_unsubmitted: null,
  });

  fireEvent.click(within(dialog).getByRole('button', { name: 'Vẫn đổi hạn' }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
  expect(patch.mock.calls[1][1]).toMatchObject({
    confirm_rewrites: true,
    confirmed_flips: { to_ontime: 0, to_late: 0 },
    confirmed_opened_unsubmitted: 3,
  });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Đổi hạn nộp' })).toBeNull());
});

it('D-1172 merges flips and opened_unsubmitted into one warning dialog and resets confirmation when date changes', async () => {
  const patch = vi.fn().mockRejectedValueOnce({
    detail: {
      needs_confirm: true,
      flips: { to_ontime: 0, to_late: 2 },
      opened_unsubmitted: 1,
      current_due_at: ASSIGNMENT.due_at,
    },
  });

  setupApi(patch);
  render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId="course-1"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );

  await screen.findByText('Education Part 1');
  fireEvent.click(screen.getByRole('button', { name: 'Đổi hạn' }));
  const dialog = await screen.findByRole('dialog', { name: 'Đổi hạn nộp' });
  fireEvent.change(within(dialog).getByLabelText('Ngày hạn'), { target: { value: '2026-12-28' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đổi hạn' }));

  const warningText = await within(dialog).findByText(/1 em đã mở bài mà chưa nộp\. Bài nộp sau hạn mới sẽ không được tính\./);
  expect(warningText.textContent).toContain('0 lượt trễ sẽ thành đúng hạn; 2 lượt đúng hạn sẽ thành trễ.');
  expect(warningText.textContent).not.toContain('không nộp được nữa');

  // Changing date clears confirmation and warning.
  fireEvent.change(within(dialog).getByLabelText('Ngày hạn'), { target: { value: '2026-12-27' } });
  expect(within(dialog).queryByRole('button', { name: 'Vẫn đổi hạn' })).toBeNull();
  expect(within(dialog).getByRole('button', { name: 'Đổi hạn' })).toBeTruthy();
});

it('D-1172 keeps the dialog open and says the count changed when the confirmed numbers are stale', async () => {
  const refuse = (openedUnsubmitted: number, flips: { to_ontime: number; to_late: number }, stale: boolean) => ({
    detail: {
      needs_confirm: true,
      stale_confirmation: stale,
      flips,
      opened_unsubmitted: openedUnsubmitted,
      current_due_at: ASSIGNMENT.due_at,
    },
  });
  const patch = vi.fn()
    .mockRejectedValueOnce(refuse(1, { to_ontime: 1, to_late: 2 }, false))
    .mockRejectedValueOnce(refuse(4, { to_ontime: 0, to_late: 3 }, true))
    .mockResolvedValueOnce({ due_at: '2026-12-28T12:00:00+00:00', audit_logged: true });

  setupApi(patch);
  render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId="course-1"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );

  await screen.findByText('Education Part 1');
  fireEvent.click(screen.getByRole('button', { name: 'Đổi hạn' }));
  const dialog = await screen.findByRole('dialog', { name: 'Đổi hạn nộp' });
  fireEvent.change(within(dialog).getByLabelText('Ngày hạn'), { target: { value: '2026-12-28' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đổi hạn' }));

  const first = await within(dialog).findByText(/1 lượt trễ sẽ thành đúng hạn; 2 lượt đúng hạn sẽ thành trễ\./);
  expect(first.textContent).not.toContain('Số lượt vừa thay đổi');

  fireEvent.click(within(dialog).getByRole('button', { name: 'Vẫn đổi hạn' }));
  const second = await within(dialog).findByText(/Số lượt vừa thay đổi\./);
  expect(second.textContent).toContain('0 lượt trễ sẽ thành đúng hạn; 3 lượt đúng hạn sẽ thành trễ.');
  expect(second.textContent).toContain('4 em đã mở bài mà chưa nộp.');

  // The next press confirms the NEW numbers, for the same date and time.
  fireEvent.click(within(dialog).getByRole('button', { name: 'Vẫn đổi hạn' }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(3));
  expect(patch.mock.calls[2][1]).toMatchObject({
    due_date: '2026-12-28',
    due_time: patch.mock.calls[0][1].due_time,
    confirm_rewrites: true,
    confirmed_flips: { to_ontime: 0, to_late: 3 },
    confirmed_opened_unsubmitted: 4,
  });
});

it('D-1172 renders opened_unsubmitted in the action log detail', async () => {
  const patch = vi.fn();
  setupApi(patch, [
    {
      id: 'log-1',
      action: 'due_change',
      assignment_title: 'Education Part 1',
      actor_email: 'gv@aver.test',
      created_at: '2026-12-25T10:00:00+00:00',
      details: {
        previous_due_at: '2026-12-30T12:00:00+00:00',
        due_at: '2026-12-28T12:00:00+00:00',
        flips: { to_ontime: 0, to_late: 0 },
        opened_unsubmitted: 4,
      },
    },
  ]);

  render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId="course-1"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );

  await screen.findByText('Education Part 1');
  const summary = screen.getByText(/Nhật ký thao tác/);
  fireEvent.click(summary);
  expect(await screen.findByText(/4 em đã mở bài mà chưa nộp/)).toBeTruthy();
});
