import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const getAdminCohortsMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: getAdminCohortsMock,
}));

vi.mock('@/components/exercise-book/exercise-book-entry', () => ({
  ExerciseBookAdminEntry: () => null,
}));

import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';
import type { Member } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail-types';

const MEMBERS: Member[] = [
  { student_id: 'st-1', student_code: 'HV01', name: 'An', user_id: 'u-1', sessions: 1, last_active: null, ai_cost_usd: 0 },
  { student_id: 'st-2', student_code: 'HV02', name: 'Bình', user_id: 'u-2', sessions: 0, last_active: null, ai_cost_usd: 0 },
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
  getAdminCohortsMock.mockReset();
  let seq = 0;
  vi.spyOn(crypto, 'randomUUID').mockImplementation(() => `00000000-0000-4000-8000-00000000000${++seq}` as `${string}-${string}-${string}-${string}-${string}`);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setupHomeworkApi({ skillCatalog }: { skillCatalog: 'course' | 'grammar' }) {
  const get = vi.fn(async (path: string) => {
    if (path.endsWith('/assignments')) return { assignments: [], reconcile_failed: false };
    if (path.endsWith('/course-banks')) {
      return {
        items: [{ id: 'bank-1', title: 'Course Bank 1', ready: true, already_given: false, lesson_no: 1 }],
      };
    }
    if (path === '/admin/grammar-diagnostic/catalog') {
      return [{ id: 'master30-quick', title: 'Grammar Quick 15', ready: true, already_given: false }];
    }
    if (path.includes('/speaking-topics')) {
      return { items: [{ id: 'topic-1', title: 'Education', ready: true, already_given: false }] };
    }
    return { items: [] };
  });
  const post = vi.fn(async () => ({ student_count: 2, unactivated_count: 0 }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post, patch: vi.fn(), delete: vi.fn() } });
  return { get, post, skillCatalog };
}

async function giveCourseHomeworkAsSubset() {
  fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));
  const dialog = await screen.findByRole('dialog', { name: 'Giao bài mới' });
  fireEvent.change(within(dialog).getByLabelText('Kỹ năng'), { target: { value: 'course' } });
  const contentSelect = await within(dialog).findByLabelText('Bộ bài tập');
  await waitFor(() => expect(within(contentSelect).getByText(/Course Bank 1/)).toBeTruthy());
  fireEvent.change(contentSelect, { target: { value: 'bank-1' } });
  fireEvent.change(within(dialog).getByLabelText('Tên bài giao'), { target: { value: 'Bài tập buổi 1' } });
  fireEvent.change(within(dialog).getByLabelText('Giao cho'), { target: { value: 'subset' } });
  fireEvent.click(within(dialog).getByLabelText('An'));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho 1 học viên' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Giao bài mới' })).toBeNull());
}

it('D-137 shows button only after successful give, filters same-course active cohorts sequentially, keeps retries idempotent, and handles 409', async () => {
  const { post } = setupHomeworkApi({ skillCatalog: 'course' });
  getAdminCohortsMock.mockResolvedValue({
    cohorts: [
      { id: 'cohort-a', name: 'Lớp A (hiện tại)', code_prefix: 'A', course_id: 'course-1', is_active: true },
      { id: 'cohort-b', name: 'Lớp B', code_prefix: 'B', course_id: 'course-1', is_active: true },
      { id: 'cohort-c', name: 'Lớp C', code_prefix: 'C', course_id: 'course-1', is_active: true },
      { id: 'cohort-d', name: 'Lớp D', code_prefix: 'D', course_id: 'course-1', is_active: true },
    ],
  });

  render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId="course-1"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );

  // Not shown before giving
  await screen.findByText('Chưa giao bài nào');
  expect(screen.queryByRole('button', { name: 'Giao bài này cho lớp khác' })).toBeNull();

  // Give to cohort-a (course bank -> attaches give_request_id #1)
  await giveCourseHomeworkAsSubset();
  expect(post).toHaveBeenCalledTimes(1);
  const origBody = post.mock.calls[0][1] as Record<string, unknown>;
  expect(origBody.student_ids).toEqual(['st-1']);
  expect(origBody.give_request_id).toBe('00000000-0000-4000-8000-000000000001');

  // Button now appears inside the success banner
  const openOtherBtn = screen.getByRole('button', { name: 'Giao bài này cho lớp khác' });
  fireEvent.click(openOtherBtn);

  expect(getAdminCohortsMock).toHaveBeenCalledWith({ isActive: true, courseId: 'course-1' });
  const modal = await screen.findByRole('dialog', { name: 'Giao bài này cho lớp khác' });
  expect(within(modal).queryByText(/Lớp A \(hiện tại\)/)).toBeNull();
  expect(within(modal).getByText(/Bài gốc giao theo nhóm; ở lớp khác sẽ giao cả lớp/)).toBeTruthy();

  // Select Lớp B (will succeed), Lớp C (will fail once then succeed on retry), Lớp D (409 "đã được giao")
  fireEvent.click(within(modal).getByLabelText(/Lớp B/));
  fireEvent.click(within(modal).getByLabelText(/Lớp C/));
  fireEvent.click(within(modal).getByLabelText(/Lớp D/));

  // Verify sequential execution using deferred promises
  const dB = deferred<{ student_count: number; unactivated_count: number }>();
  const dC = deferred<{ student_count: number; unactivated_count: number }>();
  const dD = deferred<{ student_count: number; unactivated_count: number }>();
  post.mockImplementationOnce(() => dB.promise);
  post.mockImplementationOnce(() => dC.promise);
  post.mockImplementationOnce(() => dD.promise);

  fireEvent.click(within(modal).getByRole('button', { name: 'Giao cho 3 lớp' }));
  // Only cohort-b POST has started while dB is unresolved
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect(post.mock.calls[1][0]).toBe('/admin/cohorts/cohort-b/assignments');

  dB.resolve({ student_count: 12, unactivated_count: 1 });
  await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
  expect(post.mock.calls[2][0]).toBe('/admin/cohorts/cohort-c/assignments');

  const cErr = Object.assign(new Error('Mạng gián đoạn'), { status: 500 });
  dC.reject(cErr);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(4));
  expect(post.mock.calls[3][0]).toBe('/admin/cohorts/cohort-d/assignments');

  const dup409 = Object.assign(new Error('Lớp này đã được giao bộ đề "Course Bank 1" rồi.'), { status: 409 });
  dD.reject(dup409);

  const statusRegion = await within(modal).findByRole('status');
  await waitFor(() => {
    expect(statusRegion.textContent).toContain('Lớp B: đã giao 12 học viên (1 chưa kích hoạt)');
    expect(statusRegion.textContent).toContain('Lớp C: Mạng gián đoạn');
    expect(statusRegion.textContent).toContain('Lớp D: đã có (Lớp này đã được giao bộ đề "Course Bank 1" rồi.)');
  });

  // Check bodies sent to B, C, D: student_ids=null, no recipient_scope, fresh distinct give_request_id != orig
  const bodyB = post.mock.calls[1][1] as Record<string, unknown>;
  const bodyC = post.mock.calls[2][1] as Record<string, unknown>;
  const bodyD = post.mock.calls[3][1] as Record<string, unknown>;
  for (const b of [bodyB, bodyC, bodyD]) {
    expect(b.student_ids).toBeNull();
    expect('recipient_scope' in b).toBe(false);
    expect(b.give_request_id).not.toBe(origBody.give_request_id);
  }
  expect(new Set([bodyB.give_request_id, bodyC.give_request_id, bodyD.give_request_id]).size).toBe(3);

  // Successful / 409-already checkboxes are locked disabled; only C has retry button
  expect((within(modal).getByLabelText(/Lớp B/) as HTMLInputElement).disabled).toBe(true);
  expect((within(modal).getByLabelText(/Lớp D/) as HTMLInputElement).disabled).toBe(true);
  expect(within(modal).getAllByRole('button', { name: 'Thử lại lớp này' })).toHaveLength(1);

  // Close and reopen the modal for the same lastGive -> B/D remain locked & C retry reuses the exact same give_request_id
  fireEvent.click(within(modal).getAllByRole('button', { name: 'Đóng' })[1]);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Giao bài này cho lớp khác' })).toBeNull());

  fireEvent.click(screen.getByRole('button', { name: 'Giao bài này cho lớp khác' }));
  const reopened = await screen.findByRole('dialog', { name: 'Giao bài này cho lớp khác' });
  await waitFor(() => expect((within(reopened).getByLabelText(/Lớp B/) as HTMLInputElement).disabled).toBe(true));
  expect((within(reopened).getByLabelText(/Lớp D/) as HTMLInputElement).disabled).toBe(true);
  const reopenedStatus = within(reopened).getByRole('status');
  expect(reopenedStatus.textContent).toContain('Lớp B: đã giao 12 học viên (1 chưa kích hoạt)');
  const retryButtons = within(reopened).getAllByRole('button', { name: 'Thử lại lớp này' });
  expect(retryButtons).toHaveLength(1);

  post.mockResolvedValueOnce({ student_count: 8, unactivated_count: 0 });
  fireEvent.click(retryButtons[0]);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(5));
  const retryCBody = post.mock.calls[4][1] as Record<string, unknown>;
  // Retry keeps the EXACT same give_request_id for Lớp C
  expect(retryCBody.give_request_id).toBe(bodyC.give_request_id);
  await waitFor(() => expect(reopenedStatus.textContent).toContain('Lớp C: đã giao 8 học viên'));
});

it('D-137 omits give_request_id when original give had none, filters strictly by courseId, and hides button when switching cohort', async () => {
  const { post } = setupHomeworkApi({ skillCatalog: 'grammar' });
  getAdminCohortsMock.mockResolvedValue({
    cohorts: [
      { id: 'cohort-b', name: 'Lớp B', code_prefix: null, course_id: 'course-2', is_active: true },
      { id: 'cohort-other-course', name: 'Lớp khác khoá', code_prefix: null, course_id: 'course-999', is_active: true },
    ],
  });

  const { rerender } = render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId="course-2"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );
  await screen.findByText('Chưa giao bài nào');

  fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));
  const dialog = await screen.findByRole('dialog', { name: 'Giao bài mới' });
  fireEvent.change(within(dialog).getByLabelText('Kỹ năng'), { target: { value: 'grammar' } });
  const contentSelect = await within(dialog).findByLabelText('Đề');
  await waitFor(() => expect(within(contentSelect).getByText(/Grammar Quick 15/)).toBeTruthy());
  fireEvent.change(contentSelect, { target: { value: 'master30-quick' } });
  fireEvent.change(within(dialog).getByLabelText('Tên bài giao'), { target: { value: 'Grammar Quick' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho cả lớp' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Giao bài mới' })).toBeNull());

  expect('give_request_id' in (post.mock.calls[0][1] as Record<string, unknown>)).toBe(false);

  fireEvent.click(screen.getByRole('button', { name: 'Giao bài này cho lớp khác' }));
  expect(getAdminCohortsMock).toHaveBeenCalledWith({ isActive: true, courseId: 'course-2' });
  const modal = await screen.findByRole('dialog', { name: 'Giao bài này cho lớp khác' });
  expect(within(modal).queryByText(/Lớp khác khoá/)).toBeNull();
  fireEvent.click(within(modal).getByLabelText('Lớp B'));
  fireEvent.click(within(modal).getByRole('button', { name: 'Giao cho 1 lớp' }));

  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  const otherBody = post.mock.calls[1][1] as Record<string, unknown>;
  expect('give_request_id' in otherBody).toBe(false);
  expect('recipient_scope' in otherBody).toBe(false);
  expect(otherBody.student_ids).toBeNull();

  // Switching cohort hides the button
  rerender(
    <AdminClassHomework
      cohortId="cohort-b"
      courseId="course-2"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Giao bài này cho lớp khác' })).toBeNull());
});

it('D-137 keeps "Giao bài này cho lớp khác" hidden when cohort has no courseId', async () => {
  const { post } = setupHomeworkApi({ skillCatalog: 'grammar' });

  render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId={null}
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );
  await screen.findByText('Chưa giao bài nào');

  fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));
  const dialog = await screen.findByRole('dialog', { name: 'Giao bài mới' });
  fireEvent.change(within(dialog).getByLabelText('Kỹ năng'), { target: { value: 'grammar' } });
  const contentSelect = await within(dialog).findByLabelText('Đề');
  await waitFor(() => expect(within(contentSelect).getByText(/Grammar Quick 15/)).toBeTruthy());
  fireEvent.change(contentSelect, { target: { value: 'master30-quick' } });
  fireEvent.change(within(dialog).getByLabelText('Tên bài giao'), { target: { value: 'Grammar Quick' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho cả lớp' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Giao bài mới' })).toBeNull());

  expect(post).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Giao bài này cho lớp khác' })).toBeNull();
  expect(getAdminCohortsMock).not.toHaveBeenCalled();
});

it('D-137 snapshots resolved question_ids from canonical refresh when copying a random Speaking assignment', async () => {
  const { get, post } = setupHomeworkApi({ skillCatalog: 'course' });
  let createdAssignments: Array<Record<string, unknown>> = [];
  get.mockImplementation(async (path: string) => {
    if (path.endsWith('/assignments')) return { assignments: createdAssignments, reconcile_failed: false };
    if (path.includes('/speaking-topics')) {
      return { items: [{ id: 'topic-1', title: 'Education', ready: true, already_given: false }] };
    }
    return { items: [] };
  });
  post.mockImplementationOnce(async () => {
    createdAssignments = [
      {
        id: 'asg-speaking-1',
        cohort_id: 'cohort-a',
        kind: 'daily',
        skill: 'speaking',
        title: 'Education Part 1',
        content_id: 'topic-1',
        content_config: {
          topic: 'Education',
          mode: 'practice',
          part: 1,
          question_ids: ['q-101', 'q-102'],
        },
        status: 'published',
        recipient_scope: 'class',
        due_at: null,
        created_at: '2026-12-13T10:00:00Z',
      },
    ];
    return { id: 'asg-speaking-1', student_count: 2, unactivated_count: 0 };
  });

  getAdminCohortsMock.mockResolvedValue({
    cohorts: [
      { id: 'cohort-b', name: 'Lớp B', code_prefix: null, course_id: 'course-2', is_active: true },
    ],
  });

  render(
    <AdminClassHomework
      cohortId="cohort-a"
      courseId="course-2"
      members={MEMBERS}
      refreshKey={0}
      onMutation={vi.fn()}
    />,
  );
  await screen.findByText('Chưa giao bài nào');

  fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));
  const dialog = await screen.findByRole('dialog', { name: 'Giao bài mới' });
  const topicSelect = await within(dialog).findByLabelText('Chủ đề');
  await waitFor(() => expect(within(topicSelect).getByText(/Education/)).toBeTruthy());
  fireEvent.change(topicSelect, { target: { value: 'topic-1' } });
  fireEvent.change(within(dialog).getByLabelText('Tên bài giao'), { target: { value: 'Education Part 1' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho cả lớp' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Giao bài mới' })).toBeNull());

  expect(post).toHaveBeenCalledTimes(1);
  expect((post.mock.calls[0][1] as Record<string, unknown>).question_ids).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Giao bài này cho lớp khác' }));
  const modal = await screen.findByRole('dialog', { name: 'Giao bài này cho lớp khác' });
  fireEvent.click(within(modal).getByLabelText('Lớp B'));
  fireEvent.click(within(modal).getByRole('button', { name: 'Giao cho 1 lớp' }));

  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect(post.mock.calls[1][0]).toBe('/admin/cohorts/cohort-b/assignments');
  expect((post.mock.calls[1][1] as Record<string, unknown>).question_ids).toEqual(['q-101', 'q-102']);
});
