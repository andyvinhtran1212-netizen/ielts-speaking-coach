// Mục 1396 (D-1857): behavioral tests for blank-Writing confirmation dialog
// on single-student finalize and "Đã nộp bài Viết nhưng chưa có band Viết" group
// in both single-student and bulk release dialogs (without duplicating blankWithDraft).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1396' }) }));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

const EXAM = 'exam-1396';
const ASK_TEXT = 'Em này đã nộp bài Viết nhưng ô band Viết đang trống. Chốt như vậy thì phiếu không có band Viết và Overall.';
const GROUP_NO_DRAFT = 'Đã nộp bài Viết nhưng chưa có band Viết:';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

const get = vi.fn();
const post = vi.fn();

const roster = [
  {
    sitting_id: 's-draft',
    review_id: 'r-draft',
    student_name: 'Học Viên Có Gợi Ý',
    sitting_status: 'all_submitted',
    listening: { score: 25, max: 40, band: 6 },
    reading: { score: 25, max: 40, band: 6 },
    writing: { task1_wc: 160, task2_wc: 260, task1_essay_id: 'e1', task2_essay_id: 'e2', band: 6.5, band_is_final: false },
    speaking: { count: 0, band: null, band_is_final: false },
    review_status: 'reviewed',
    claimed: true,
    needs_retest: false,
    writing_not_applicable: false,
    writing_pending: [],
    retest_flags: {},
    band_mismatches: [],
  },
  {
    sitting_id: 's-nodraft',
    review_id: 'r-nodraft',
    student_name: 'Học Viên Một Bài',
    sitting_status: 'all_submitted',
    listening: { score: 25, max: 40, band: 6 },
    reading: { score: 25, max: 40, band: 6 },
    writing: { task1_wc: 0, task2_wc: 250, task1_essay_id: null, task2_essay_id: 'e3', band: null, band_is_final: false },
    speaking: { count: 0, band: null, band_is_final: false },
    review_status: 'reviewed',
    claimed: true,
    needs_retest: false,
    writing_not_applicable: false,
    writing_pending: [],
    retest_flags: {},
    band_mismatches: [],
  },
];

const detailFor = (id: string, over: Record<string, unknown> = {}) => ({
  decision_version: 'a'.repeat(64),
  review: {
    id: id,
    sitting_id: id === 'r-draft' ? 's-draft' : 's-nodraft',
    status: 'claimed',
    claimed_by: 'admin-1396',
    final_bands: {},
    ai_draft: { listening: { band: 6 }, reading: { band: 6 } },
    per_skill_notes: {},
    examiner_comment_vi: 'Nhận xét giữ nguyên',
    retest_flags: {},
    band_mismatches: [],
    ...over,
  },
  sitting: {
    id: id === 'r-draft' ? 's-draft' : 's-nodraft',
    student_name: id === 'r-draft' ? 'Học Viên Có Gợi Ý' : 'Học Viên Một Bài',
    status: 'all_submitted',
    listening_attempt_id: null,
    reading_attempt_id: null,
    essay_task1_id: null,
    essay_task2_id: 'e3',
    speaking_session_ids: [],
    writing_submission: { task2: { text: 'Essay text', word_count: 250 } },
  },
  required_skills: ['listening', 'reading', 'writing'],
  blankable_skills: ['writing'],
  blankable_reasons: { writing: 'custom_writing' },
  speaking_machine_bands: null,
});

beforeEach(() => {
  window.api = { get, getWith: get, post } as unknown as typeof window.api;
  get.mockImplementation(async (path: string) => {
    if (path === '/admin/mock-exams') return { exams: [{ id: EXAM, code: 'M1', title: 'Mock 1', status: 'published' }] };
    if (path.endsWith('/roster')) return { roster };
    if (path.endsWith('/retest-summary')) {
      return { total_sittings: 2, reviewed_sittings: 2, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
    }
    if (path === '/admin/mock-reviews/r-nodraft') return detailFor('r-nodraft');
    if (path === '/admin/mock-reviews/r-draft') return detailFor('r-draft');
    throw new Error(`unexpected GET ${path}`);
  });
});

afterEach(() => {
  cleanup();
  get.mockReset();
  post.mockReset();
});

describe('AdminMockReviews (1396 / D-1857)', () => {
  it('asks before saving blank submitted Writing; back writes nothing and keeps text; confirm writes once', async () => {
    render(<AdminMockReviews examId={EXAM} embedded={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Học Viên Một Bài' }));
    await screen.findByText('Chốt band & trả kết quả');

    fireEvent.change(screen.getByLabelText('Nhận xét tổng cho học viên'), { target: { value: 'Giữ nguyên chữ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));

    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(ASK_TEXT);
    expect(post).not.toHaveBeenCalled();

    // Default safe button: "Quay lại nhập band" -> writes nothing, keeps typed values.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Quay lại nhập band' }));
    expect(post).not.toHaveBeenCalled();
    expect((screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement).value).toBe('Giữ nguyên chữ');

    // Reopen and confirm "Chốt không có band Viết" -> writes exactly once.
    post.mockResolvedValueOnce({ status: 'reviewed' });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Chốt không có band Viết' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  });

  it('asks when clearing an already saved Writing band, but does NOT ask when already finalised blank', async () => {
    // Already finalised blank -> saves directly without dialog.
    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [{ id: EXAM, code: 'M1', title: 'Mock 1', status: 'published' }] };
      if (path.endsWith('/roster')) return { roster };
      if (path.endsWith('/retest-summary')) {
        return { total_sittings: 2, reviewed_sittings: 2, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
      }
      if (path === '/admin/mock-reviews/r-nodraft') {
        return detailFor('r-nodraft', { status: 'reviewed', final_bands: { listening: 6, reading: 6 } });
      }
      throw new Error(`unexpected GET ${path}`);
    });
    post.mockResolvedValueOnce({ status: 'reviewed' });
    render(<AdminMockReviews examId={EXAM} embedded={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Học Viên Một Bài' }));
    await screen.findByText('Chốt band & trả kết quả');
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(ASK_TEXT)).toBeNull();
    cleanup();
    post.mockReset();

    // Previously had Writing 6.5, now cleared -> MUST ask.
    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [{ id: EXAM, code: 'M1', title: 'Mock 1', status: 'published' }] };
      if (path.endsWith('/roster')) return { roster };
      if (path.endsWith('/retest-summary')) {
        return { total_sittings: 2, reviewed_sittings: 2, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
      }
      if (path === '/admin/mock-reviews/r-nodraft') {
        return detailFor('r-nodraft', { status: 'reviewed', final_bands: { listening: 6, reading: 6, writing: 6.5 } });
      }
      throw new Error(`unexpected GET ${path}`);
    });
    render(<AdminMockReviews examId={EXAM} embedded={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Học Viên Một Bài' }));
    await screen.findByText('Chốt band & trả kết quả');
    fireEvent.change(screen.getByRole('spinbutton', { name: /Writing/ }), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(ASK_TEXT);
    expect(post).not.toHaveBeenCalled();
  });

  it('shows the new blank-no-draft group in both bulk and single release dialogs without duplicating blankWithDraft', async () => {
    render(<AdminMockReviews examId={EXAM} embedded={false} />);
    await screen.findByText('Học Viên Một Bài');
    fireEvent.click(screen.getByLabelText('Chọn tất cả'));
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả (2)' }));

    const bulkDialog = await screen.findByRole('dialog');
    expect(await within(bulkDialog).findByText(GROUP_NO_DRAFT)).toBeTruthy();
    expect(bulkDialog.textContent).toContain('Bài Writing đã có band gợi ý nhưng band cuối đang trống: Học Viên Có Gợi Ý');
    expect(bulkDialog.textContent).toContain('Đã nộp bài Viết nhưng chưa có band Viết: Học Viên Một Bài');
    expect(bulkDialog.textContent?.match(/Học Viên Có Gợi Ý/g)?.length).toBe(1);
    fireEvent.click(within(bulkDialog).getByRole('button', { name: 'Rà lại' }));

    // Single-student release dialog also shows the new group.
    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [{ id: EXAM, code: 'M1', title: 'Mock 1', status: 'published' }] };
      if (path.endsWith('/roster')) return { roster };
      if (path.endsWith('/retest-summary')) {
        return { total_sittings: 2, reviewed_sittings: 2, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
      }
      if (path === '/admin/mock-reviews/r-nodraft') return detailFor('r-nodraft', { status: 'reviewed', final_bands: { listening: 6, reading: 6 } });
      throw new Error(`unexpected GET ${path}`);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Học Viên Một Bài' }));
    await screen.findByText('Chốt band & trả kết quả');
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả' }));
    const oneDialog = await screen.findByRole('dialog');
    expect(await within(oneDialog).findByText(GROUP_NO_DRAFT)).toBeTruthy();
    expect(oneDialog.textContent).toContain('Học Viên Một Bài');
  });
});
