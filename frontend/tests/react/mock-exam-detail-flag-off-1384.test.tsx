// Item 1384 (D-1841): behavior of MockExamDetail when `mock_exam_audiences`
// is off, slow, failing, or retried — using the real AdminMockReviews tree.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';
import { MockExamDetail } from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/[examId]/mock-exam-detail';

const AUDIENCES_ON = { key: 'mock_exam_audiences', enabled: true };
const FLAG_ERR_COPY = 'Chưa đọc được cấu hình kỳ thi, một số thẻ đang ẩn.';
const SCORE_EDIT_COPY = 'Sau khi công bố, muốn đổi band thì dùng nút “Sửa điểm sau khi trả…” ở thẻ Trả kết quả.';
const NO_SCORE_EDIT_COPY = 'Sau khi công bố, màn này không có chỗ sửa điểm.';

const makeExam = (over: Record<string, unknown> = {}) => ({
  id: 'ex-1',
  code: 'M1',
  title: 'Mock 1',
  status: 'published',
  exam_mode: 'sequential',
  exam_mode_v2: 'live',
  display_state: 'released',
  skills: ['listening'],
  listening_test_id: 'l-1',
  audience_count: 2,
  ...over,
});

const rosterRow = (id: string, name: string, status: string) => ({
  sitting_id: `sit-${id}`,
  review_id: `rev-${id}`,
  student_name: name,
  sitting_status: 'lrw_submitted',
  listening: { score: 30, max: 40, band: 7 },
  reading: { score: null, max: null, band: null },
  writing: { task1_wc: null, task2_wc: null, task1_essay_id: null, task2_essay_id: null, band: null, band_is_final: false },
  speaking: { count: 0, band: null, band_is_final: false },
  review_status: status,
  release_incomplete: false,
  claimed: true,
  needs_retest: false,
  retest_flags: {},
});

const REVIEW_1 = {
  review: { id: 'rev-1', sitting_id: 'sit-1', status: 'reviewed', claimed_by: 'admin-1', ai_draft: {}, final_bands: { listening: 7, overall: 7 }, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '' },
  sitting: { id: 'sit-1', student_name: 'Học viên A', status: 'lrw_submitted', speaking_session_ids: [] },
  release_incomplete: false,
  required_skills: ['listening'],
  blankable_skills: [],
  speaking_machine_bands: null,
};

const REVIEW_2 = {
  review: { id: 'rev-2', sitting_id: 'sit-2', status: 'released', claimed_by: 'admin-1', ai_draft: {}, final_bands: { listening: 6.5, overall: 6.5 }, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '' },
  sitting: { id: 'sit-2', student_name: 'Học viên B', status: 'released', speaking_session_ids: [] },
  release_incomplete: false,
  required_skills: ['listening'],
  blankable_skills: [],
  speaking_machine_bands: null,
};

const EMPTY_ANALYSIS = {
  band_dist_min_papers: 5,
  band_distribution: { listening: null, reading: null, writing: null, speaking: null },
  band_median: { listening: null, reading: null, writing: null, speaking: null },
  top_wrong: { listening: null, reading: null },
  by_question_type: { listening: null, reading: null },
  pacing: [],
  vs_previous: null,
  writing_criteria_median: null,
  sources_failed: [],
};

let asked: string[];
let releasedA: boolean;

function setupApi(opts: {
  exam?: Record<string, unknown>;
  flagsImpl?: () => Promise<unknown>;
  postImpl?: (path: string, body: unknown) => Promise<unknown>;
} = {}) {
  const exam = opts.exam ?? makeExam();
  const flagsImpl = opts.flagsImpl ?? (async () => ({ flags: [] }));
  const post = vi.fn(opts.postImpl ?? (async () => {
    releasedA = true;
    return { released: ['sit-1'], skipped: [] };
  }));
  const get = vi.fn(async (path: string) => {
    asked.push(path);
    if (path === '/admin/mock-exams') return { exams: [exam] };
    if (path === '/admin/runtime-flags') return flagsImpl();
    if (path.endsWith('/roster')) {
      return {
        roster: [
          rosterRow('1', 'Học viên A', releasedA ? 'released' : 'reviewed'),
          rosterRow('2', 'Học viên B', 'released'),
        ],
      };
    }
    if (path.endsWith('/retest-summary')) {
      return { total_sittings: 2, reviewed_sittings: 2, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
    }
    if (path === '/admin/mock-reviews/rev-1') return REVIEW_1;
    if (path === '/admin/mock-reviews/rev-2') return REVIEW_2;
    if (path.endsWith('/analysis')) return EMPTY_ANALYSIS;
    if (path.endsWith('/events')) return { items: [] };
    if (path.endsWith('/audience')) return { items: [], practice_overlap: null };
    if (path.endsWith('/live')) {
      return {
        exam: {
          id: 'ex-1', code: 'M1', title: 'Mock 1', exam_mode: 'retake', status: 'published',
          is_open: true, active_section: 'listening', configured_sections: ['listening'],
        },
        roster: { expected: 1, started: 1, not_started: [], off_roster: [] },
        sections: { listening: { submitted: 0, working: 1, absent: 0, missed: 0, expected: 1 } },
        students: [{
          user_id: 'u-1', sitting_id: 'sit-1', student_name: 'Học viên A', status: 'lrw_in_progress',
          started: true, in_roster: true, needs_retest: false,
          sections: { listening: { state: 'working', answered: 5, total: 40, submitted_at: null, last_activity_at: null, live: true, stalled: false } },
          speaking: { required: false, count: 0, completed_at: null },
          integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
        }],
        server_time: '2026-12-24T02:00:00Z',
      };
    }
    throw Object.assign(new Error(`unexpected GET ${path}`), { status: 404 });
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });
  return { get, post };
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
  asked = [];
  releasedA = false;
  window.history.replaceState(null, '', '/admin/mock-tests/ex-1');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('MockExamDetail — mock_exam_audiences flag off & resilience (1384)', () => {
  it('opens a released exam on Chấm with no error banner, zero flag-gated calls, and working bulk release when flag is off', async () => {
    const { post } = setupApi({ flagsImpl: async () => ({ flags: [] }) });
    render(<MockExamDetail examId="ex-1" />);

    await screen.findByLabelText('Chọn Học viên A');
    expect(screen.getByRole('tab', { name: 'Chấm' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('tab', { name: 'Thí sinh' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Phân tích' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Nhật ký' })).toBeNull();
    expect(screen.queryByText(FLAG_ERR_COPY)).toBeNull();
    expect(asked.filter((p) => /\/(analysis|events|audience)$/.test(p))).toEqual([]);
    expect(asked.filter((p) => p === '/admin/runtime-flags')).toHaveLength(1);

    // Bulk release inside Chấm works with flag off.
    fireEvent.click(screen.getByLabelText('Chọn Học viên A'));
    fireEvent.click(await screen.findByRole('button', { name: 'Trả kết quả (1)' }));
    const dialog = await screen.findByRole('dialog');
    // Publish dialog stays truthful because score edit still exists on Trả kết quả.
    expect(within(dialog).getByText(new RegExp(SCORE_EDIT_COPY))).toBeTruthy();
    expect(within(dialog).queryByText(new RegExp(NO_SCORE_EDIT_COPY))).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận công bố' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  });

  it('keeps score editing available when flag is off, and hides Cộng giờ on self-paced exams', async () => {
    setupApi({
      exam: makeExam({ display_state: 'running', exam_mode: 'retake', exam_mode_v2: 'self_paced' }),
      flagsImpl: async () => ({ flags: [] }),
    });
    const { unmount } = render(<MockExamDetail examId="ex-1" initialTab="tra-ket-qua" />);
    expect(await screen.findByRole('button', { name: 'Sửa điểm sau khi trả…' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Trả kết quả…' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Trả kết quả ở thẻ Chấm' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Sửa điểm sau khi trả…' }));
    expect(await within(screen.getByRole('dialog')).findByText('6.5')).toBeTruthy();
    unmount();

    render(<MockExamDetail examId="ex-1" initialTab="theo-doi" />);
    await screen.findByText('Học viên A');
    expect(screen.queryByRole('button', { name: 'Cộng giờ…' })).toBeNull();
  });

  it('keeps AdminMockReviews standalone publish copy accurate when canEditScoreAfterRelease is unset', async () => {
    setupApi({ flagsImpl: async () => ({ flags: [] }) });
    render(<AdminMockReviews examId="ex-1" embedded={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Học viên A' }));
    await screen.findByRole('heading', { name: 'Học viên A', level: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(new RegExp(NO_SCORE_EDIT_COPY))).toBeTruthy();
    expect(within(dialog).queryByText(new RegExp(SCORE_EDIT_COPY))).toBeNull();
  });

  it('opens a released exam on Phân tích when mock_exam_audiences is on', async () => {
    setupApi({ flagsImpl: async () => ({ flags: [AUDIENCES_ON] }) });
    render(<MockExamDetail examId="ex-1" />);
    await screen.findByRole('heading', { name: 'Phân tích sau thi' });
    expect(screen.getByRole('tab', { name: 'Phân tích' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Thí sinh' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Nhật ký' })).toBeTruthy();
  });

  it('does not call any flag-gated route while /admin/runtime-flags is still pending', async () => {
    let resolveFlags!: (value: unknown) => void;
    setupApi({
      flagsImpl: () => new Promise((resolve) => { resolveFlags = resolve; }),
    });
    render(<MockExamDetail examId="ex-1" initialTab="phan-tich" />);
    await waitFor(() => expect(asked).toContain('/admin/runtime-flags'));
    expect(asked.filter((p) => /\/(analysis|events|audience)$/.test(p))).toEqual([]);

    resolveFlags({ flags: [AUDIENCES_ON] });
    await screen.findByRole('heading', { name: 'Phân tích sau thi' });
    expect(asked.some((p) => p.endsWith('/analysis'))).toBe(true);
  });

  it('falls back to Chấm with warning notice when flag read times out', async () => {
    setupApi({
      flagsImpl: () => new Promise(() => { /* never settles */ }),
    });
    render(<MockExamDetail examId="ex-1" flagTimeoutMs={30} />);
    await screen.findByText(FLAG_ERR_COPY);
    expect(screen.getByRole('tab', { name: 'Chấm' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(asked.filter((p) => /\/(analysis|events|audience)$/.test(p))).toEqual([]);
  });

  it('shows hidden tabs after retrying a failed flag read, without jumping tabs or losing unsaved comment', async () => {
    let call = 0;
    setupApi({
      flagsImpl: async () => {
        call += 1;
        if (call === 1 || call === 2) throw new Error('network error');
        return { flags: [AUDIENCES_ON] };
      },
    });
    render(<MockExamDetail examId="ex-1" />);
    await screen.findByText(FLAG_ERR_COPY);
    expect(screen.getByRole('tab', { name: 'Chấm' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('tab', { name: 'Thí sinh' })).toBeNull();

    // Open Học viên A and type an unsaved marking comment.
    fireEvent.click(await screen.findByRole('button', { name: 'Học viên A' }));
    const comment = () => screen.getByRole('textbox', { name: /Nhận xét tổng cho học viên/ }) as HTMLTextAreaElement;
    await waitFor(() => expect(comment()).toBeTruthy());
    fireEvent.change(comment(), { target: { value: 'Giữ nguyên khi thử lại' } });

    // First retry fails: stays off, error notice stays, comment preserved.
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(call).toBe(2));
    expect(await screen.findByText(FLAG_ERR_COPY)).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Phân tích' })).toBeNull();
    expect(comment().value).toBe('Giữ nguyên khi thử lại');

    // Second retry succeeds: tabs appear, tab stays on Chấm, comment preserved.
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Phân tích' })).toBeTruthy());
    expect(screen.getByRole('tab', { name: 'Thí sinh' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Nhật ký' })).toBeTruthy();
    expect(screen.queryByText(FLAG_ERR_COPY)).toBeNull();
    expect(screen.getByRole('tab', { name: 'Chấm' }).getAttribute('aria-selected')).toBe('true');
    expect(comment().value).toBe('Giữ nguyên khi thử lại');
  });

  it.each(['phan-tich', 'nhat-ky', 'thi-sinh'])('redirects initial link to hidden tab %s to Chấm with zero gated calls', async (hiddenTab) => {
    setupApi({ flagsImpl: async () => ({ flags: [] }) });
    render(<MockExamDetail examId="ex-1" initialTab={hiddenTab} />);
    await screen.findByRole('button', { name: 'Học viên A' });
    expect(screen.getByRole('tab', { name: 'Chấm' }).getAttribute('aria-selected')).toBe('true');
    expect(asked.filter((p) => /\/(analysis|events|audience)$/.test(p))).toEqual([]);
  });
});
