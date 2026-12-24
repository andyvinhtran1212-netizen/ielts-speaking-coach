// Item 838 (D-1064): /admin/mock-reviews keeps in-progress drafts on save failure
// and only resets the saved section on confirmed success.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-838' }) }));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

const get = vi.fn();
const post = vi.fn();

const KEPT_HINT = 'Nội dung bạn vừa nhập vẫn còn trên màn hình, chưa được lưu.';

const makeRosterRow = (id: string, status = 'reviewed') => ({
  sitting_id: `s-${id}`,
  review_id: `r-${id}`,
  student_name: `Học viên ${id}`,
  sitting_status: 'all_submitted',
  listening: { score: 30, max: 40, band: 7 },
  reading: { score: 28, max: 40, band: 6.5 },
  writing: { task1_wc: null, task2_wc: null, task1_essay_id: null, task2_essay_id: null, band: null, band_is_final: false },
  speaking: { count: 0, band: 6, band_is_final: false },
  review_status: status,
  claimed: true,
  needs_retest: false,
  retest_flags: {},
});

const makeDetail = (id: string, over: Record<string, unknown> = {}) => ({
  review: {
    id: `r-${id}`,
    sitting_id: `s-${id}`,
    status: 'reviewed',
    claimed_by: 'admin-838',
    final_bands: { listening: 7, reading: 6.5, writing: 6, speaking: 6 },
    ai_draft: { speaking: { bands: { fc: 6, lr: 6, gra: 6, p: 6 } } },
    per_skill_notes: {
      speaking: {
        intro: `Intro gốc ${id}`,
        bands: { fc: 6, lr: 6, gra: 6, p: 6 },
        sections: [],
      },
    },
    examiner_comment_vi: `Nhận xét gốc ${id}`,
    retest_flags: {},
    ...over,
  },
  sitting: {
    id: `s-${id}`,
    student_name: `Học viên ${id}`,
    status: 'all_submitted',
    listening_attempt_id: null,
    reading_attempt_id: null,
    essay_task1_id: null,
    essay_task2_id: null,
    speaking_session_ids: [],
    writing_submission: {},
  },
  required_skills: ['listening', 'reading', 'writing', 'speaking'],
  blankable_skills: [],
  speaking_machine_bands: null,
});

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

let detailById: Record<string, ReturnType<typeof makeDetail>>;

beforeEach(() => {
  detailById = { 'r-1': makeDetail('1'), 'r-2': makeDetail('2') };
  window.api = { get, getWith: get, post } as unknown as typeof window.api;
  get.mockImplementation(async (path: string) => {
    if (path === '/admin/mock-exams') return { exams: [{ id: 'e1', code: 'MOCK-01', title: 'Thi thử', status: 'published' }] };
    if (path.endsWith('/roster')) return { roster: [makeRosterRow('1'), makeRosterRow('2')] };
    if (path.endsWith('/retest-summary')) {
      return { total_sittings: 2, reviewed_sittings: 2, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
    }
    const m = path.match(/^\/admin\/mock-reviews\/([^/]+)$/);
    if (m && detailById[m[1]]) return detailById[m[1]];
    throw new Error(`unexpected GET ${path}`);
  });
});

afterEach(() => {
  cleanup();
  get.mockReset();
  post.mockReset();
});

async function openReview(id = '1') {
  render(<AdminMockReviews examId="e1" embedded />);
  fireEvent.click(await screen.findByRole('button', { name: `Học viên ${id}` }));
  await screen.findByText('Chốt band & trả kết quả');
}

describe('item 838: /admin/mock-reviews keeps drafts on save failure', () => {
  it.each([
    ['409', Object.assign(new Error('Conflict 409'), { status: 409 })],
    ['422', Object.assign(new Error('Invalid 422'), { status: 422 })],
    ['500', Object.assign(new Error('Server 500'), { status: 500 })],
    ['network', new TypeError('Failed to fetch')],
  ])('saveBands keeps typed comment & disables release on %s error', async (_label, err) => {
    post.mockRejectedValueOnce(err);
    await openReview('1');
    const commentBox = screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement;
    fireEvent.change(commentBox, { target: { value: 'Nhận xét đang gõ dở khi lỗi' } });

    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(KEPT_HINT);
    expect(commentBox.value).toBe('Nhận xét đang gõ dở khi lỗi');
    const releaseBtn = screen.getByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement;
    expect(releaseBtn.disabled).toBe(true);
    expect(screen.getByText('Còn thay đổi chưa lưu')).toBeTruthy();

    // Retry succeeds -> release button re-enables and comment reflects saved server value.
    post.mockImplementationOnce(async () => {
      detailById['r-1'] = makeDetail('1', { examiner_comment_vi: 'Nhận xét đang gõ dở khi lỗi' });
      return { ok: true };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText('Còn thay đổi chưa lưu')).toBeNull();
  });

  it.each([
    ['409', Object.assign(new Error('Conflict 409'), { status: 409 })],
    ['422', Object.assign(new Error('Invalid 422'), { status: 422 })],
    ['500', Object.assign(new Error('Server 500'), { status: 500 })],
    ['network', new TypeError('Failed to fetch')],
  ])('saveSpeaking keeps typed intro on %s error', async (_label, err) => {
    post.mockRejectedValueOnce(err);
    await openReview('1');
    fireEvent.click(screen.getByRole('button', { name: 'Speaking' }));
    const introBox = screen.getByLabelText('Nhận xét chung') as HTMLTextAreaElement;
    fireEvent.change(introBox, { target: { value: 'Intro Speaking giữ lại' } });

    fireEvent.click(screen.getByRole('button', { name: 'Lưu bài chấm Speaking' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(KEPT_HINT);
    expect(introBox.value).toBe('Intro Speaking giữ lại');
  });

  it('network error after server already persisted reports saved and syncs saved fields', async () => {
    post.mockImplementationOnce(async () => {
      detailById['r-1'] = makeDetail('1', {
        final_bands: { listening: 7, reading: 6.5, writing: 6, speaking: 6 },
        examiner_comment_vi: 'Đã lưu phía server',
      });
      throw new TypeError('Connection dropped');
    });
    await openReview('1');
    const commentBox = screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement;
    fireEvent.change(commentBox, { target: { value: 'Đã lưu phía server' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));

    const status = await screen.findByRole('status');
    expect(status.textContent).toContain('Hệ thống đã xác nhận dù phản hồi ban đầu bị gián đoạn.');
    expect(commentBox.value).toBe('Đã lưu phía server');
  });

  it('saving Speaking keeps dirty band comment untouched', async () => {
    post.mockResolvedValueOnce({ ok: true });
    await openReview('1');
    const commentBox = screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement;
    fireEvent.change(commentBox, { target: { value: 'Band comment đang soạn dở' } });

    fireEvent.click(screen.getByRole('button', { name: 'Speaking' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu bài chấm Speaking' }));

    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Đã lưu bài chấm Speaking.'));
    expect(commentBox.value).toBe('Band comment đang soạn dở');
  });

  it('opening another review after save failure does not leak previous draft', async () => {
    post.mockRejectedValueOnce(new Error('500'));
    await openReview('1');
    const commentBox = screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement;
    fireEvent.change(commentBox, { target: { value: 'Chữ của hồ sơ 1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));
    await screen.findByRole('alert');

    fireEvent.click(screen.getByRole('button', { name: '← Bảng lớp' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Học viên 2' }));
    await screen.findByText('Chốt band & trả kết quả');
    expect((screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement).value).toBe('Nhận xét gốc 2');
    expect(screen.queryByText('Còn thay đổi chưa lưu')).toBeNull();
  });
});
