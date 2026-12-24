// Item 679: the review desk and the score report on the v2 content UI keep their
// rules: which status a row shows, what can be released, and when "Writing không
// áp dụng" is offered.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-679' }) }));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';
import { AdminMockReviewReport } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/report/admin-mock-review-report';

const get = vi.fn();
const post = vi.fn();

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  window.api = { get, getWith: get, post } as unknown as typeof window.api;
});

afterEach(() => {
  cleanup();
  get.mockReset();
  post.mockReset();
});

const row = (id: string, status: string | null, over: Record<string, unknown> = {}) => ({
  sitting_id: `s-${id}`, review_id: status ? `r-${id}` : null, student_name: `Học viên ${id}`, sitting_status: 'all_submitted',
  listening: { score: 30, max: 40, band: 7 }, reading: { score: 28, max: 40, band: 6.5 },
  writing: { task1_wc: null, task2_wc: null, task1_essay_id: null, task2_essay_id: null, band: null, band_is_final: false },
  speaking: { count: 0, band: null, band_is_final: false },
  review_status: status, claimed: true, needs_retest: false, retest_flags: {}, ...over,
});

let roster: unknown[];
function api() {
  get.mockImplementation(async (path: string) => {
    if (path === '/admin/mock-exams') return { exams: [{ id: 'e1', code: 'MOCK-01', title: 'Thi tháng 1', status: 'published' }] };
    if (path.endsWith('/roster')) return { roster };
    if (path.endsWith('/retest-summary')) return { total_sittings: 1, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
    throw new Error(`unexpected GET ${path}`);
  });
}

const statusOf = (name: string) => within(screen.getByRole('button', { name }).closest('tr') as HTMLElement).getAllByRole('cell').at(-1)?.textContent;

describe('review desk', () => {
  it('drops the page header and the steps only inside the console frame', async () => {
    roster = [row('1', 'queued')]; api();
    const { unmount } = render(<AdminMockReviews examId="e1" embedded={false} />);
    await screen.findByRole('button', { name: 'Học viên 1' });
    expect(screen.getByRole('navigation', { name: 'Quy trình vận hành đề thi' })).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    unmount();

    render(<AdminMockReviews examId="e1" embedded />);
    await screen.findByRole('button', { name: 'Học viên 1' });
    expect(screen.queryByRole('navigation', { name: 'Quy trình vận hành đề thi' })).toBeNull();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('shows the review status of each row, whatever the claim flag says', async () => {
    roster = [row('1', 'queued'), row('2', 'claimed'), row('3', 'reviewed'), row('4', 'released'), row('5', null)]; api();
    render(<AdminMockReviews examId="e1" embedded />);
    await screen.findByRole('button', { name: 'Học viên 1' });
    expect(['1', '2', '3', '4', '5'].map((id) => statusOf(`Học viên ${id}`))).toEqual(['Chưa nhận', 'Đã nhận', 'Đã duyệt', 'Đã trả bài', 'Đang làm']);
  });

  it('releases only the reviewed rows, with or without an essay, after a question', async () => {
    roster = [row('1', 'claimed'), row('2', 'reviewed'), row('3', 'released')]; api();
    post.mockImplementation(async () => {
      roster = [row('1', 'claimed'), row('2', 'released'), row('3', 'released')];
      return { released: ['s-2'], skipped: [] };
    });
    render(<AdminMockReviews examId="e1" embedded />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Chọn tất cả' }));
    expect((screen.getByRole('button', { name: 'Đưa vào hàng chấm' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả (1)' }));
    const dialog = await screen.findByRole('dialog', { name: 'Công bố 1 kết quả?' });
    expect(within(dialog).getByText('Học viên sẽ thấy band và phần chữa bài ngay. Sau khi công bố, bạn vẫn có thể điều chỉnh qua nút “Sửa điểm sau khi trả…”. Hãy xem lại band trước khi bấm.')).toBeTruthy();
    expect(within(dialog).queryByText(/thu hồi/i)).toBeNull();
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận công bố' }));
    expect(await screen.findByText('Máy chủ xác nhận 1/1 bài đã công bố.')).toBeTruthy();
    expect(post.mock.calls).toEqual([['/admin/mock-exams/e1/bulk-release', { sitting_ids: ['s-2'] }]]);
  });

  it('says the list could not be read instead of calling the class empty', async () => {
    api(); const ok = get.getMockImplementation()!;
    get.mockImplementation(async (path: string) => { if (path.endsWith('/roster')) throw new Error('503'); return ok(path); });
    render(<AdminMockReviews examId="e1" embedded />);
    expect((await screen.findByRole('alert')).textContent).toContain('Không tải được bảng lớp: 503');
    expect(screen.queryByText('Chưa có học viên nào trong kỳ thi này.')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Tiến độ bàn chấm' })).toBeNull();
  });
});

describe('Writing not applicable (MOCKLRONLY-0104)', () => {
  const NA = 'Chốt L/R (Writing không áp dụng)';
  const openNa = async () => {
    fireEvent.click(await screen.findByRole('button', { name: NA }));
    return screen.findByRole('dialog', { name: 'Chốt L/R cho Học viên 1?' });
  };

  it('is offered only on an eligible row without a review, and needs a reason', async () => {
    roster = [row('1', null, { writing_na_eligible: true }), row('2', 'queued', { writing_na_eligible: true }), row('3', null)]; api();
    post.mockImplementation(async () => {
      roster = [row('1', 'queued', { writing_not_applicable: true })];
      return {};
    });
    render(<AdminMockReviews examId="e1" embedded />);
    const dialog = await openNa();
    expect(screen.getAllByRole('button', { name: NA })).toHaveLength(1);
    expect(within(dialog).getByText(/kết quả vẫn chỉ được trả khi bạn bấm Trả kết quả/)).toBeTruthy();
    const confirm = within(dialog).getByRole('button', { name: 'Xác nhận chốt L/R' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Lý do (bắt buộc)' }), { target: { value: '  Lớp chỉ thi L/R  ' } });
    fireEvent.click(confirm);
    expect(await screen.findByText(/Đã chốt L\/R, Writing không áp dụng\./)).toBeTruthy();
    expect(post.mock.calls).toEqual([['/admin/mock-exams/sittings/s-1/writing-not-applicable', { reason: 'Lớp chỉ thi L/R' }]]);
    expect(screen.getByText('Không áp dụng')).toBeTruthy();
  });

  it('keeps the dialog and the reason after a failure, and closes it on a conflict', async () => {
    roster = [row('1', null, { writing_na_eligible: true })]; api();
    post.mockRejectedValueOnce(Object.assign(new Error('mất mạng.'), { status: 503 }));
    render(<AdminMockReviews examId="e1" embedded />);
    const dialog = await openNa();
    const reason = within(dialog).getByRole('textbox', { name: 'Lý do (bắt buộc)' }) as HTMLTextAreaElement;
    fireEvent.change(reason, { target: { value: 'Lớp chỉ thi L/R' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận chốt L/R' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Không chốt được: mất mạng.');
    expect(reason.value).toBe('Lớp chỉ thi L/R');

    const reads = () => get.mock.calls.filter(([path]) => String(path).endsWith('/roster')).length;
    await waitFor(() => expect((within(dialog).getByRole('button', { name: 'Xác nhận chốt L/R' }) as HTMLButtonElement).disabled).toBe(false));
    const before = reads();
    post.mockRejectedValueOnce(Object.assign(new Error('Đã có bài Writing.'), { status: 409 }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận chốt L/R' }));
    expect(await screen.findByText('Không chốt được: Đã có bài Writing. Bảng đã được đọc lại từ hệ thống.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(reads()).toBeGreaterThan(before);
  });
});

describe('score report', () => {
  const detail = (status: string) => ({
    review: { id: 'r-1', sitting_id: 's-1', status, claimed_by: 'admin-679', ai_draft: {}, final_bands: { listening: 7, reading: 6.5, writing: 6, overall: 6.5 }, per_skill_notes: {}, retest_flags: { reading: true }, examiner_comment_vi: 'Giữ nhịp tốt.' },
    sitting: { id: 's-1', student_name: 'Học viên 1', status: 'all_submitted', listening_attempt_id: null, reading_attempt_id: null, essay_task1_id: null, essay_task2_id: null, speaking_session_ids: [], writing_submission: {} },
    required_skills: ['listening', 'reading', 'writing'], blankable_skills: [],
  });

  it('prints only a settled result, and names the skills to sit again', async () => {
    get.mockResolvedValue(detail('reviewed'));
    const { unmount } = render(<AdminMockReviewReport reviewId="r-1" examId="e1" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Phiếu báo điểm' })).toBeTruthy();
    expect(screen.getByRole('note').textContent).toContain('Cần test lại: Reading');
    expect(screen.getByRole('button', { name: 'In phiếu' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '← Quay lại bàn duyệt' }).getAttribute('href')).toBe('/admin/mock-reviews?mock_exam_id=e1');
    unmount();

    get.mockResolvedValue(detail('claimed'));
    render(<AdminMockReviewReport reviewId="r-1" examId="e1" />);
    expect((await screen.findByRole('alert')).textContent).toContain('Chưa nhập band cuối');
    expect(screen.queryByRole('button', { name: 'In phiếu' })).toBeNull();
  });
});
