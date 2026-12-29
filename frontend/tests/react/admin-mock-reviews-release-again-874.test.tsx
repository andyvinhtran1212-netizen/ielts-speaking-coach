// Item 874: a release that stopped half way must be visible and finishable by
// the admin; it is never finished on its own.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

const LINE = 'Đã công bố nhưng học viên chưa xem được. Bấm công bố lại.';

beforeEach(() => {
  // jsdom has no <dialog> methods.
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

function mount(incomplete: boolean, finishes = true) {
  let stuck = incomplete;
  const get = vi.fn(async (path: string) => {
    if (path === '/admin/mock-exams') return { exams: [{ id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published' }] };
    if (path.endsWith('/roster')) {
      return { roster: [{
        sitting_id: 'sit-1', review_id: 'rev-1', student_name: 'Học viên A', sitting_status: 'lrw_submitted',
        listening: { score: null, max: null, band: null }, reading: { score: null, max: null, band: null },
        writing: { task1_wc: null, task2_wc: null, task1_essay_id: null, task2_essay_id: null, band: null, band_is_final: false },
        speaking: { count: 0, band: null, band_is_final: false },
        review_status: 'released', release_incomplete: stuck, claimed: true, needs_retest: false, retest_flags: {},
      }] };
    }
    if (path.endsWith('/retest-summary')) return { total_sittings: 1, reviewed_sittings: 1, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
    if (path === '/admin/mock-reviews/rev-1') {
      return {
        review: { id: 'rev-1', sitting_id: 'sit-1', status: 'released', claimed_by: 'admin-1', ai_draft: {}, final_bands: { listening: 7, overall: 7 }, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '' },
        sitting: { id: 'sit-1', student_name: 'Học viên A', status: 'lrw_submitted', speaking_session_ids: [] },
        release_incomplete: stuck, required_skills: ['listening'], blankable_skills: [], speaking_machine_bands: null,
      };
    }
    throw new Error(`unexpected ${path}`);
  });
  const post = vi.fn(async () => { if (finishes) stuck = false; return {}; });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });
  render(<AdminMockReviews examId="exam-1" embedded={false} />);
  return { post };
}

async function releaseAgain() {
  expect(await screen.findByText(LINE)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Học viên A' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Công bố lại' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xác nhận công bố' }));
}

it('shows the half-finished release and finishes it when the admin presses the button', async () => {
  const { post } = mount(true);
  await releaseAgain();
  await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/mock-reviews/rev-1/release', { channel: 'in_app' }));
  expect(await screen.findByText('Đã công bố kết quả cho học viên.')).toBeTruthy();
  expect(screen.queryByText(LINE)).toBeNull();
});

it('does not report success while the learner still cannot see the result', async () => {
  mount(true, false);
  await releaseAgain();
  // Said on the page and inside the open dialog.
  expect((await screen.findAllByText('Hệ thống không xác nhận thay đổi vừa yêu cầu.')).length).toBeGreaterThan(0);
  expect(screen.queryByText('Đã công bố kết quả cho học viên.')).toBeNull();
  expect(screen.getByText(LINE)).toBeTruthy();
});

it('a finished release keeps its button closed', async () => {
  mount(false);
  fireEvent.click(await screen.findByRole('button', { name: 'Học viên A' }));
  expect((await screen.findByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText(LINE)).toBeNull();
});

it('subtracts releaseIncomplete rows from the "Đã trả kết quả" stat card (841+874 merge rule)', async () => {
  const get = vi.fn(async (path: string) => {
    if (path === '/admin/mock-exams') return { exams: [{ id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published' }] };
    if (path.endsWith('/roster')) {
      return { roster: [
        {
          sitting_id: 'sit-1', review_id: 'rev-1', student_name: 'Học viên Hoàn tất', sitting_status: 'lrw_submitted',
          listening: { score: null, max: null, band: null }, reading: { score: null, max: null, band: null },
          writing: { task1_wc: null, task2_wc: null, task1_essay_id: null, task2_essay_id: null, band: null, band_is_final: false },
          speaking: { count: 0, band: null, band_is_final: false },
          review_status: 'released', release_incomplete: false, claimed: true, needs_retest: false, retest_flags: {},
        },
        {
          sitting_id: 'sit-2', review_id: 'rev-2', student_name: 'Học viên Chưa xem được', sitting_status: 'lrw_submitted',
          listening: { score: null, max: null, band: null }, reading: { score: null, max: null, band: null },
          writing: { task1_wc: null, task2_wc: null, task1_essay_id: null, task2_essay_id: null, band: null, band_is_final: false },
          speaking: { count: 0, band: null, band_is_final: false },
          review_status: 'released', release_incomplete: true, claimed: true, needs_retest: false, retest_flags: {},
        },
      ] };
    }
    if (path.endsWith('/retest-summary')) return { total_sittings: 2, reviewed_sittings: 2, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
    throw new Error(`unexpected ${path}`);
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });
  render(<AdminMockReviews examId="exam-1" embedded={false} />);
  expect(await screen.findByText(LINE)).toBeTruthy();
  const pipeline = screen.getByRole('region', { name: 'Tiến độ bàn chấm' });
  const doneCard = within(pipeline).getByText('Đã trả kết quả').closest('article');
  expect(doneCard?.querySelector('strong')?.textContent).toBe('1');
});

it('keeps "Công bố lại" locked while unsaved changes exist in the detail card (841+874 merge rule)', async () => {
  mount(true);
  fireEvent.click(await screen.findByRole('button', { name: 'Học viên A' }));
  const btn = await screen.findByRole('button', { name: 'Công bố lại' }) as HTMLButtonElement;
  expect(btn.disabled).toBe(false);
  // Detail warning line is inside the band card
  const bandSection = btn.closest('section');
  expect(bandSection && within(bandSection).getByText(LINE)).toBeTruthy();
  // Editing examiner comment (or speaking draft) marks unsaved changes → button locks
  const commentBox = screen.getByLabelText('Nhận xét tổng cho học viên');
  fireEvent.change(commentBox, { target: { value: 'Bổ sung nhận xét chưa lưu' } });
  expect(btn.disabled).toBe(true);
});
