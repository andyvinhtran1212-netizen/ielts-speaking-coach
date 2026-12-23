import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  useAdminProfile: () => ({ id: 'admin-747', email: 'admin@local', role: 'admin' }),
}));

vi.mock('@/lib/admin-frame-redirect', () => ({
  redirectUnderAdminFrameV2: vi.fn(),
}));

vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: vi.fn(async () => ({ cohorts: [{ id: 'c1', name: 'IELTS C1' }] })),
}));

import { AdminMockExams } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/admin-mock-exams';
import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';
import { AdminWritingInstructorQueue } from '@/app/(authed-admin-writing-instructor-queue)/admin/writing/instructor-queue/admin-writing-instructor-queue';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  sessionStorage.clear();
});

describe('Mục 747 · D-901 — admin uncertain-write and readback behavioral checks', () => {
  it('admin-mock-exams: reports uncertain state when readback fails after write, keeping write count at 1', async () => {
    let failExamsRead = false;
    const get = vi.fn(async (url: string) => {
      if (url === '/admin/mock-exams') {
        if (failExamsRead) throw new Error('503 Service Unavailable');
        return {
          exams: [
            {
              id: 'd1',
              code: 'DRAFT-747',
              title: 'Đề nháp 747',
              status: 'draft',
              exam_mode: 'sequential',
              is_open: false,
              active_section: 'not_started',
              cohort_id: 'c1',
            },
          ],
        };
      }
      return {};
    });
    const patch = vi.fn(async () => ({ id: 'd1', status: 'published' }));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch } });

    render(<AdminMockExams />);
    const publishBtn = await screen.findByRole('button', { name: 'Publish & sẵn sàng giao' });

    failExamsRead = true;
    fireEvent.click(publishBtn);

    expect(
      await screen.findByText('Yêu cầu có thể đã được ghi nhưng chưa xác nhận được trạng thái hệ thống. Không thao tác lại; tải lại trang để đối chiếu.'),
    ).toBeTruthy();
    expect(screen.queryByText(/Đã publish DRAFT-747/)).toBeNull();
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it('admin-mock-reviews: reports error and rereads roster when writing-not-applicable readback is still unfinalized', async () => {
    let rosterReads = 0;
    const unfinalizedRow = {
      sitting_id: 'sit-747',
      review_id: null,
      student_name: 'Học viên 747',
      sitting_status: 'lr_submitted',
      listening: { score: 30, max: 40, band: 7 },
      reading: { score: 28, max: 40, band: 6.5 },
      writing: { task1_wc: 0, task2_wc: 0, task1_essay_id: null, task2_essay_id: null, band: null, band_is_final: false },
      speaking: { count: 0, band: null, band_is_final: false },
      review_status: null,
      claimed: false,
      needs_retest: false,
      writing_not_applicable: false,
      writing_na_eligible: true,
      retest_flags: {},
    };
    const get = vi.fn(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [{ id: 'exam-747', code: 'M747', title: 'Mock 747', status: 'published' }] };
      if (path.endsWith('/roster')) {
        rosterReads += 1;
        return { roster: [unfinalizedRow] };
      }
      if (path.endsWith('/retest-summary')) {
        return { total_sittings: 1, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
      }
      return {};
    });
    const post = vi.fn(async () => ({ ok: true }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminMockReviews examId="exam-747" embedded={false} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Chốt L/R (Writing không áp dụng)' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Lý do (bắt buộc)'), { target: { value: 'Miễn Writing' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận chốt L/R' }));

    expect(
      await screen.findByText('Hệ thống không xác nhận lượt này đã được chốt. Bảng đã được đọc lại, hãy kiểm tra rồi thử lại.'),
    ).toBeTruthy();
    expect(screen.queryByText(/Đã chốt L\/R, Writing không áp dụng/)).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
    expect(rosterReads).toBeGreaterThanOrEqual(2);
  });

  it('admin-writing-instructor-queue: warns when claimed row already moved to delivered, reloads queue, and does not replay claim', async () => {
    const now = '2026-08-13T00:00:00Z';
    const makeRow = (status: string, claimedBy: string | null) => ({
      review: {
        id: 'r-747',
        essay_id: 'e-747',
        status,
        claimed_by: claimedBy,
        claimed_at: claimedBy ? now : null,
        delivered_at: status === 'delivered' ? now : null,
        instructor_note: null,
        created_at: now,
        updated_at: now,
      },
      essay_id: 'e-747',
      student_email: 'hv747@local',
      student_level: 3,
      task_type: 'task2',
      submitted_at: now,
      age_hours: 10,
      is_overdue: false,
    });

    const get = vi.fn()
      .mockResolvedValueOnce([makeRow('queued', null)])            // initial queue load
      .mockResolvedValueOnce([makeRow('delivered', 'admin-747')])  // reconcile readback
      .mockResolvedValue([makeRow('delivered', 'admin-747')]);     // queue reload
    const post = vi.fn(async () => ({ id: 'r-747', essay_id: 'e-747', status: 'claimed', claimed_by: 'admin-747' }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminWritingInstructorQueue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nhận bài và mở' }));

    await waitFor(() => {
      expect(screen.getByText('Bài đã sang bước khác')).toBeTruthy();
    });
    expect(screen.getByText(/Bài không còn chờ nhận\. Hàng chờ đã được tải lại\./)).toBeTruthy();
    expect(post).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(3);
  });
});
