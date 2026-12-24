import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const navMock = vi.hoisted(() => ({
  router: { replace: vi.fn(), push: vi.fn() },
  params: new URLSearchParams(''),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => navMock.router,
  useSearchParams: () => navMock.params,
}));

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: unknown }) => children,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@local', role: 'admin' }),
}));

vi.mock('@/lib/admin-frame-redirect', () => ({
  redirectUnderAdminFrameV2: vi.fn(),
}));

import { AdminWritingInstructorQueue } from '@/app/(authed-admin-writing-instructor-queue)/admin/writing/instructor-queue/admin-writing-instructor-queue';
import { metadata } from '@/app/(authed-admin-writing-instructor-queue)/admin/writing/instructor-queue/page';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  delete (window as { aver?: unknown }).aver;
  sessionStorage.clear();
});

describe('K-D52-S101-INSTRUCTOR-QUEUE-H1 — destination page title & h1 sync', () => {
  it('renders "Hàng chờ giáo viên" as h1 and metadata.title while keeping action copy intact', async () => {
    expect(metadata.title).toBe('Hàng chờ giáo viên · Admin');

    const now = '2026-08-13T00:00:00Z';
    (window as unknown as { api: { get: ReturnType<typeof vi.fn> } }).api = {
      get: vi.fn().mockResolvedValue([
        {
          review: {
            id: 'r1',
            essay_id: 'e1',
            status: 'queued',
            claimed_by: null,
            claimed_at: null,
            delivered_at: null,
            instructor_note: null,
            created_at: now,
            updated_at: now,
          },
          essay_id: 'e1',
          student_email: 'hv1@local',
          student_level: 3,
          task_type: 'task2',
          submitted_at: now,
          age_hours: 10,
          is_overdue: false,
        },
        {
          review: {
            id: 'r2',
            essay_id: 'e2',
            status: 'claimed',
            claimed_by: 'admin-1',
            claimed_at: now,
            delivered_at: null,
            instructor_note: null,
            created_at: now,
            updated_at: now,
          },
          essay_id: 'e2',
          student_email: 'hv2@local',
          student_level: 4,
          task_type: 'task1_academic',
          submitted_at: now,
          age_hours: 4,
          is_overdue: false,
        },
      ]),
    };

    render(<AdminWritingInstructorQueue />);

    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1.textContent).toBe('Hàng chờ giáo viên');
    expect(screen.queryByText(/Hàng đợi Instructor/i)).toBeNull();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Nhận bài và mở' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Thả bài' })).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: 'Tải lại hàng chờ' })).toBeTruthy();
  });

  it('shows plain Vietnamese copy without jargon across queue, release dialog, claim_ack, reconcile, and 403 banners (#110)', async () => {
    const now = '2026-08-13T00:00:00Z';
    const forbidden = /canonical|fifo|claim|lane|snapshot|contract/i;
    const reportError = vi.fn();
    (window as unknown as { aver: { reportError: ReturnType<typeof vi.fn> } }).aver = { reportError };
    const validRows = [
      {
        review: {
          id: 'r1',
          essay_id: 'e1',
          status: 'queued',
          claimed_by: null,
          claimed_at: null,
          delivered_at: null,
          instructor_note: null,
          created_at: now,
          updated_at: now,
        },
        essay_id: 'e1',
        student_email: 'hv1@local',
        student_level: 3,
        task_type: 'task2',
        submitted_at: now,
        age_hours: 10,
        is_overdue: false,
      },
      {
        review: {
          id: 'r2',
          essay_id: 'e2',
          status: 'claimed',
          claimed_by: 'admin-1',
          claimed_at: now,
          delivered_at: null,
          instructor_note: null,
          created_at: now,
          updated_at: now,
        },
        essay_id: 'e2',
        student_email: 'hv2@local',
        student_level: 4,
        task_type: 'task1_academic',
        submitted_at: now,
        age_hours: 4,
        is_overdue: false,
      },
    ];
    const get = vi.fn().mockResolvedValueOnce([...validRows, { bad: true }]).mockResolvedValue(validRows);
    const post = vi.fn();
    (window as unknown as { api: { get: typeof get; post: typeof post } }).api = { get, post };

    const view = render(<AdminWritingInstructorQueue />);
    const claimBtn = await screen.findByRole('button', { name: 'Nhận bài và mở' });
    expect(claimBtn).toBeTruthy();
    expect(view.container.textContent || '').not.toMatch(forbidden);
    expect(screen.getByText(/mã: row_shape/)).toBeTruthy();
    // The report goes out in an effect after the rows are drawn, so on a busy machine it can land just after them.
    await waitFor(() => {
      expect(reportError).toHaveBeenCalledWith('instructor queue contract', {
        type: 'instructor_queue_contract',
        code: 'row_shape',
      });
    });

    // Open release dialog and confirm no jargon appears (check document.body to cover portals).
    fireEvent.click(screen.getByRole('button', { name: 'Thả bài' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeTruthy();
    expect(dialog.textContent || '').not.toMatch(forbidden);
    expect(document.body.textContent || '').not.toMatch(forbidden);
    fireEvent.click(screen.getByRole('button', { name: 'Giữ bài' }));

    // claim_ack contract mismatch surfaces short code and calls reportError once with zero PII.
    reportError.mockClear();
    post.mockResolvedValueOnce({ id: 'wrong' });
    fireEvent.click(claimBtn);
    await waitFor(() => {
      expect(screen.getByText(/mã: claim_ack/)).toBeTruthy();
    });
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledWith('instructor queue contract', {
      type: 'instructor_queue_contract',
      code: 'claim_ack',
    });
    expect((view.container.textContent || '').replace('(mã: claim_ack)', '')).not.toMatch(forbidden);

    // 403 release triggers reconcile without jargon.
    post.mockRejectedValueOnce({ status: 403, message: 'Không có quyền thả bài.' });
    fireEvent.click(screen.getByRole('button', { name: 'Thả bài' }));
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận thả bài' }));
    await waitFor(() => {
      expect(screen.getByText(/Máy chủ chưa xác nhận bạn đã thả bài/)).toBeTruthy();
    });
    expect(view.container.textContent || '').not.toMatch(forbidden);
    expect(screen.getByRole('button', { name: 'Đối chiếu lại' })).toBeTruthy();
  });

  it('shows plain Vietnamese banner when claim returns 403 (#110)', async () => {
    const now = '2026-08-13T00:00:00Z';
    const forbidden = /canonical|fifo|claim|lane|snapshot|contract/i;
    const get = vi.fn().mockResolvedValue([
      {
        review: {
          id: 'r1',
          essay_id: 'e1',
          status: 'queued',
          claimed_by: null,
          claimed_at: null,
          delivered_at: null,
          instructor_note: null,
          created_at: now,
          updated_at: now,
        },
        essay_id: 'e1',
        student_email: 'hv1@local',
        student_level: 3,
        task_type: 'task2',
        submitted_at: now,
        age_hours: 10,
        is_overdue: false,
      },
    ]);
    const post = vi.fn().mockRejectedValue({ status: 403, message: 'Không có quyền nhận bài.' });
    (window as unknown as { api: { get: typeof get; post: typeof post } }).api = { get, post };

    const view = render(<AdminWritingInstructorQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nhận bài và mở' }));
    await waitFor(() => {
      expect(screen.getByText('Không nhận được bài')).toBeTruthy();
    });
    expect(view.container.textContent || '').not.toMatch(forbidden);
  });
});
