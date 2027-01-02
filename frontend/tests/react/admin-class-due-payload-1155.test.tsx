// 1155 (D-1512): what "Đổi hạn" sends. Replaces a source-text check in
// tests/admin-due-date-edit.test.mjs; see docs/test-invariants/1155.md.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';

vi.mock('@/lib/admin-cohorts-api', () => ({ getAdminCohorts: vi.fn(async () => ({ cohorts: [] })) }));
vi.mock('@/components/exercise-book/exercise-book-entry', () => ({ ExerciseBookAdminEntry: () => null }));

afterEach(cleanup);

const DUE_AT = '2026-12-26T13:30:00+00:00'; // 20:30 in Vietnam

type Case = { name: string; dueAt: string | null; fill: { date?: string; time?: string }; sent: { due_date: string | null; due_time: string | null } };

it.each<Case>([
  { name: 'a new date and time', dueAt: DUE_AT, fill: { date: '2026-12-30', time: '08:15' }, sent: { due_date: '2026-12-30', due_time: '08:15' } },
  { name: 'a new date only keeps the Vietnam time', dueAt: DUE_AT, fill: { date: '2026-12-30' }, sent: { due_date: '2026-12-30', due_time: '20:30' } },
  { name: 'an empty time falls back to 19:00', dueAt: DUE_AT, fill: { time: '' }, sent: { due_date: '2026-12-26', due_time: '19:00' } },
  { name: 'an empty date removes the due date and its time', dueAt: DUE_AT, fill: { date: '' }, sent: { due_date: null, due_time: null } },
  { name: 'a first due date', dueAt: null, fill: { date: '2026-12-30' }, sent: { due_date: '2026-12-30', due_time: '19:00' } },
])('due dialog sends $name, with the due date it was opened on', async ({ dueAt, fill, sent }) => {
  const patch = vi.fn(async (_path: string, _body: unknown) => ({ due_at: null, audit_logged: true, missing_students: 0 }));
  const get = vi.fn(async (path: string) => (path.endsWith('/assignments')
    ? { reconcile_failed: false, assignments: [{
      id: 'asg/1', cohort_id: 'cohort a', kind: 'daily', skill: 'speaking', title: 'Made-up homework', content_id: 'topic-1',
      content_config: {}, status: 'published', recipient_scope: 'class', due_at: dueAt, created_at: '2026-12-20T10:00:00+00:00',
    }] }
    : { items: [] }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post: vi.fn(), patch, delete: vi.fn() } });
  render(<AdminClassHomework cohortId="cohort a" members={[]} refreshKey={0} onMutation={vi.fn()} />);

  await screen.findByText('Made-up homework');
  fireEvent.click(screen.getByRole('button', { name: 'Đổi hạn' }));
  const dialog = await screen.findByRole('dialog', { name: 'Đổi hạn nộp' });
  if (fill.date !== undefined) fireEvent.change(within(dialog).getByLabelText('Ngày hạn'), { target: { value: fill.date } });
  if (fill.time !== undefined) fireEvent.change(within(dialog).getByLabelText('Giờ hạn'), { target: { value: fill.time } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đổi hạn' }));

  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  expect(patch.mock.calls[0]).toEqual(['/admin/cohorts/cohort%20a/assignments/asg%2F1/due', {
    ...sent, expected_due_at: dueAt,
    confirm_rewrites: false, confirmed_flips: null, confirmed_opened_unsubmitted: null,
  }]);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Đổi hạn nộp' })).toBeNull());
});
