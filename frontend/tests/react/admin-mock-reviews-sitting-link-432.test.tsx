// Item 432 (G09-T38 lát 1): /admin/mock-reviews?mock_exam_id=&sitting_id= opens
// that sitting's review once the roster loads; anything else is a notice.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  review_status: reviewId ? 'claimed' : null, claimed: Boolean(reviewId), needs_retest: false, retest_flags: {},
});
const detail = (reviewId: string, sittingId: string, name: string) => ({
  review: { id: reviewId, sitting_id: sittingId, status: 'claimed', claimed_by: 'admin-mrr-1', ai_draft: {}, final_bands: {}, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '' },
  sitting: { id: sittingId, student_name: name, status: 'all_submitted', listening_attempt_id: null, reading_attempt_id: null, essay_task1_id: null, essay_task2_id: null, speaking_session_ids: [], writing_submission: {} },
  required_skills: ['listening', 'reading', 'writing', 'speaking'], blankable_skills: [], speaking_machine_bands: null,
});

let rosterFails: boolean;
let get: ReturnType<typeof vi.fn>;
const detailReads = () => get.mock.calls.filter(([path]) => String(path).startsWith('/admin/mock-reviews/')).map(([path]) => path);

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
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as { api?: unknown }).api; });

async function settle() {
  await act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); });
}

describe('mock-reviews sitting_id deep link', () => {
  it('opens the review of exactly that sitting, once, after the roster loads', async () => {
    render(<AdminMockReviews examId={EXAM} embedded={false} sittingId={MINH} />);
    await waitFor(() => expect(detailReads()).toEqual(['/admin/mock-reviews/rev-minh']));
    // The open file is Minh's, not the first row's.
    expect(await screen.findByRole('heading', { name: 'Minh', level: 2 })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Lan', level: 2 })).toBeNull();
    // A later roster reload does not reopen it.
    fireEvent.click(screen.getByRole('button', { name: '↻ Tải lại' }));
    await settle();
    expect(detailReads()).toEqual(['/admin/mock-reviews/rev-minh']);
  });

  it('opens the right review from a link that carries only review_id', async () => {
    const review = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const base = get.getMockImplementation()!;
    get.mockImplementation(async (path: string) => {
      if (path.endsWith('/roster')) return { roster: [rosterRow(LAN, 'rev-lan', 'Lan'), rosterRow(MINH, review, 'Minh')] };
      if (path === `/admin/mock-reviews/${review}`) return detail(review, MINH, 'Minh');
      return base(path);
    });
    render(<AdminMockReviews examId={EXAM} embedded={false} reviewId={review} />);
    expect(await screen.findByRole('heading', { name: 'Minh', level: 2 })).toBeTruthy();
    expect(detailReads()).toEqual([`/admin/mock-reviews/${review}`]);
  });

  it('a sitting without a review file yet shows a notice and opens nothing', async () => {
    render(<AdminMockReviews examId={EXAM} embedded={false} sittingId={HOA} />);
    expect(await screen.findByText('Lượt thi của Hoa chưa có hồ sơ duyệt.')).toBeTruthy();
    expect(detailReads()).toEqual([]);
  });

  it('a sitting not in the roster shows a notice and opens nothing', async () => {
    render(<AdminMockReviews examId={EXAM} embedded={false} sittingId="44444444-4444-4444-8444-444444444444" />);
    expect(await screen.findByText(/Không tìm thấy lượt thi này trong kỳ thi/)).toBeTruthy();
    expect(detailReads()).toEqual([]);
  });

  it('a malformed sitting id shows a notice and opens nothing', async () => {
    render(<AdminMockReviews examId={EXAM} embedded={false} sittingId="not-a-uuid" />);
    expect(await screen.findByText(/mã lượt thi không hợp lệ/)).toBeTruthy();
    await settle();
    expect(detailReads()).toEqual([]);
    expect(screen.getByRole('button', { name: 'Lan' })).toBeTruthy();
  });

  it('an unreadable roster shows a notice, and a later successful reload does not auto-open', async () => {
    rosterFails = true;
    render(<AdminMockReviews examId={EXAM} embedded={false} sittingId={LAN} />);
    expect(await screen.findByText('Chưa mở được lượt thi được chọn vì bảng lớp chưa tải được.')).toBeTruthy();
    rosterFails = false;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại bảng lớp' }));
    expect(await screen.findByRole('button', { name: 'Lan' })).toBeTruthy();
    await settle();
    expect(detailReads()).toEqual([]);
  });

  it('switching from a loaded exam A to a link into exam B waits for B\'s roster, then opens B\'s review once', async () => {
    const EXAM_B = 'exam-2';
    const TUAN = '55555555-5555-4555-8555-555555555555';
    let releaseB: () => void = () => {};
    const rosterB = new Promise<void>((resolve) => { releaseB = resolve; });
    const base = get.getMockImplementation()!;
    get.mockImplementation(async (path: string) => {
      if (path === `/admin/mock-exams/${EXAM_B}/roster`) { await rosterB; return { roster: [rosterRow(TUAN, 'rev-tuan', 'Tuấn')] }; }
      if (path === `/admin/mock-exams/${EXAM_B}/retest-summary`) return base(`/admin/mock-exams/${EXAM}/retest-summary`);
      if (path === '/admin/mock-reviews/rev-tuan') return detail('rev-tuan', TUAN, 'Tuấn');
      return base(path);
    });
    const view = render(<AdminMockReviews examId={EXAM} embedded={false} />);
    expect(await screen.findByRole('button', { name: 'Lan' })).toBeTruthy();
    await settle();

    view.rerender(<AdminMockReviews examId={EXAM_B} embedded={false} sittingId={TUAN} />);
    await settle();
    // Exam A's loaded rows must not decide B's link while B's roster is in flight.
    expect(screen.queryByText(/Không tìm thấy lượt thi này/)).toBeNull();
    expect(detailReads()).toEqual([]);

    await act(async () => { releaseB(); });
    await waitFor(() => expect(detailReads()).toEqual(['/admin/mock-reviews/rev-tuan']));
    expect(await screen.findByRole('heading', { name: 'Tuấn', level: 2 })).toBeTruthy();
    expect(screen.queryByText(/Không tìm thấy lượt thi này/)).toBeNull();
    await settle();
    expect(detailReads()).toEqual(['/admin/mock-reviews/rev-tuan']);
  });

  it('without sitting_id the desk behaves as before: no review opens by itself', async () => {
    render(<AdminMockReviews examId={EXAM} embedded={false} />);
    expect(await screen.findByRole('button', { name: 'Lan' })).toBeTruthy();
    await settle();
    expect(detailReads()).toEqual([]);
    expect(screen.queryByText(/lượt thi/i)).toBeNull();
  });
});
