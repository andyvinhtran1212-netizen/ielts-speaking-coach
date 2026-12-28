import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdminWritingRegradeRequests } from '@/app/(authed-admin-writing-regrade)/admin/writing/regrade-requests/admin-writing-regrade-requests';
import { canManualFulfillRegrade, normalizeRegradeRequest } from '@/lib/admin-writing-regrade-model.mjs';

const params = vi.hoisted(() => ({ value: new URLSearchParams() }));
const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useSearchParams: () => params.value,
  useRouter: () => ({ replace: vi.fn(), push }),
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));
beforeEach(() => {
  // jsdom has no modal dialogs (AdminV2Dialog renders native <dialog>).
  const dialog = HTMLDialogElement.prototype;
  dialog.showModal = function showModal() { this.setAttribute('open', ''); };
  dialog.close = function close() { this.removeAttribute('open'); };
});
afterEach(() => { cleanup(); push.mockReset(); });

const REQ = '00000000-0000-4000-8000-000000000885';
const ESSAY = '00000000-0000-4000-8000-000000000886';

const makeRow = (overrides: Record<string, unknown> = {}) => ({
  id: REQ,
  essay_id: ESSAY,
  status: 'pending',
  reason: 'Điểm thấp hơn mình nghĩ',
  student_name: 'Minh',
  student_code: 'S885',
  cohort_name: 'Lớp A',
  essay_task_type: 'task2',
  essay_prompt: 'Education and technology',
  essay_status: 'delivered',
  essay_delivered_at: '2026-12-22T10:00:00+00:00',
  essay_band: 6.0,
  admin_response: null,
  created_at: '2026-12-21T08:00:00+00:00',
  updated_at: '2026-12-21T08:00:00+00:00',
  actioned_at: null,
  fulfilled_at: null,
  ...overrides,
});

it('canManualFulfillRegrade requires pending + delivered + delivered_at after created_at', () => {
  const okRow = normalizeRegradeRequest(makeRow());
  expect(canManualFulfillRegrade(okRow)).toBe(true);

  const olderDelivery = normalizeRegradeRequest(makeRow({
    created_at: '2026-12-22T10:00:00+00:00',
    essay_delivered_at: '2026-12-21T08:00:00+00:00',
  }));
  expect(canManualFulfillRegrade(olderDelivery)).toBe(false);

  const reviewedRow = normalizeRegradeRequest(makeRow({ essay_status: 'reviewed' }));
  expect(canManualFulfillRegrade(reviewedRow)).toBe(false);

  const alreadyFulfilled = normalizeRegradeRequest(makeRow({ status: 'fulfilled' }));
  expect(canManualFulfillRegrade(alreadyFulfilled)).toBe(false);
});

it('shows manual fulfill banner & button when essay was re-delivered after request and calls mark-fulfilled', async () => {
  let current = makeRow();
  const get = vi.fn(async (path: string) => {
    if (path === '/admin/writing/regrade-requests') {
      return { requests: [current], capped: false, regrade_hours: 48, thresholds_failed: false };
    }
    if (path === `/admin/writing/regrade-requests/${REQ}`) return current;
    throw new Error(`Unexpected read: ${path}`);
  });
  const post = vi.fn(async () => {
    current = makeRow({ status: 'fulfilled', fulfilled_at: '2026-12-22T11:00:00+00:00' });
    return current;
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post, patch: vi.fn() } });
  render(<AdminWritingRegradeRequests />);

  expect(await screen.findByText('Bài đã được trả lại sau khi học viên gửi')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Xử lý' }));
  const btn = await screen.findByRole('button', { name: 'Đánh dấu đã chấm lại' });
  await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(btn);

  await screen.findByText(/Đã đánh dấu đã chấm lại/);
  expect(post).toHaveBeenCalledWith(`/admin/writing/regrade-requests/${REQ}/mark-fulfilled`, {});
});

it('hides manual fulfill button when delivered_at is before created_at (e.g. failed AI regrade)', async () => {
  const row = makeRow({
    created_at: '2026-12-22T10:00:00+00:00',
    essay_delivered_at: '2026-12-21T08:00:00+00:00',
  });
  const get = vi.fn(async (path: string) => {
    if (path === '/admin/writing/regrade-requests') {
      return { requests: [row], capped: false, regrade_hours: 48, thresholds_failed: false };
    }
    if (path === `/admin/writing/regrade-requests/${REQ}`) return row;
    throw new Error(`Unexpected read: ${path}`);
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(), patch: vi.fn() } });
  render(<AdminWritingRegradeRequests />);

  expect(await screen.findByText('Minh')).toBeTruthy();
  expect(screen.queryByText('Bài đã được trả lại sau khi học viên gửi')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Xử lý' }));
  await waitFor(() => expect((screen.getByLabelText(/Giữ nguyên điểm/) as HTMLInputElement).disabled).toBe(false));
  expect(screen.queryByRole('button', { name: 'Đánh dấu đã chấm lại' })).toBeNull();
});
