import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews', () => ({
  AdminMockReviews: ({ examId, embedded, hideBulkRelease }: { examId: string; embedded: boolean; hideBulkRelease?: boolean }) => (
    <div data-testid="reused-admin-mock-reviews" data-exam-id={examId} data-embedded={String(embedded)} data-hide-bulk={String(Boolean(hideBulkRelease))}>
      Reused AdminMockReviews
    </div>
  ),
}));

import { MockExamDetail } from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/[examId]/mock-exam-detail';

const EXAM_FIXTURE = {
  exams: [
    {
      id: 'ex-1',
      code: 'MOCK-01',
      title: 'IELTS Mock Tháng 12',
      status: 'published',
      exam_mode: 'sequential',
      exam_mode_v2: 'live',
      skills: ['listening', 'reading', 'writing', 'speaking'],
      listening_test_id: 'l-1',
      reading_test_id: 'r-1',
      writing_task1_prompt_id: 'w-1',
      speaking_topic_set: { part1: [{ title: 'Home' }] },
      audience_count: 3,
      open_from: '2026-12-20T01:00:00Z',
      open_until: '2026-12-20T04:00:00Z',
    },
  ],
};

const ROSTER_FIXTURE = {
  items: [
    { sitting_id: 's-1', review_id: 'rev-1', student_name: 'Nguyễn An', status: 'reviewed', final_bands: { listening: 7.0, reading: 7.0, writing: 6.5, speaking: 6.5, overall: 7.0 } },
    { sitting_id: 's-2', review_id: 'rev-2', student_name: 'Trần Bình', status: 'released', final_bands: { listening: 6.5, reading: 6.5, writing: 6.0, speaking: 6.0, overall: 6.5 } },
  ],
};

describe('MockExamDetail Nhánh 2 (841 P2)', () => {
  const getMock = vi.fn();
  const postMock = vi.fn();

  beforeAll(() => {
    const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
    proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
    proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  });

  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
    (window as unknown as { api: unknown }).api = { get: getMock, post: postMock };
  });

  it('reuses AdminMockReviews with hideBulkRelease inside cham tab', async () => {
    getMock.mockResolvedValue(EXAM_FIXTURE);
    render(<MockExamDetail examId="ex-1" initialTab="cham" initialSittingId="s-1" />);
    const reused = await screen.findByTestId('reused-admin-mock-reviews');
    expect(reused.getAttribute('data-exam-id')).toBe('ex-1');
    expect(reused.getAttribute('data-embedded')).toBe('true');
    expect(reused.getAttribute('data-hide-bulk')).toBe('true');
  });

  it('shows insufficient analytics copy instead of 0 on phan-tich tab', async () => {
    getMock.mockImplementation((url: string) => {
      if (url === '/admin/mock-exams') return Promise.resolve(EXAM_FIXTURE);
      if (url.endsWith('/reviews')) return Promise.resolve(ROSTER_FIXTURE);
      return Promise.resolve({ items: [] });
    });
    render(<MockExamDetail examId="ex-1" initialTab="phan-tich" />);
    const cells = await screen.findAllByText('Chưa đủ bài để tính');
    expect(cells.length).toBeGreaterThanOrEqual(5);
  });

  it('hides partial release when flag off, sends 1 request on double-click, and rotates key only on 409 running', async () => {
    let releaseCalls = 0;
    const seenKeys: string[] = [];
    getMock.mockImplementation((url: string) => {
      if (url === '/admin/mock-exams') return Promise.resolve(EXAM_FIXTURE);
      if (url.endsWith('/reviews')) return Promise.resolve(ROSTER_FIXTURE);
      if (url === '/admin/runtime-flags') return Promise.resolve({ flags: [{ key: 'mock_exam_partial_release', enabled: false }] });
      return Promise.resolve({});
    });
    postMock.mockImplementation((url: string, body: { request_key: string }) => {
      if (url.endsWith('/release')) {
        releaseCalls += 1;
        seenKeys.push(body.request_key);
        return Promise.reject(Object.assign(new Error('Đợt trả đang chạy'), { status: 409 }));
      }
      return Promise.resolve({});
    });

    render(<MockExamDetail examId="ex-1" initialTab="tra-ket-qua" />);
    const openBtn = await screen.findByRole('button', { name: 'Trả kết quả…' });
    await waitFor(() => expect((openBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(openBtn);
    expect(screen.queryByText(/Trả cho người còn thiếu kỹ năng/)).toBeNull();

    const confirmInput = screen.getByLabelText(/Gõ đúng tên kỳ thi/);
    fireEvent.change(confirmInput, { target: { value: 'IELTS Mock Tháng 12' } });
    const confirmBtn = screen.getByRole('button', { name: 'Xác nhận trả kết quả' });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(releaseCalls).toBe(1));
    expect(seenKeys[0]).toMatch(/^rel-/);

    // Next attempt after 409 "đang chạy" uses a rotated request key.
    await screen.findByText(/Đã tạo mã yêu cầu mới/);
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận trả kết quả' }));
    await waitFor(() => expect(releaseCalls).toBe(2));
    expect(seenKeys[1]).not.toBe(seenKeys[0]);
  });

  it('shows Writing/Speaking warning, guards double-click, and preserves typed text on 409', async () => {
    getMock.mockImplementation((url: string) => {
      if (url === '/admin/mock-exams') return Promise.resolve(EXAM_FIXTURE);
      if (url.endsWith('/reviews')) return Promise.resolve(ROSTER_FIXTURE);
      if (url === '/admin/runtime-flags') return Promise.resolve({ flags: [] });
      return Promise.resolve({});
    });
    postMock.mockRejectedValue(Object.assign(new Error('Xung đột phiên bản'), { status: 409 }));

    render(<MockExamDetail examId="ex-1" initialTab="tra-ket-qua" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa điểm sau khi trả…' }));

    fireEvent.change(screen.getByLabelText('Kỹ năng cần sửa điểm'), { target: { value: 'writing' } });
    expect(await screen.findByText('Điểm trong bài chữa đã trả không đổi theo.')).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Band mới/), { target: { value: '7.5' } });
    fireEvent.change(screen.getByLabelText(/Lý do sửa điểm/), { target: { value: 'Phúc khảo chấm lại' } });

    const submitBtn = screen.getByRole('button', { name: 'Xác nhận sửa điểm' });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));

    await screen.findByText(/Chữ bạn đã gõ vẫn được giữ nguyên/);
    expect((screen.getByLabelText(/Lý do sửa điểm/) as HTMLTextAreaElement).value).toBe('Phúc khảo chấm lại');
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Tải lại' })).toBeTruthy();
  });

  it('FR-151: shows per-student remaining time & current section columns when present on self_paced /live', async () => {
    const selfExam = {
      exams: [
        {
          id: 'ex-sp',
          code: 'SP-01',
          title: 'Mock Tự Làm',
          status: 'published',
          exam_mode: 'retake',
          exam_mode_v2: 'self_paced',
          skills: ['listening', 'reading'],
          listening_test_id: 'l-1',
          reading_test_id: 'r-1',
          audience_count: 1,
          open_from: '2026-12-20T01:00:00Z',
          open_until: '2026-12-30T04:00:00Z',
        },
      ],
    };
    const liveWithTiming = {
      exam: {
        id: 'ex-sp',
        code: 'SP-01',
        title: 'Mock Tự Làm',
        status: 'published',
        exam_mode: 'retake',
        exam_mode_v2: 'self_paced',
        is_open: true,
        active_section: 'reading',
        configured_sections: ['listening', 'reading'],
      },
      roster: { expected: 1, started: 1, not_started: [], off_roster: [] },
      sections: {
        listening: { submitted: 1, working: 0, absent: 0, missed: 0, expected: 1 },
        reading: { submitted: 0, working: 1, absent: 0, missed: 0, expected: 1 },
      },
      students: [
        {
          user_id: 'u-1',
          sitting_id: 's-1',
          student_name: 'Lê Minh',
          status: 'in_progress',
          started: true,
          in_roster: true,
          needs_retest: false,
          sections: {
            listening: { state: 'submitted', answered: 40, total: 40, submitted_at: '2026-12-24T02:00:00Z', live: true, stalled: false },
            reading: { state: 'working', answered: 12, total: 40, submitted_at: null, live: true, stalled: false },
          },
          speaking: { required: false, count: 0, completed_at: null },
          integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
          section_time_left_seconds: 900,
          expected_end_at: '2026-12-24T03:00:00Z',
          current_section: 'reading',
          self_paced_state: 'in_progress',
        },
      ],
      server_time: '2026-12-24T02:45:00Z',
    };
    getMock.mockImplementation((url: string) => {
      if (url === '/admin/mock-exams') return Promise.resolve(selfExam);
      if (url.endsWith('/live')) return Promise.resolve(liveWithTiming);
      return Promise.resolve({ items: [] });
    });

    render(<MockExamDetail examId="ex-sp" initialTab="theo-doi" />);
    expect(await screen.findByText('Lê Minh')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Phần đang làm' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Còn lại' })).toBeTruthy();
    expect(screen.getByText('15:00')).toBeTruthy();
    expect(screen.getByText(/Hết giờ: 10:00/)).toBeTruthy();
  });

  it('FR-151: hides per-student timing columns when /live omits FR-151 fields (no 0 rendered)', async () => {
    const selfExam = {
      exams: [
        {
          id: 'ex-sp2',
          code: 'SP-02',
          title: 'Mock Tự Làm Không Cờ',
          status: 'published',
          exam_mode: 'retake',
          exam_mode_v2: 'self_paced',
          skills: ['listening', 'reading'],
          listening_test_id: 'l-1',
          reading_test_id: 'r-1',
          audience_count: 1,
          open_from: '2026-12-20T01:00:00Z',
          open_until: '2026-12-30T04:00:00Z',
        },
      ],
    };
    const liveWithoutTiming = {
      exam: {
        id: 'ex-sp2',
        code: 'SP-02',
        title: 'Mock Tự Làm Không Cờ',
        status: 'published',
        exam_mode: 'retake',
        exam_mode_v2: 'self_paced',
        is_open: true,
        active_section: 'listening',
        configured_sections: ['listening', 'reading'],
      },
      roster: { expected: 1, started: 1, not_started: [], off_roster: [] },
      sections: {
        listening: { submitted: 0, working: 1, absent: 0, missed: 0, expected: 1 },
        reading: { submitted: 0, working: 0, absent: 1, missed: 0, expected: 1 },
      },
      students: [
        {
          user_id: 'u-1',
          sitting_id: 's-1',
          student_name: 'Phạm Hà',
          status: 'in_progress',
          started: true,
          in_roster: true,
          needs_retest: false,
          sections: {
            listening: { state: 'working', answered: 5, total: 40, submitted_at: null, live: true, stalled: false },
            reading: { state: 'waiting', answered: null, total: 40, submitted_at: null, live: true, stalled: false },
          },
          speaking: { required: false, count: 0, completed_at: null },
          integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
        },
      ],
      server_time: '2026-12-24T02:45:00Z',
    };
    getMock.mockImplementation((url: string) => {
      if (url === '/admin/mock-exams') return Promise.resolve(selfExam);
      if (url.endsWith('/live')) return Promise.resolve(liveWithoutTiming);
      return Promise.resolve({ items: [] });
    });

    render(<MockExamDetail examId="ex-sp2" initialTab="theo-doi" />);
    expect(await screen.findByText('Phạm Hà')).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: 'Phần đang làm' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Còn lại' })).toBeNull();
  });
});
