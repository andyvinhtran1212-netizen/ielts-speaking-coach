import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const { search } = vi.hoisted(() => ({ search: new URLSearchParams('status=reviewed') }));
const mockGetQueuePage = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => search,
}));
vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: unknown }) => children,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@local', role: 'admin' }),
}));
vi.mock('@/lib/admin-cohorts-api', () => ({ getAdminCohorts: async () => ({ cohorts: [] }) }));
vi.mock('@/lib/admin-writing-queue-api', () => ({
  getAdminWritingQueuePage: (...args: unknown[]) => mockGetQueuePage(...args),
}));

import { AdminWritingQueue } from '@/app/(authed-admin-writing-queue)/admin/writing/queue/admin-writing-queue';

const essay = (id: string) => ({
  id, student_id: `stu-${id}`, student_full_name: `Học viên ${id}`, student_code: `HV-${id}`,
  task_type: 'task2', status: 'reviewed', analysis_level: 3, selected_model: 'm', word_count: 260,
  created_at: '2026-12-15T00:00:00Z', delivered_at: null, error_message: null, sitting_id: null,
  is_self_practice: false, grading_skipped_at: null, band: 6, deadline: null, task1_image_missing: false,
});
const page = (...ids: string[]) => ({ items: ids.map(essay), total: ids.length, limit: 25, offset: 0, total_complete: true });

beforeAll(() => {
  if (typeof HTMLDialogElement !== 'undefined') {
    HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  }
});
afterEach(() => { cleanup(); vi.resetAllMocks(); delete (window as { api?: unknown }).api; });

async function deliverAll(post: ReturnType<typeof vi.fn>) {
  (window as unknown as { api: { post: typeof post } }).api = { post };
  render(<AdminWritingQueue />);
  await screen.findAllByText('Học viên a');
  fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn tất cả bài đang hiển thị' }));
  fireEvent.click(screen.getByRole('button', { name: 'Trả bài đã chọn' }));
  const dialog = await screen.findByRole('dialog');
  const buttons = Array.from(dialog.querySelectorAll('button'));
  fireEvent.click(buttons[buttons.length - 1]);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
}

describe('bulk deliver that fails part way', () => {
  it('counts from the reloaded queue, keeps only the remaining essays selected, closes the dialog', async () => {
    mockGetQueuePage.mockResolvedValueOnce(page('a', 'b', 'c')).mockResolvedValue(page('b', 'c'));
    await deliverAll(vi.fn().mockRejectedValue(Object.assign(new Error('HTTP 502'), { status: 502 })));
    await screen.findByText(/1 trong 3 bài không còn ở mục Chờ trả; 2 bài còn lại vẫn chọn sẵn/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getAllByRole('checkbox', { name: /^Chọn bài của/, checked: true })).toHaveLength(2);
  });

  it('counts after a lost connection too', async () => {
    mockGetQueuePage.mockResolvedValueOnce(page('a', 'b', 'c')).mockResolvedValue(page('c'));
    await deliverAll(vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await screen.findByText(/2 trong 3 bài không còn ở mục Chờ trả/);
  });

  it('keeps the read-back error when the deliver call itself was answered', async () => {
    mockGetQueuePage.mockResolvedValueOnce(page('a', 'b', 'c')).mockResolvedValue(page('c'));
    await deliverAll(vi.fn().mockResolvedValue({ delivered: ['a', 'b', 'c'], skipped: [], delivered_count: 3, skipped_count: 0 }));
    await waitFor(() => expect(document.body.textContent).toMatch(/1 bài vẫn còn ở|không xác nhận đầy đủ/));
    expect(document.body.textContent).not.toMatch(/Có lỗi giữa chừng/);
  });
});
