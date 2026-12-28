import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MOCK_WORKFLOW_STEPS } from '@/components/admin/mock-workflow';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-mrr-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

function makeRow(id: string, reviewStatus: string, essay = false) {
  return {
    sitting_id: `sit-${id}`,
    review_id: `rev-${id}`,
    student_name: `Học viên ${id}`,
    sitting_status: 'all_submitted',
    listening: { score: 30, max: 40, band: 7 },
    reading: { score: 28, max: 40, band: 6.5 },
    writing: { task1_wc: 160, task2_wc: 260, task1_essay_id: essay ? `essay-${id}` : null, task2_essay_id: null, band: null, band_is_final: false },
    speaking: { count: 0, band: null, band_is_final: false },
    review_status: reviewStatus,
    claimed: reviewStatus !== 'queued',
    needs_retest: false,
    retest_flags: {},
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S076-MOCK-REVIEWS-LABELS — localized AdminMockReviews batch/release copy', () => {
  it('renders localized bulk claim skips, essay queue notice, and release dialog copy', async () => {
    const rows = [makeRow('1', 'queued', true), makeRow('2', 'queued'), makeRow('3', 'reviewed')];
    const get = vi.fn(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [{ id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published' }] };
      if (path.endsWith('/roster')) return { roster: rows };
      if (path.endsWith('/retest-summary')) return { total_sittings: 3, reviewed_sittings: 1, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
      return {};
    });
    const post = vi.fn(async (path: string) => {
      if (path.endsWith('/bulk-claim')) return { claimed: ['sit-1'], skipped: [] };
      if (path.endsWith('/writing/bulk-grade')) return { queued: ['sit-1'], skipped: [], short: [], retest_skipped: [] };
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminMockReviews examId="exam-1" embedded={false} />);

    fireEvent.click(await screen.findByLabelText('Chọn Học viên 1'));
    fireEvent.click(screen.getByLabelText('Chọn Học viên 2'));
    fireEvent.click(screen.getByRole('button', { name: 'Nhận bài (2)' }));

    expect(await screen.findByText('Máy chủ xác nhận 0/2 bài đã nhận. 2 bài chưa được xác nhận; xem lý do bên dưới.')).toBeTruthy();
    expect(screen.getByText(/Xác nhận bước đầu thành công nhưng dữ liệu đọc lại chưa xác nhận\./)).toBeTruthy();
    expect(screen.getByText(/Máy chủ không trả kết quả cho lượt thi này\./)).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Chọn Học viên 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Đưa vào hàng chấm' }));
    expect(await screen.findByText('Đã xếp 1 bài viết vào hàng chấm · bỏ qua 0 đã xử lý · 0 bài quá ngắn · 0 lượt test lại.')).toBeTruthy();
    expect(screen.getByRole('status').className).toContain('is-success');

    fireEvent.click(screen.getByLabelText('Chọn Học viên 3'));
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả (1)' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Mỗi bài bị máy chủ từ chối sẽ được liệt kê theo lượt thi; màn hình chỉ báo thành công sau khi đọc lại trạng thái chuẩn.')).toBeTruthy();

    expect(screen.queryByText(/ACK thành công|canonical readback|cho sitting này|Backend xác nhận|essay vào hàng chấm|backend từ chối|theo sitting|trạng thái canonical/)).toBeNull();
  });

  it('says how many essays could not be queued', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [{ id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published' }] };
      if (path.endsWith('/roster')) return { roster: [makeRow('1', 'queued', true)] };
      if (path.endsWith('/retest-summary')) return { total_sittings: 1, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
      return {};
    });
    const post = vi.fn(async () => ({ queued: ['essay-1'], skipped: [], short: [], retest_skipped: [], failed: ['essay-2'] }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminMockReviews examId="exam-1" embedded={false} />);

    fireEvent.click(await screen.findByLabelText('Chọn Học viên 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Đưa vào hàng chấm' }));
    expect(await screen.findByText(/1 bài chưa xếp được do lỗi máy chủ; chọn lại và bấm đưa vào hàng chấm\./)).toBeTruthy();
    expect(screen.queryByText(/máy chấm lỗi/)).toBeNull();
  });

  it('tells the admin where to regrade machine-failed essays (1288)', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [{ id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published' }] };
      if (path.endsWith('/roster')) return { roster: [makeRow('1', 'queued', true), makeRow('2', 'queued', true), makeRow('3', 'reviewed', true)] };
      if (path.endsWith('/retest-summary')) return { total_sittings: 3, reviewed_sittings: 1, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
      return {};
    });
    const post = vi.fn(async () => ({
      queued: ['essay-1'],
      needs_regrade: ['essay-2'],
      skipped: ['essay-3'],
      short: [],
      retest_skipped: [],
      failed: [],
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminMockReviews examId="exam-1" embedded={false} />);

    fireEvent.click(await screen.findByLabelText('Chọn Học viên 1'));
    fireEvent.click(screen.getByLabelText('Chọn Học viên 2'));
    fireEvent.click(screen.getByLabelText('Chọn Học viên 3'));
    fireEvent.click(screen.getByRole('button', { name: 'Đưa vào hàng chấm' }));
    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toBe('Đã xếp 1 bài viết vào hàng chấm · bỏ qua 1 đã xử lý · 0 bài quá ngắn · 0 lượt test lại. 1 bài máy chấm lỗi: mở Hàng chờ chấm, tab Mock Writing, bài ghi "Chấm lỗi", rồi bấm Chấm lại trong bàn chấm.');
    expect(notice.className).toContain('is-error');
    expect(notice.textContent).not.toContain('chọn lại và bấm đưa vào hàng chấm');
    expect(notice.textContent).not.toContain('Lỗi chấm');
  });

  it('shows both messages when failed and needs_regrade both occur (1288)', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [{ id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published' }] };
      if (path.endsWith('/roster')) return { roster: [makeRow('1', 'queued', true)] };
      if (path.endsWith('/retest-summary')) return { total_sittings: 1, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
      return {};
    });
    const post = vi.fn(async () => ({
      queued: [],
      needs_regrade: ['essay-2', 'essay-3'],
      skipped: ['essay-4'],
      short: [],
      retest_skipped: [],
      failed: ['essay-5'],
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminMockReviews examId="exam-1" embedded={false} />);

    fireEvent.click(await screen.findByLabelText('Chọn Học viên 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Đưa vào hàng chấm' }));
    const notice = await screen.findByRole('alert');
    expect(notice.className).toContain('is-error');
    expect(notice.textContent).toContain('2 bài máy chấm lỗi: mở Hàng chờ chấm, tab Mock Writing, bài ghi "Chấm lỗi", rồi bấm Chấm lại trong bàn chấm.');
    expect(notice.textContent).toContain('1 bài chưa xếp được do lỗi máy chủ; chọn lại và bấm đưa vào hàng chấm.');
  });

  it('shows localized batch reconciliation warning and post-catch readback error', async () => {
    let failRoster = false;
    const rows = [makeRow('1', 'queued')];
    const get = vi.fn(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [{ id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published' }] };
      if (path.endsWith('/roster')) {
        if (failRoster) throw new Error('503');
        return { roster: rows };
      }
      if (path.endsWith('/retest-summary')) return { total_sittings: 1, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
      return {};
    });
    const post = vi.fn()
      .mockResolvedValueOnce({ claimed: ['sit-1'], skipped: [] })
      .mockRejectedValueOnce(new Error('Batch failed.'));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminMockReviews examId="exam-1" embedded={false} />);

    fireEvent.click(await screen.findByLabelText('Chọn Học viên 1'));
    failRoster = true;
    fireEvent.click(screen.getByRole('button', { name: 'Nhận bài (1)' }));
    expect(await screen.findByText('Máy chủ có thể đã ghi đợt xử lý nhưng chưa đọc lại được trạng thái chuẩn. Không bấm lại; tải lại để đối chiếu.')).toBeTruthy();

    failRoster = false;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại bảng lớp' }));
    fireEvent.click(await screen.findByLabelText('Chọn Học viên 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Nhận bài (1)' }));
    expect(await screen.findByText('Batch failed. Đã đọc lại bảng lớp chuẩn; không tự gửi lại hàng loạt.')).toBeTruthy();
    expect(screen.queryByText(/ghi batch|bảng canonical|gửi lại batch/)).toBeNull();
  });

  it('renders shared workflow bar with review steps current and removes internal jargon (#132)', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [{ id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published' }] };
      if (path.endsWith('/roster')) return { roster: [makeRow('1', 'claimed')] };
      if (path.endsWith('/retest-summary')) return { total_sittings: 1, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminMockReviews examId="exam-1" embedded={false} />);

    expect(screen.getByRole('heading', { name: 'Nhận bài, chấm nháp & trả kết quả' })).toBeTruthy();
    expect(screen.getByText('Nhận hồ sơ cho giám khảo, đối chiếu từng kỹ năng, chốt band; chỉ trả kết quả khi hệ thống đã xác nhận.')).toBeTruthy();
    expect(screen.getByText('Đang tải bảng lớp…')).toBeTruthy();

    const workflow = screen.getByRole('navigation', { name: 'Quy trình vận hành đề thi' });
    for (const [number, label, description] of MOCK_WORKFLOW_STEPS) {
      expect(within(workflow).getByText(number)).toBeTruthy();
      expect(within(workflow).getByText(label)).toBeTruthy();
      expect(within(workflow).getByText(description)).toBeTruthy();
    }
    const currentSteps = Array.from(workflow.querySelectorAll('.aop-workflow__step.is-current b')).map((el) => el.textContent);
    expect(currentSteps).toEqual(['05', '06']);

    expect(await screen.findByText('đã nhận hoặc đang sửa')).toBeTruthy();
    expect(screen.queryByText(/Publish & gán lớp|Phòng live|Sweep & đối chiếu|Công bố canonical|backend xác nhận|Claim hồ sơ|đã claim hoặc đang sửa|Đang tải bảng lớp canonical|Đang tải hồ sơ canonical|có provenance|quyền claim/)).toBeNull();
  });

  it('shows localized writing start-grading readback error without essay/job jargon (#138 M1)', async () => {
    let statusCalls = 0;
    const get = vi.fn(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [{ id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published' }] };
      if (path.endsWith('/roster')) return { roster: [makeRow('1', 'claimed', true)] };
      if (path.endsWith('/retest-summary')) return { total_sittings: 1, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
      if (path === '/admin/mock-reviews/rev-1') {
        return {
          review: { id: 'rev-1', sitting_id: 'sit-1', status: 'claimed', claimed_by: 'admin-mrr-1', ai_draft: {}, final_bands: {}, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '' },
          sitting: { id: 'sit-1', student_name: 'Học viên 1', status: 'all_submitted', listening_attempt_id: null, reading_attempt_id: null, essay_task1_id: 'essay-1', essay_task2_id: null, speaking_session_ids: [], writing_submission: {} },
          required_skills: ['listening', 'reading', 'writing', 'speaking'],
          blankable_skills: [],
        };
      }
      if (path === '/admin/writing/essays/essay-1/status') {
        statusCalls += 1;
        if (statusCalls === 1) return { status: 'pending' };
        throw new Error('503');
      }
      return {};
    });
    const post = vi.fn(async () => ({ ok: true }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminMockReviews examId="exam-1" embedded={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Học viên 1' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Writing' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu chấm' }));

    expect(await screen.findByText('Lệnh chấm có thể đã được nhận nhưng chưa đọc lại được trạng thái bài viết. Không bấm lại để tránh chấm hai lần.')).toBeTruthy();
    expect(screen.queryByText(/trạng thái essay|hai job/)).toBeNull();
  });
});
