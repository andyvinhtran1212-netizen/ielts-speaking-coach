// 788 · D-985 / D-1008: keep give_request_id per (cohort, content) across close/reopen,
// draft switches, and unrelated mutations; suppress false duplicate warning on lost-reply reload;
// and report replayed receipts clearly.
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

const LOST_REPLY_TEXT = 'Chưa nhận được trả lời, có thể bài đã giao rồi. Bấm Giao lần nữa mà không đổi nội dung thì hệ thống sẽ không giao hai lần.';

beforeEach(() => {
  getAdminCohortsMock.mockReset();
  let seq = 0;
  vi.spyOn(crypto, 'randomUUID').mockImplementation(
    () => `00000000-0000-4000-8000-00000000000${++seq}` as `${string}-${string}-${string}-${string}-${string}`,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setupApi({
  assignmentsRef = { current: [] as Array<Record<string, unknown>> },
}: {
  assignmentsRef?: { current: Array<Record<string, unknown>> };
} = {}) {
  const get = vi.fn(async (path: string) => {
    if (path.endsWith('/assignments')) {
      return { assignments: assignmentsRef.current, reconcile_failed: false };
    }
    if (path === '/admin/exam-content?kind=listening') {
      return {
        items: [
          { id: 'lis-a', title: 'Đề nghe A', status: 'published', is_public: true, cohort_ids: [] },
          { id: 'lis-b', title: 'Đề nghe B', status: 'published', is_public: true, cohort_ids: [] },
        ],
      };
    }
    if (path.includes('/speaking-topics')) {
      return { items: [{ id: 'tp-1', title: 'Education', ready: true }] };
    }
    return { items: [] };
  });
  const post = vi.fn(async () => ({ id: 'asg-1', student_count: 5, unactivated_count: 0 }));
  const patch = vi.fn(async () => ({ ok: true }));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get, getWith: get, post, patch, delete: vi.fn() },
  });
  return { get, post, patch, assignmentsRef };
}

const set = (dialog: HTMLElement, name: string, value: string) =>
  fireEvent.change(within(dialog).getByLabelText(name), { target: { value } });

async function openListeningEditor(contentId: string, title?: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));
  const dialog = await screen.findByRole('dialog', { name: 'Giao bài mới' });
  set(dialog, 'Kỹ năng', 'listening');
  await within(dialog).findByRole('option', { name: /Đề nghe A/ });
  set(dialog, 'Đề', contentId);
  if (title !== undefined) set(dialog, 'Tên bài giao', title);
  return dialog;
}

it('keeps request id across Cancel/reopen and lost-reply reload, suppresses duplicate warning, and shows replayed receipt', async () => {
  const assignmentsRef = { current: [] as Array<Record<string, unknown>> };
  const { get, post } = setupApi({ assignmentsRef });

  render(<AdminClassHomework cohortId="cohort-a" courseId="course-1" members={[]} refreshKey={0} onMutation={vi.fn()} />);
  await screen.findByText('Chưa giao bài nào');

  // First attempt loses reply (no HTTP status) AFTER server actually created the assignment
  post.mockImplementationOnce(async (_url: string, body: Record<string, unknown>) => {
    assignmentsRef.current = [{
      id: 'asg-lis-a',
      cohort_id: 'cohort-a',
      kind: 'daily',
      skill: 'listening',
      title: 'Đề nghe A',
      content_id: 'lis-a',
      content_config: { give_request_id: body.give_request_id },
      status: 'published',
      recipient_scope: 'class',
      due_at: null,
      created_at: '2026-12-24T03:00:00Z',
    }];
    throw new Error('Failed to fetch');
  });

  const dialog = await openListeningEditor('lis-a');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho cả lớp' }));

  const alert = await within(dialog).findByRole('alert');
  expect(alert.textContent).toBe(LOST_REPLY_TEXT);
  const firstReqId = (post.mock.calls[0][1] as Record<string, unknown>).give_request_id;
  expect(typeof firstReqId).toBe('string');

  // List was reloaded and duplicate warning is SUPPRESSED because the row has the SAME give_request_id
  await waitFor(() => {
    expect(get.mock.calls.filter(([path]) => path.endsWith('/assignments')).length).toBeGreaterThanOrEqual(2);
  });
  await waitFor(() => expect(screen.queryByText(/Giao thêm sẽ tạo thẻ thứ hai/)).toBeNull());

  // Cancel (close) dialog and reopen same content -> STILL reuses firstReqId
  fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Giao bài mới' })).toBeNull());

  const reopened = await openListeningEditor('lis-a');
  expect(within(reopened).queryByText(/Giao thêm sẽ tạo thẻ thứ hai/)).toBeNull();

  post.mockResolvedValueOnce({ id: 'asg-lis-a', student_count: 14, unactivated_count: 0, replayed: true });
  fireEvent.click(within(reopened).getByRole('button', { name: 'Giao cho cả lớp' }));

  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect((post.mock.calls[1][1] as Record<string, unknown>).give_request_id).toBe(firstReqId);
  await screen.findByText('Bài đã được giao từ lần trước cho 14 học viên.');
});

it('keeps separate request ids per content: A fails 500, switch to B, return to A sends A id; 4xx clears key', async () => {
  const { post } = setupApi();
  render(<AdminClassHomework cohortId="cohort-a" courseId="course-1" members={[]} refreshKey={0} onMutation={vi.fn()} />);
  await screen.findByText('Chưa giao bài nào');

  // A fails with 500 -> keep A's key
  post.mockRejectedValueOnce(Object.assign(new Error('Server busy'), { status: 500 }));
  const dialog = await openListeningEditor('lis-a');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho cả lớp' }));
  await within(dialog).findByText('Server busy');
  const idA = (post.mock.calls[0][1] as Record<string, unknown>).give_request_id;
  // A failed give leaves the box open with its button usable again.
  await waitFor(() => expect((within(dialog).getByRole('button', { name: 'Giao cho cả lớp' }) as HTMLButtonElement).disabled).toBe(false));

  // Switch to B and submit (succeeds) -> uses distinct idB
  set(dialog, 'Đề', 'lis-b');
  post.mockResolvedValueOnce({ id: 'asg-b', student_count: 6, unactivated_count: 0 });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho cả lớp' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Giao bài mới' })).toBeNull());
  const idB = (post.mock.calls[1][1] as Record<string, unknown>).give_request_id;
  expect(idB).not.toBe(idA);

  // Return to A -> STILL sends idA; 422 clears idA so a subsequent retry gets a new id
  const dialogA2 = await openListeningEditor('lis-a');
  post.mockRejectedValueOnce(Object.assign(new Error('Chưa đủ audio'), { status: 422 }));
  fireEvent.click(within(dialogA2).getByRole('button', { name: 'Giao cho cả lớp' }));
  await within(dialogA2).findByText('Chưa đủ audio');
  expect((post.mock.calls[2][1] as Record<string, unknown>).give_request_id).toBe(idA);

  post.mockResolvedValueOnce({ id: 'asg-a', student_count: 6, unactivated_count: 0 });
  fireEvent.click(within(dialogA2).getByRole('button', { name: 'Giao cho cả lớp' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(4));
  const idAAfter422 = (post.mock.calls[3][1] as Record<string, unknown>).give_request_id;
  expect(idAAfter422).not.toBe(idA);
  expect(idAAfter422).not.toBe(idB);
});

it('other-class network error keeps its give_request_id even after giving another primary assignment', async () => {
  const { post } = setupApi();
  getAdminCohortsMock.mockResolvedValue({
    cohorts: [
      { id: 'cohort-b', name: 'Lớp B', code_prefix: 'B', course_id: 'course-1', is_active: true },
    ],
  });

  render(<AdminClassHomework cohortId="cohort-a" courseId="course-1" members={[]} refreshKey={0} onMutation={vi.fn()} />);
  await screen.findByText('Chưa giao bài nào');

  // Give lis-a to cohort-a
  const d1 = await openListeningEditor('lis-a');
  fireEvent.click(within(d1).getByRole('button', { name: 'Giao cho cả lớp' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Giao bài mới' })).toBeNull());

  // Open "Giao bài này cho lớp khác" -> cohort-b fails with network error (no HTTP status)
  fireEvent.click(screen.getByRole('button', { name: 'Giao bài này cho lớp khác' }));
  const otherModal = await screen.findByRole('dialog', { name: 'Giao bài này cho lớp khác' });
  await within(otherModal).findByLabelText(/Lớp B/);
  fireEvent.click(within(otherModal).getByLabelText(/Lớp B/));
  post.mockRejectedValueOnce(new Error('Network down'));
  fireEvent.click(within(otherModal).getByRole('button', { name: 'Giao cho 1 lớp' }));

  const statusRegion = await within(otherModal).findByRole('status');
  await waitFor(() => expect(statusRegion.textContent).toContain(LOST_REPLY_TEXT));
  const firstCohortBId = (post.mock.calls[1][1] as Record<string, unknown>).give_request_id;
  expect(typeof firstCohortBId).toBe('string');

  // Close other-class modal and do unrelated primary give (lis-b) + reload
  fireEvent.click(within(otherModal).getAllByRole('button', { name: 'Đóng' })[1]);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Giao bài này cho lớp khác' })).toBeNull());

  const dB = await openListeningEditor('lis-b');
  fireEvent.click(within(dB).getByRole('button', { name: 'Giao cho cả lớp' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Giao bài mới' })).toBeNull());

  // Re-give lis-a to cohort-a, then open other-class modal and send to cohort-b -> MUST reuse firstCohortBId!
  const dA2 = await openListeningEditor('lis-a');
  fireEvent.click(within(dA2).getByRole('button', { name: 'Giao cho cả lớp' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Giao bài mới' })).toBeNull());

  fireEvent.click(screen.getByRole('button', { name: 'Giao bài này cho lớp khác' }));
  const otherModal2 = await screen.findByRole('dialog', { name: 'Giao bài này cho lớp khác' });
  await within(otherModal2).findByLabelText(/Lớp B/);
  fireEvent.click(within(otherModal2).getByLabelText(/Lớp B/));
  post.mockResolvedValueOnce({ id: 'asg-b-cohort', student_count: 10, unactivated_count: 0, replayed: true });
  fireEvent.click(within(otherModal2).getByRole('button', { name: 'Giao cho 1 lớp' }));

  await waitFor(() => expect(post).toHaveBeenCalledTimes(5));
  expect(post.mock.calls[4][0]).toBe('/admin/cohorts/cohort-b/assignments');
  expect((post.mock.calls[4][1] as Record<string, unknown>).give_request_id).toBe(firstCohortBId);
});
