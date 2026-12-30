// Item 1057: a finalized band that differs from the graded draft is pointed out
// under the band, after a Speaking save, in the release dialog and after a class
// finalize. It never blocks, and checking never costs the teacher the selection.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1057' }) }));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

const get = vi.fn();
const post = vi.fn();
const SPEAKING = { skill: 'speaking', final: 6, graded: 7 };
const UNKNOWN = 'Chưa kiểm được band có khớp bài chấm hay không.';

const row = (id: number, over: Record<string, unknown> = {}) => ({
  sitting_id: `s-${id}`, review_id: `r-${id}`, student_name: `Học viên ${id}`, sitting_status: 'all_submitted',
  listening: { score: 30, max: 40, band: 7 }, reading: { score: 28, max: 40, band: 6.5 },
  writing: { task1_wc: null, task2_wc: null, task1_essay_id: null, task2_essay_id: null, band: null, band_is_final: false },
  speaking: { count: 0, band: 6, band_is_final: true },
  review_status: 'reviewed', claimed: true, needs_retest: false, retest_flags: {}, band_mismatches: [], ...over,
});
const sections = ['1. Fluency & Coherence', '2. Lexical Resource', '3. Grammar', '4. Pronunciation'].map((title) => ({ title, body: 'Tốt', advice: null }));
const makeDetail = (band: number, mismatches: unknown[]) => ({
  review: {
    id: 'r-1', sitting_id: 's-1', status: 'reviewed', claimed_by: 'admin-1057',
    final_bands: { listening: 7, reading: 6.5, writing: 6, speaking: 6 }, ai_draft: { speaking: { band } },
    per_skill_notes: { speaking: { intro: null, bands: { fc: band, lr: band, gra: band, p: band }, overall: band, sections } },
    examiner_comment_vi: '', retest_flags: {}, band_mismatches: mismatches,
  },
  sitting: { id: 's-1', student_name: 'Học viên 1', status: 'all_submitted', listening_attempt_id: null, reading_attempt_id: null, essay_task1_id: null, essay_task2_id: null, speaking_session_ids: [], writing_submission: {} },
  required_skills: ['listening', 'reading', 'writing', 'speaking'], blankable_skills: [], speaking_machine_bands: null,
});

let roster: unknown[];
let detail: ReturnType<typeof makeDetail>;
let rosterFails: boolean;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  rosterFails = false;
  detail = makeDetail(7, [SPEAKING]);
  window.api = { get, getWith: get, post } as unknown as typeof window.api;
  get.mockImplementation(async (path: string) => {
    if (path === '/admin/mock-exams') return { exams: [{ id: 'e1', code: 'MOCK-01', title: 'Thi thử', status: 'published' }] };
    if (path.endsWith('/roster')) { if (rosterFails) throw new Error('503'); return { roster }; }
    if (path.endsWith('/retest-summary')) return { total_sittings: 1, reviewed_sittings: 1, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
    if (path === '/admin/mock-reviews/r-1') return detail;
    throw new Error(`unexpected GET ${path}`);
  });
});

afterEach(() => { cleanup(); get.mockReset(); post.mockReset(); });

const checkbox = (id: number) => within(screen.getByRole('button', { name: `Học viên ${id}` }).closest('tr') as HTMLElement).getAllByRole('checkbox')[0] as HTMLInputElement;
async function openClass() {
  render(<AdminMockReviews examId="e1" embedded />);
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Chọn tất cả' }));
}
const openRelease = async (count: number) => {
  fireEvent.click(screen.getByRole('button', { name: `Trả kết quả (${count})` }));
  return screen.findByRole('dialog', { name: `Công bố ${count} kết quả?` });
};

describe('release dialog', () => {
  it('names the one student of 13 who differs, read again when it opens, and keeps the selection', async () => {
    roster = Array.from({ length: 13 }, (_, i) => row(i + 1));
    await openClass();
    roster = Array.from({ length: 13 }, (_, i) => row(i + 1, i === 3 ? { band_mismatches: [SPEAKING] } : {})); // edited in another tab
    const dialog = await openRelease(13);
    expect(await within(dialog).findByText('Học viên 4: Speaking chốt 6.0, bài chấm 7.0')).toBeTruthy();
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(1);
    expect(dialog.querySelector('p ul')).toBeNull();
    expect((within(dialog).getByRole('button', { name: 'Xác nhận công bố' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Rà lại' }));
    expect(checkbox(1).checked).toBe(true);
    fireEvent.click(checkbox(4));
    const again = await openRelease(12);
    await waitFor(() => expect(within(again).queryByText(/Đang kiểm tra/)).toBeNull());
    expect(within(again).queryByText(/Band đã chốt khác bài chấm/)).toBeNull();
  });

  it('shows five lines, then how many more', async () => {
    roster = Array.from({ length: 7 }, (_, i) => row(i + 1, { band_mismatches: [SPEAKING] }));
    await openClass();
    const dialog = await openRelease(7);
    expect(await within(dialog).findByText('và 2 em nữa')).toBeTruthy();
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(6);
  });

  it('says it could not check when the reread fails, and leaves the table as it was', async () => {
    roster = [row(1), row(2)];
    await openClass();
    rosterFails = true;
    const dialog = await openRelease(2);
    expect(await within(dialog).findByText(UNKNOWN)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rà lại' }));
    expect(screen.queryByText(/Không tải được bảng lớp/)).toBeNull();
    expect(checkbox(2).checked).toBe(true);
  });

  it.each([
    ['the server does not send the field', () => [row(1), row(2, { band_mismatches: undefined })]],
    ['a chosen student is missing from the reread', () => [row(1)]],
  ])('says it could not check when %s', async (_name, next) => {
    roster = [row(1), row(2)];
    await openClass();
    roster = next();
    expect(await within(await openRelease(2)).findByText(UNKNOWN)).toBeTruthy();
  });
});

describe('one review', () => {
  const open = async () => {
    render(<AdminMockReviews examId="e1" embedded />);
    fireEvent.click(await screen.findByRole('button', { name: 'Học viên 1' }));
    await screen.findByText('Chốt band & trả kết quả');
  };

  it('points at the band, and names both numbers in its release dialog', async () => {
    roster = [row(1, { band_mismatches: [SPEAKING] })];
    await open();
    expect(screen.getByText('Bài chấm đang là 7.0, khác band đã chốt 6.0.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả' }));
    const dialog = await screen.findByRole('dialog', { name: 'Công bố kết quả của Học viên 1?' });
    expect(await within(dialog).findByText('Học viên 1: Speaking chốt 6.0, bài chấm 7.0')).toBeTruthy();
  });

  it('a Speaking save that still differs says so; a failed one does not', async () => {
    const SAVED = 'Đã lưu bài chấm Speaking 7.0. Band đã chốt vẫn là 6.0. Muốn đổi, bạn sửa ô Speaking rồi bấm Lưu & chốt band.';
    roster = [row(1)];
    detail = makeDetail(6, []);
    await open();
    expect(screen.queryByText(/khác band đã chốt/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Speaking' }));
    for (const input of screen.getAllByRole('spinbutton').slice(0, 4)) fireEvent.change(input, { target: { value: '7' } });
    post.mockRejectedValueOnce(Object.assign(new Error('503'), { status: 503 }));
    fireEvent.click(screen.getByRole('button', { name: /Lưu bài chấm/ }));
    await screen.findByText(/chưa được lưu/);
    expect(screen.queryByText(SAVED)).toBeNull();
    post.mockImplementationOnce(async () => { detail = makeDetail(7, [SPEAKING]); return {}; });
    fireEvent.click(screen.getByRole('button', { name: /Lưu bài chấm/ }));
    expect(await screen.findByText(SAVED)).toBeTruthy();
  });
});

it('finalizing the class counts everyone chosen who keeps a different band', async () => {
  roster = [row(1, { review_status: 'claimed' }), row(2, { review_status: 'edited' })];
  await openClass();
  post.mockImplementationOnce(async () => {
    roster = [row(1), row(2, { review_status: 'edited', band_mismatches: [SPEAKING] })];
    return { saved: ['s-1'], skipped: [{ sitting_id: 's-2', reason: 'Bài này do admin khác nhận.' }] };
  });
  fireEvent.click(screen.getByRole('button', { name: 'Chốt band (2)' }));
  expect(await screen.findByText(/1 em giữ band đã chốt, khác bài chấm\. Mở từng em để xem\./)).toBeTruthy();
});
