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

// Real contracts: `GET /{exam}/roster` (staging) and mục 840's release, score-edit and analysis routes.
const rosterRow = (sittingId: string, reviewId: string, name: string, status: string) => ({
  sitting_id: sittingId, review_id: reviewId, student_name: name, sitting_status: 'all_submitted',
  listening: { score: 30, max: 40, band: 7 }, reading: { score: 28, max: 40, band: 6.5 },
  writing: { task1_wc: 160, task2_wc: 260, band: 6, band_is_final: true },
  speaking: { count: 1, band: 6, band_is_final: true },
  review_status: status, claimed: true, needs_retest: false, retest_flags: {}, retest_skills: [],
});
const ROSTER_FIXTURE = {
  roster: [rosterRow('s-1', 'rev-1', 'Nguyễn An', 'reviewed'), rosterRow('s-2', 'rev-2', 'Trần Bình', 'released')],
};
const REVIEW_FIXTURE = { review: { id: 'rev-2', status: 'released', final_bands: { listening: 6.5, reading: 6.5, writing: 6.0, overall: 6.5 } } };
const ANALYSIS_FIXTURE = {
  band_dist_min_papers: 5,
  band_distribution: { listening: null, reading: null, writing: null, speaking: null },
  band_median: { listening: null, reading: null, writing: null, speaking: null },
  top_wrong: { listening: null, reading: null },
  by_question_type: { listening: null, reading: null },
  pacing: [], vs_previous: null, writing_criteria_median: null, sources_failed: [],
};

const AUDIENCES_ON = { key: 'mock_exam_audiences', enabled: true };

/** Answers only routes the backend has; anything else is a 404, as on the server. */
function backendGet(url: string, flags: { key: string; enabled: boolean }[] = [AUDIENCES_ON]) {
  if (url === '/admin/mock-exams') return Promise.resolve(EXAM_FIXTURE);
  if (url === '/admin/mock-exams/ex-1/roster') return Promise.resolve(ROSTER_FIXTURE);
  if (url === '/admin/mock-exams/ex-1/analysis') return Promise.resolve(ANALYSIS_FIXTURE);
  if (url === '/admin/mock-reviews/rev-2') return Promise.resolve(REVIEW_FIXTURE);
  if (url === '/admin/runtime-flags') return Promise.resolve({ flags });
  return Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }));
}
const apiError = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, detail: { code, message } });

async function openRelease() {
  const openBtn = await screen.findByRole('button', { name: 'Trả kết quả…' });
  await waitFor(() => expect((openBtn as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(openBtn);
  fireEvent.change(screen.getByLabelText(/Gõ đúng tên kỳ thi/), { target: { value: 'IELTS Mock Tháng 12' } });
  return screen.getByRole('button', { name: 'Xác nhận trả kết quả' });
}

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
    getMock.mockImplementation((url: string) => (url === '/admin/runtime-flags' ? Promise.resolve({ flags: [AUDIENCES_ON] }) : Promise.resolve(EXAM_FIXTURE)));
    render(<MockExamDetail examId="ex-1" initialTab="cham" initialSittingId="s-1" />);
    const reused = await screen.findByTestId('reused-admin-mock-reviews');
    expect(reused.getAttribute('data-exam-id')).toBe('ex-1');
    expect(reused.getAttribute('data-embedded')).toBe('true');
    expect(reused.getAttribute('data-hide-bulk')).toBe('true');
  });

  it('shows insufficient analytics copy instead of 0, and no overall band, on phan-tich tab', async () => {
    getMock.mockImplementation((url: string) => backendGet(url));
    render(<MockExamDetail examId="ex-1" initialTab="phan-tich" />);
    const cells = await screen.findAllByText('Chưa đủ bài để tính');
    expect(cells.length).toBeGreaterThanOrEqual(5);
    expect(screen.queryByText('Overall')).toBeNull();
  });

  it('says an analysis source could not be read instead of "not enough papers"', async () => {
    getMock.mockImplementation((url: string) => (url.endsWith('/analysis')
      ? Promise.resolve({ ...ANALYSIS_FIXTURE, sources_failed: ['question_stats'] })
      : backendGet(url)));
    render(<MockExamDetail examId="ex-1" initialTab="phan-tich" />);
    expect(await screen.findByText(/Chưa đọc được phần này/)).toBeTruthy();
  });

  it('sends one full release request on double-click and rotates the key only on 409 release_in_progress', async () => {
    getMock.mockImplementation((url: string) => backendGet(url));
    postMock.mockRejectedValue(apiError(409, 'release_in_progress', 'Lần trả này đang chạy hoặc đã dừng giữa chừng.'));
    render(<MockExamDetail examId="ex-1" initialTab="tra-ket-qua" />);
    const confirmBtn = await openRelease();
    expect(screen.queryByText(/Trả cho người còn thiếu kỹ năng/)).toBeNull();
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await screen.findByText(/Đã tạo mã yêu cầu mới/);
    expect(postMock).toHaveBeenCalledTimes(1);
    const [url, body] = postMock.mock.calls[0];
    expect(url).toBe('/admin/mock-exams/ex-1/release');
    expect(body).toEqual({ mode: 'complete_only', confirm_title: 'IELTS Mock Tháng 12', request_key: expect.stringMatching(/^rel-/) });

    postMock.mockRejectedValue(new TypeError('Failed to fetch'));
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận trả kết quả' }));
    await screen.findByText('Failed to fetch');
    expect(postMock.mock.calls[1][1].request_key).not.toBe(body.request_key);
    // A lost response keeps the key: the retry must replay, not release again.
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận trả kết quả' }));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(3));
    expect(postMock.mock.calls[2][1].request_key).toBe(postMock.mock.calls[1][1].request_key);
  });

  it('names who was skipped and does not claim success when nobody was released', async () => {
    getMock.mockImplementation((url: string) => backendGet(url));
    postMock.mockResolvedValue({ released: 0, partial: 0, skipped: 1, skipped_items: [{ sitting_id: 's-1', reason: 'Chưa nhận bài.', reason_code: 'release_gate' }], replayed: false });
    render(<MockExamDetail examId="ex-1" initialTab="tra-ket-qua" />);
    fireEvent.click(await openRelease());
    expect(await screen.findByText('Trả kết quả: đã trả đủ cho 0 thí sinh, chưa trả cho 1.')).toBeTruthy();
    expect(screen.getByText('Nguyễn An').closest('li')?.textContent).toBe('Nguyễn An: Chưa nhận bài.');
  });

  it('offers the existing console when the release route is not available', async () => {
    getMock.mockImplementation((url: string) => backendGet(url));
    postMock.mockRejectedValue(apiError(409, 'audiences_disabled', 'Danh sách người thi mới chưa bật.'));
    render(<MockExamDetail examId="ex-1" initialTab="tra-ket-qua" />);
    fireEvent.click(await openRelease());
    const link = await screen.findByRole('link', { name: 'Mở bàn chấm hiện có để trả' });
    expect(link.getAttribute('href')).toBe('/admin/mock-tests?view=console&tab=review&exam_id=ex-1');
  });

  it('shows the partial option only when mock_partial_release is on', async () => {
    getMock.mockImplementation((url: string) => backendGet(url, [AUDIENCES_ON, { key: 'mock_partial_release', enabled: true }]));
    render(<MockExamDetail examId="ex-1" initialTab="tra-ket-qua" />);
    await openRelease();
    expect(await screen.findByLabelText(/Trả cho người còn thiếu kỹ năng/)).toBeTruthy();
  });

  it('edits a stored band by sitting, once per double-click, and keeps typed text through 409 and reload', async () => {
    let stored = 6.0;
    getMock.mockImplementation((url: string) => (url === '/admin/mock-reviews/rev-2'
      ? Promise.resolve({ review: { ...REVIEW_FIXTURE.review, final_bands: { ...REVIEW_FIXTURE.review.final_bands, writing: stored } } })
      : backendGet(url)));
    postMock.mockRejectedValue(apiError(409, 'score_edit_conflict', 'Điểm vừa được sửa ở nơi khác.'));

    render(<MockExamDetail examId="ex-1" initialTab="tra-ket-qua" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa điểm sau khi trả…' }));
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('6.5');
    // Speaking has no stored band, so it is not offered.
    expect(within(dialog).getAllByRole('option').map((o) => o.textContent)).toEqual(['Listening', 'Reading', 'Writing']);

    fireEvent.change(screen.getByLabelText('Kỹ năng cần sửa điểm'), { target: { value: 'writing' } });
    expect(await screen.findByText('Điểm trong bài chữa đã trả không đổi theo.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Lý do sửa điểm/), { target: { value: 'Phúc khảo chấm lại' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận sửa điểm' }));
    expect(await screen.findByText('Band mới đang trùng với band đang lưu.')).toBeTruthy();
    expect(postMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Band mới/), { target: { value: '7.5' } });
    const submitBtn = screen.getByRole('button', { name: 'Xác nhận sửa điểm' });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    await screen.findByText(/Chữ bạn đã gõ vẫn được giữ nguyên/);
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock).toHaveBeenCalledWith('/admin/mock-exams/sittings/s-2/score-edit', { skill: 'writing', new_band: 7.5, reason: 'Phúc khảo chấm lại' });

    stored = 7.0;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tải lại' }));
    expect(await within(dialog).findByText('7.0')).toBeTruthy();
    expect((screen.getByLabelText(/Band mới/) as HTMLInputElement).value).toBe('7.5');
    expect((screen.getByLabelText(/Lý do sửa điểm/) as HTMLTextAreaElement).value).toBe('Phúc khảo chấm lại');
    expect((screen.getByLabelText('Kỹ năng cần sửa điểm') as HTMLSelectElement).value).toBe('writing');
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

  it('shows release_incomplete warning and lets admin finish a half-finished release (841 + 874)', async () => {
    const LINE = 'Đã công bố nhưng học viên chưa xem được. Bấm công bố lại.';
    let stuck = true;
    getMock.mockImplementation((url: string) => {
      if (url === '/admin/mock-exams') return Promise.resolve(EXAM_FIXTURE);
      if (url === '/admin/mock-exams/ex-1/roster') {
        return Promise.resolve({
          roster: [{ ...rosterRow('s-2', 'rev-2', 'Trần Bình', 'released'), release_incomplete: stuck }],
        });
      }
      if (url === '/admin/mock-reviews/rev-2') {
        return Promise.resolve({
          review: { id: 'rev-2', sitting_id: 's-2', status: 'released', claimed_by: 'admin-1', ai_draft: {}, final_bands: { listening: 6.5, overall: 6.5 }, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '' },
          sitting: { id: 's-2', student_name: 'Trần Bình', status: stuck ? 'lrw_submitted' : 'released', speaking_session_ids: [] },
          release_incomplete: stuck,
          required_skills: ['listening'],
          blankable_skills: [],
          speaking_machine_bands: null,
        });
      }
      if (url === '/admin/runtime-flags') return Promise.resolve({ flags: [AUDIENCES_ON] });
      return Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }));
    });
    postMock.mockImplementation(async () => { stuck = false; return {}; });

    render(<MockExamDetail examId="ex-1" initialTab="tra-ket-qua" />);
    expect((await screen.findAllByText(LINE)).length).toBeGreaterThanOrEqual(1);
    const btn = screen.getByRole('button', { name: 'Công bố lại' });
    fireEvent.click(btn);
    fireEvent.click(btn);
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock).toHaveBeenCalledWith('/admin/mock-reviews/rev-2/release', { channel: 'in_app' });
    expect(await screen.findByText('Đã công bố kết quả cho học viên.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Công bố lại' })).toBeNull();
  });

  it('does not report success when re-read still has release_incomplete true', async () => {
    const LINE = 'Đã công bố nhưng học viên chưa xem được. Bấm công bố lại.';
    getMock.mockImplementation((url: string) => {
      if (url === '/admin/mock-exams') return Promise.resolve(EXAM_FIXTURE);
      if (url === '/admin/mock-exams/ex-1/roster') {
        return Promise.resolve({
          roster: [{ ...rosterRow('s-2', 'rev-2', 'Trần Bình', 'released'), release_incomplete: true }],
        });
      }
      if (url === '/admin/mock-reviews/rev-2') {
        return Promise.resolve({
          review: { id: 'rev-2', sitting_id: 's-2', status: 'released', claimed_by: 'admin-1', ai_draft: {}, final_bands: { listening: 6.5, overall: 6.5 }, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '' },
          sitting: { id: 's-2', student_name: 'Trần Bình', status: 'lrw_submitted', speaking_session_ids: [] },
          release_incomplete: true,
          required_skills: ['listening'],
          blankable_skills: [],
          speaking_machine_bands: null,
        });
      }
      if (url === '/admin/runtime-flags') return Promise.resolve({ flags: [AUDIENCES_ON] });
      return Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }));
    });
    postMock.mockResolvedValue({});

    render(<MockExamDetail examId="ex-1" initialTab="tra-ket-qua" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Công bố lại' }));
    expect(await screen.findByText('Hệ thống không xác nhận thay đổi vừa yêu cầu.')).toBeTruthy();
    expect(screen.getAllByText(LINE).length).toBeGreaterThanOrEqual(1);
  });

  it('warns instead of claiming full success after bulk release when any row stays release_incomplete', async () => {
    const LINE = 'Đã công bố nhưng học viên chưa xem được. Bấm công bố lại.';
    getMock.mockImplementation((url: string) => {
      if (url === '/admin/mock-exams') return Promise.resolve(EXAM_FIXTURE);
      if (url === '/admin/mock-exams/ex-1/roster') {
        return Promise.resolve({
          roster: [
            rosterRow('s-1', 'rev-1', 'Nguyễn An', 'reviewed'),
            { ...rosterRow('s-2', 'rev-2', 'Trần Bình', 'released'), release_incomplete: true },
          ],
        });
      }
      if (url === '/admin/runtime-flags') return Promise.resolve({ flags: [AUDIENCES_ON] });
      return Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }));
    });
    postMock.mockResolvedValue({ released: 1, partial: 0, skipped: 0, skipped_items: [], replayed: false });

    render(<MockExamDetail examId="ex-1" initialTab="tra-ket-qua" />);
    fireEvent.click(await openRelease());
    expect(await screen.findByText(`Trả kết quả: đã trả đủ cho 1 thí sinh. ${LINE}`)).toBeTruthy();
  });

  it('wraps loading, error, and main views with av2-root via AdminV2Page (841 P2 UI)', async () => {
    let resolveExams!: (value: unknown) => void;
    getMock.mockImplementation((url: string) => (url === '/admin/runtime-flags'
      ? Promise.resolve({ flags: [AUDIENCES_ON] })
      : new Promise((resolve) => { resolveExams = resolve; })));
    const { container } = render(<MockExamDetail examId="ex-1" initialTab="de" />);
    expect(container.querySelector('main.av2-root')).toBeTruthy();

    resolveExams(EXAM_FIXTURE);
    await screen.findByRole('heading', { name: 'IELTS Mock Tháng 12' });
    expect(container.querySelector('main.av2-root')).toBeTruthy();

    cleanup();
    getMock.mockRejectedValue(new Error('Lỗi tải kỳ thi'));
    const errView = render(<MockExamDetail examId="ex-1" initialTab="de" />);
    await screen.findByText('Chưa mở được kỳ thi');
    expect(errView.container.querySelector('main.av2-root')).toBeTruthy();
  });

  it('renders partial release options in separate rows and localizes analysis cells/labels (841 P2 UI)', async () => {
    getMock.mockImplementation((url: string) => {
      if (url.endsWith('/analysis')) {
        return Promise.resolve({
          ...ANALYSIS_FIXTURE,
          band_median: { listening: 6.5, reading: null, writing: null, speaking: null },
          band_distribution: { listening: [{ band: 5.5, count: 1 }], reading: null, writing: null, speaking: null },
          top_wrong: { listening: [], reading: [] },
          by_question_type: {
            listening: [{ question_type: 'form completion', correct: 3, total: 5, rate: 0.6 }],
            reading: [{ question_type: 'true false not given', correct: 2, total: 4, rate: 0.5 }],
          },
        });
      }
      return backendGet(url, [AUDIENCES_ON, { key: 'mock_partial_release', enabled: true }]);
    });

    const { unmount } = render(<MockExamDetail examId="ex-1" initialTab="tra-ket-qua" />);
    await openRelease();
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(2);
    expect(radios[0].closest('label')?.className).toMatch(/releaseOption/);
    expect(radios[1].closest('label')?.className).toMatch(/releaseOption/);
    expect(radios[0].closest('label')).not.toBe(radios[1].closest('label'));
    unmount();

    render(<MockExamDetail examId="ex-1" initialTab="phan-tich" />);
    expect((await screen.findByText('6.5')).getAttribute('data-label')).toBe('Trung vị');
    expect(screen.getByText('5.5: 1 bài').getAttribute('data-label')).toBe('Phân bố band');
    expect(screen.getByText('Điền biểu mẫu: đúng 3/5')).toBeTruthy();
    expect(screen.getByText('Đúng / Sai / Không nêu: đúng 2/4')).toBeTruthy();
  });
});
