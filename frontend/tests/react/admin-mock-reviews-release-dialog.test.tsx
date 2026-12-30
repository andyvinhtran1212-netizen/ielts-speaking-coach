// The review desk must show the server's refusal where the reviewer is looking:
// inside the release dialog, not at the top of a page the dialog covers.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-mrr-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

const EXAM = 'exam-1';
const LAN = '11111111-1111-4111-8111-111111111111';
const MINH = '22222222-2222-4222-8222-222222222222';
const HOA = '33333333-3333-4333-8333-333333333333';
const rosterRow = (sittingId: string, reviewId: string | null, name: string) => ({
  sitting_id: sittingId, review_id: reviewId, student_name: name, sitting_status: 'all_submitted',
  listening: { score: 30, max: 40, band: 7 }, reading: { score: 28, max: 40, band: 6.5 },
  writing: { task1_wc: 160, task2_wc: 260, task1_essay_id: null, task2_essay_id: null, band: 6.5, band_is_final: false },
  speaking: { count: 3, band: null, band_is_final: false },
  review_status: reviewId ? 'claimed' : null, claimed: Boolean(reviewId), needs_retest: false, retest_flags: {}, band_mismatches: [],
});
const detail = (reviewId: string, sittingId: string, name: string) => ({
  review: { id: reviewId, sitting_id: sittingId, status: 'reviewed', claimed_by: 'admin-mrr-1', ai_draft: {}, final_bands: {}, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '' },
  sitting: { id: sittingId, student_name: name, status: 'all_submitted', listening_attempt_id: null, reading_attempt_id: null, essay_task1_id: null, essay_task2_id: null, speaking_session_ids: [], writing_submission: {} },
  required_skills: ['listening', 'reading', 'writing', 'speaking'], blankable_skills: [], speaking_machine_bands: null,
});

let rosterFails: boolean;
let get: ReturnType<typeof vi.fn>;
const detailReads = () => get.mock.calls.filter(([path]) => String(path).startsWith('/admin/mock-reviews/')).map(([path]) => path);

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  rosterFails = false;
  get = vi.fn(async (path: string) => {
    if (path === '/admin/mock-exams') return { exams: [{ id: EXAM, code: 'M1', title: 'Mock 1', status: 'published' }] };
    if (path.endsWith('/roster')) {
      if (rosterFails) throw Object.assign(new Error('Gateway timeout'), { status: 504 });
      return { roster: [rosterRow(LAN, 'rev-lan', 'Lan'), rosterRow(MINH, 'rev-minh', 'Minh'), rosterRow(HOA, null, 'Hoa')] };
    }
    if (path.endsWith('/retest-summary')) return { total_sittings: 3, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
    if (path === '/admin/mock-reviews/rev-lan') return detail('rev-lan', LAN, 'Lan');
    if (path === '/admin/mock-reviews/rev-minh') return detail('rev-minh', MINH, 'Minh');
    throw new Error(`unexpected GET ${path}`);
  });
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) { this.removeAttribute('open'); };
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as { api?: unknown }).api; });

async function settle() {
  await act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); });
}

describe('mock-reviews release dialog', () => {
  it('shows a refusal inside the dialog, and a reopened dialog starts clean', async () => {
    const refusal = 'Bài viết chưa được chấm và duyệt.';
    (window as any).api.post = vi.fn(async () => { throw Object.assign(new Error(refusal), { status: 409 }); });
    render(<AdminMockReviews examId={EXAM} embedded={false} sittingId={LAN} />);
    await screen.findByRole('heading', { name: 'Lan', level: 2 });
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả' }));
    const dialog = await screen.findByRole('dialog');
    await settle();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận công bố' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(refusal);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Rà lại' }));
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả' }));
    await settle();
    expect(within(await screen.findByRole('dialog')).queryByRole('alert')).toBeNull();
  });
});
