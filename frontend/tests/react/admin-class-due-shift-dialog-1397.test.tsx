import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: vi.fn(async () => ({ cohorts: [] })),
}));

vi.mock('@/components/exercise-book/exercise-book-entry', () => ({
  ExerciseBookAdminEntry: () => null,
}));

import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';
import {
  AdminClassDueShiftDialog,
  type DueShiftApplyResponse,
  type DueShiftPreviewResponse,
} from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-due-shift-dialog';
import type { Member } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail-types';

const MEMBERS: Member[] = [
  { student_id: 'st-1', student_code: 'HV01', name: 'An', user_id: 'u-1', sessions: 1, last_active: null, ai_cost_usd: 0 },
];

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
});

const PREVIEW_SAMPLE: DueShiftPreviewResponse = {
  cohort_id: 'c-1',
  shift_days: 7,
  from_date: '2027-01-25',
  to_date: '2027-02-08',
  total_count: 3,
  max_items: 20,
  too_many: false,
  items: [
    {
      kind: 'class',
      id: 'a-1',
      title: 'Reading 1',
      skill: 'reading',
      previous_due_at: '2027-02-03T12:00:00+00:00',
      new_due_at: '2027-02-10T12:00:00+00:00',
      min_previous_due_at: '2027-02-03T12:00:00+00:00',
      max_previous_due_at: '2027-02-03T12:00:00+00:00',
      mixed_deadlines: false,
      student_count: null,
      can_shift: true,
      reason: null,
      rows: null,
    },
    {
      kind: 'writing',
      id: 'wg-1',
      title: 'Writing Tuần 1',
      skill: 'writing',
      previous_due_at: null,
      new_due_at: null,
      min_previous_due_at: '2027-02-03T12:00:00+00:00',
      max_previous_due_at: '2027-02-05T12:00:00+00:00',
      mixed_deadlines: true,
      student_count: 14,
      can_shift: true,
      reason: null,
      rows: [
        { id: 'w-1', previous_due_at: '2027-02-03T12:00:00+00:00', new_due_at: '2027-02-10T12:00:00+00:00' },
        { id: 'w-2', previous_due_at: '2027-02-05T12:00:00+00:00', new_due_at: '2027-02-12T12:00:00+00:00' },
      ],
    },
    {
      kind: 'class',
      id: 'a-locked',
      title: 'Kiểm tra có giờ',
      skill: 'course',
      previous_due_at: '2027-02-04T12:00:00+00:00',
      new_due_at: '2027-02-11T12:00:00+00:00',
      min_previous_due_at: '2027-02-04T12:00:00+00:00',
      max_previous_due_at: '2027-02-04T12:00:00+00:00',
      mixed_deadlines: false,
      student_count: null,
      can_shift: false,
      reason: 'Không thể đổi hạn của bài kiểm tra có giới hạn thời gian sau khi học viên đã bắt đầu.',
      rows: null,
    },
  ],
};

it('hides trigger button when no open assignments exist and shows it when >= 1 exists', async () => {
  const get = vi.fn(async () => ({ assignments: [], reconcile_failed: false }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(), patch: vi.fn(), delete: vi.fn() } });
  const { rerender } = render(
    <AdminClassHomework cohortId="c-1" members={MEMBERS} refreshKey={0} onMutation={vi.fn()} />,
  );
  await waitFor(() => expect(get).toHaveBeenCalled());
  expect(screen.queryByRole('button', { name: 'Dời hạn nhiều bài' })).toBeNull();

  get.mockResolvedValue({
    assignments: [{
      id: 'a-1', cohort_id: 'c-1', title: 'Reading 1', skill: 'reading', status: 'published',
      due_at: '2099-02-03T12:00:00Z', recipient_scope: 'class', content_config: {},
      progress: { assigned: 1, submitted: 0, late: 0, missing: 0, no_account: 0, left: 0 },
    }],
    reconcile_failed: false,
  } as never);
  rerender(<AdminClassHomework cohortId="c-1" members={MEMBERS} refreshKey={1} onMutation={vi.fn()} />);
  expect(await screen.findByRole('button', { name: 'Dời hạn nhiều bài' })).toBeTruthy();
});

it('renders preview with mixed Writing deadlines, locked row, and ignores stale responses', async () => {
  const first = deferred<DueShiftPreviewResponse>();
  const second = deferred<DueShiftPreviewResponse>();
  const post = vi.fn()
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise);
  Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(), post, patch: vi.fn(), delete: vi.fn() } });

  render(<AdminClassDueShiftDialog open cohortId="c-1" onClose={vi.fn()} onApplied={vi.fn()} />);
  expect(screen.getByText('Bài Writing giao riêng từng em không nằm trong danh sách này.')).toBeTruthy();

  fireEvent.change(screen.getByLabelText('Dời muộn hơn (ngày)'), { target: { value: '10' } });
  second.resolve({ ...PREVIEW_SAMPLE, shift_days: 10 });
  expect(await screen.findByText('Reading 1')).toBeTruthy();
  expect(screen.getByText('Writing · 14 em')).toBeTruthy();
  expect(screen.getByText(/mỗi em dời thêm 10 ngày/)).toBeTruthy();
  expect(screen.getByText('Không thể đổi hạn của bài kiểm tra có giới hạn thời gian sau khi học viên đã bắt đầu.')).toBeTruthy();

  // Resolving stale first response must NOT overwrite the newer 10-day preview.
  first.resolve({ ...PREVIEW_SAMPLE, shift_days: 7 });
  await waitFor(() => expect(screen.getByText(/mỗi em dời thêm 10 ngày/)).toBeTruthy());
  expect(screen.getByRole('button', { name: 'Dời hạn 2 bài' })).toBeTruthy();
});

it('switches to Kiểm tra lại on lost reply and resends exact same body', async () => {
  const applyRes: DueShiftApplyResponse = {
    cohort_id: 'c-1',
    shift_days: 7,
    shifted_count: 1,
    partial_count: 1,
    not_shifted_count: 0,
    error_count: 0,
    audit_failed_count: 1,
    results: [
      { kind: 'class', id: 'a-1', title: 'Reading 1', status: 'shifted', reason: null, audit_logged: false },
      { kind: 'writing', id: 'wg-1', title: 'Writing Tuần 1', status: 'partial', reason: 'Đã dời 12/14 em, 2 em đã nộp nên giữ hạn cũ.', audit_logged: true },
    ],
  };
  const post = vi.fn()
    .mockResolvedValueOnce(PREVIEW_SAMPLE)
    .mockRejectedValueOnce(new Error('network drop'))
    .mockResolvedValueOnce(applyRes);
  const onApplied = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(), post, patch: vi.fn(), delete: vi.fn() } });

  render(<AdminClassDueShiftDialog open cohortId="c-1" onClose={vi.fn()} onApplied={onApplied} />);
  const submitBtn = await screen.findByRole('button', { name: 'Dời hạn 2 bài' });
  fireEvent.click(submitBtn);

  const retryBtn = await screen.findByRole('button', { name: 'Kiểm tra lại' });
  expect(screen.getByText(/Chưa nhận được trả lời/)).toBeTruthy();
  expect((screen.getByLabelText('Dời muộn hơn (ngày)') as HTMLInputElement).disabled).toBe(true);

  fireEvent.click(retryBtn);
  expect(await screen.findByText('Đã dời 1 bài. 1 bài chưa dời:')).toBeTruthy();
  expect(screen.getByText(/Đã dời 12\/14 em, 2 em đã nộp nên giữ hạn cũ\./)).toBeTruthy();
  expect(screen.getByText(/chưa ghi được vào nhật ký thao tác/)).toBeTruthy();
  expect(onApplied).toHaveBeenCalledTimes(1);

  // Exact same payload sent on retry!
  expect(post.mock.calls[1][0]).toBe('/admin/cohorts/c-1/due-shift');
  expect(post.mock.calls[2][0]).toBe('/admin/cohorts/c-1/due-shift');
  expect(post.mock.calls[2][1]).toEqual(post.mock.calls[1][1]);
});

it('disables primary button when more than 20 items are selected', async () => {
  const many: DueShiftPreviewResponse = {
    cohort_id: 'c-1',
    shift_days: 7,
    from_date: '2027-01-25',
    to_date: '2027-02-25',
    total_count: 21,
    max_items: 20,
    too_many: true,
    items: Array.from({ length: 21 }, (_, i) => ({
      kind: 'class',
      id: `a-${i}`,
      title: `Bài ${i}`,
      skill: 'reading',
      previous_due_at: '2027-02-03T12:00:00+00:00',
      new_due_at: '2027-02-10T12:00:00+00:00',
      min_previous_due_at: '2027-02-03T12:00:00+00:00',
      max_previous_due_at: '2027-02-03T12:00:00+00:00',
      mixed_deadlines: false,
      student_count: null,
      can_shift: true,
      reason: null,
      rows: null,
    })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(), post: vi.fn(async () => many), patch: vi.fn(), delete: vi.fn() } });
  render(<AdminClassDueShiftDialog open cohortId="c-1" onClose={vi.fn()} onApplied={vi.fn()} />);
  expect(await screen.findByText(/tối đa 20 bài mỗi lần/)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Dời hạn 21 bài' }) as HTMLButtonElement).disabled).toBe(true);
});

it('stays on Kiểm tra lại when the recheck itself is refused, never re-offering shifted items', async () => {
  const post = vi.fn()
    .mockResolvedValueOnce(PREVIEW_SAMPLE)
    .mockRejectedValueOnce(new Error('network drop'))
    .mockRejectedValueOnce(Object.assign(new Error('Phiên đăng nhập đã hết hạn.'), { status: 401 }))
    .mockResolvedValue(PREVIEW_SAMPLE);
  Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(), post, patch: vi.fn(), delete: vi.fn() } });

  render(<AdminClassDueShiftDialog open cohortId="c-1" onClose={vi.fn()} onApplied={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dời hạn 2 bài' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Kiểm tra lại' }));

  expect(await screen.findByText(/Phiên đăng nhập đã hết hạn/)).toBeTruthy();
  const retry = screen.getByRole('button', { name: 'Kiểm tra lại' });
  expect(screen.queryByRole('button', { name: /^Dời hạn/ })).toBeNull();
  // One preview only: the list was not reloaded under the lost request.
  expect(post.mock.calls.filter(([url]) => String(url).endsWith('/preview'))).toHaveLength(1);

  fireEvent.click(retry);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(4));
  expect(post.mock.calls[3]).toEqual(post.mock.calls[1]);
});
