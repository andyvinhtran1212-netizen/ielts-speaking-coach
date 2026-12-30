// D-171 / MOCK-EMBED-MFA-BANNER-1: Vietnamese copy on /admin/writing/queue.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: 'status=reviewed', replace: vi.fn() }));
const apiMocks = vi.hoisted(() => ({
  getAdminCohorts: vi.fn(),
  getAdminWritingQueuePage: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ replace: nav.replace }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', role: 'admin' }),
}));
vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: (...args: unknown[]) => apiMocks.getAdminCohorts(...args),
}));
vi.mock('@/lib/admin-writing-queue-api', () => ({
  getAdminWritingQueuePage: (...args: unknown[]) => apiMocks.getAdminWritingQueuePage(...args),
}));

import { AdminWritingQueue } from '@/app/(authed-admin-writing-queue)/admin/writing/queue/admin-writing-queue';

const postMock = vi.fn();

beforeEach(() => {
  // jsdom has no modal dialogs.
  const dialog = HTMLDialogElement.prototype;
  dialog.showModal = function showModal() { this.setAttribute('open', ''); };
  dialog.close = function close() { this.removeAttribute('open'); };
  nav.search = 'status=reviewed';
  nav.replace.mockReset();
  apiMocks.getAdminCohorts.mockReset().mockResolvedValue({ cohorts: [] });
  apiMocks.getAdminWritingQueuePage.mockReset().mockResolvedValue({
    items: [],
    total: 0,
    limit: 25,
    offset: 0,
    total_complete: true,
  });
  postMock.mockReset();
  Object.assign(window, { api: { post: postMock, get: vi.fn() } });
});

afterEach(() => {
  cleanup();
});

describe('AdminWritingQueue Vietnamese copy (D-171)', () => {
  it('renders localized labels in empty queue without Lane, Deadline, canonical, or Backend', async () => {
    render(<AdminWritingQueue />);

    expect(await screen.findByText('Mục này đang trống')).toBeTruthy();
    expect(screen.getByText('Đang xem')).toBeTruthy();
    expect(screen.getByText('Đã quá hạn, chưa trả bài')).toBeTruthy();

    const text = document.body.textContent ?? '';
    expect(text).not.toContain('Lane hiện tại');
    expect(text).not.toContain('Lane này đang trống');
    expect(text).not.toContain('Deadline đã qua');
    expect(text).not.toContain('canonical');
    expect(text).not.toContain('Backend');
  });

  it('uses Hệ thống copy in bulk selection bar, confirm dialog, and skipped banner', async () => {
    apiMocks.getAdminWritingQueuePage
      .mockResolvedValueOnce({
        items: [
          {
            id: 'essay-1',
            status: 'reviewed',
            task_type: 'task2',
            word_count: 280,
            created_at: '2026-12-14T10:00:00Z',
            student_full_name: 'An Nguyễn',
          },
          {
            id: 'essay-2',
            status: 'reviewed',
            task_type: 'task2',
            word_count: 290,
            created_at: '2026-12-14T11:00:00Z',
            student_full_name: 'Bình Trần',
          },
        ],
        total: 2,
        limit: 25,
        offset: 0,
        total_complete: true,
      })
      .mockResolvedValueOnce({
        items: [],
        total: 0,
        limit: 25,
        offset: 0,
        total_complete: true,
      });
    postMock.mockResolvedValueOnce({
      delivered: ['essay-1'],
      skipped: [{ id: 'essay-2' }],
      delivered_count: 1,
      skipped_count: 1,
    });

    render(<AdminWritingQueue />);
    expect(await screen.findByText('An Nguyễn')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Chọn tất cả bài đang hiển thị'));
    expect(screen.getByText('Hệ thống sẽ kiểm lại trạng thái từng bài.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('Backend');

    fireEvent.click(screen.getByRole('button', { name: 'Trả bài đã chọn' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/Hệ thống sẽ kiểm lại từng bài/)).toBeTruthy();
    expect(dialog.textContent).not.toContain('Backend');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Trả bài đã chọn' }));
    expect(
      await screen.findByText('Đã trả 1 bài; 1 bài bị hệ thống bỏ qua vì không còn ở trạng thái đã duyệt.'),
    ).toBeTruthy();
  });
});
