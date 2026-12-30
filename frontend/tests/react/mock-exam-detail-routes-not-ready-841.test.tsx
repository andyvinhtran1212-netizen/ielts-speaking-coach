// Item 841 can reach staging before item 840: the routes behind five of its actions then
// answer 404. The page must keep every action that works today and offer none that cannot.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import { MockExamDetail } from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/[examId]/mock-exam-detail';
import { EXAM_DETAIL_ROUTES_READY } from '@/lib/mock-exam-detail-model.mjs';

const EXAMS = { exams: [{
  id: 'ex-1', code: 'M1', title: 'Mock 1', status: 'published', exam_mode: 'sequential', exam_mode_v2: 'live',
  skills: ['listening'], listening_test_id: 'l-1', audience_count: 2,
}] };

let releasedAs: { status: string; incomplete: boolean };
let rosterFails: boolean;
let asked: string[];

const row = (id: string, name: string, status: string, incomplete = false) => ({
  sitting_id: `sit-${id}`, review_id: `rev-${id}`, student_name: name, sitting_status: 'lrw_submitted',
  listening: { score: 30, max: 40, band: 7 }, reading: { score: null, max: null, band: null },
  writing: { task1_wc: null, task2_wc: null, task1_essay_id: null, task2_essay_id: null, band: null, band_is_final: false },
  speaking: { count: 0, band: null, band_is_final: false },
  review_status: status, release_incomplete: incomplete, claimed: true, needs_retest: false, retest_flags: {},
});

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
  releasedAs = { status: 'reviewed', incomplete: false };
  rosterFails = false;
  asked = [];
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
});

function mount(
  tab: string,
  routesReady: boolean,
  post = vi.fn(async (): Promise<unknown> => ({})),
  flags: { key: string; enabled: boolean }[] = [],
) {
  const get = vi.fn(async (path: string) => {
    asked.push(path);
    if (path === '/admin/mock-exams') return EXAMS;
    if (path.endsWith('/roster')) {
      if (rosterFails) throw new Error('timeout');
      return { roster: [row('1', 'Học viên A', releasedAs.status, releasedAs.incomplete), row('2', 'Học viên B', 'released')] };
    }
    if (path.endsWith('/retest-summary')) return { total_sittings: 2, reviewed_sittings: 2, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
    if (path === '/admin/runtime-flags') return { flags };
    if (path === '/admin/mock-reviews/rev-1') {
      return {
        review: { id: 'rev-1', sitting_id: 'sit-1', status: 'reviewed', claimed_by: 'admin-1', ai_draft: {}, final_bands: { listening: 7, overall: 7 }, per_skill_notes: {}, retest_flags: {}, examiner_comment_vi: '' },
        sitting: { id: 'sit-1', student_name: 'Học viên A', status: 'lrw_submitted', speaking_session_ids: [] },
        release_incomplete: false, required_skills: ['listening'], blankable_skills: [], speaking_machine_bands: null,
      };
    }
    throw Object.assign(new Error('Not Found'), { status: 404 });
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });
  render(<MockExamDetail examId="ex-1" initialTab={tab} routesReady={routesReady} />);
  return post;
}

it('offers only the actions the server has and keeps the bulk release that works today', async () => {
  mount('tra-ket-qua', false);
  await screen.findByText('Học viên B');
  expect(screen.queryByRole('tab', { name: 'Phân tích' })).toBeNull();
  expect(screen.queryByRole('tab', { name: 'Nhật ký' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Trả kết quả…' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sửa điểm sau khi trả…' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả ở thẻ Chấm' }));
  expect(await screen.findByRole('button', { name: /^Trả kết quả \(/ })).toBeTruthy();
});

it.each(['phan-tich', 'nhat-ky'])('an old link to %s opens a tab that works and asks for no missing route', async (tab) => {
  mount(tab, false);
  await screen.findByRole('button', { name: 'Học viên A' });
  expect(screen.getByRole('tab', { name: 'Chấm' }).getAttribute('aria-selected')).toBe('true');
  expect(asked.filter((path) => /analysis|events/.test(path))).toEqual([]);
});

it('shows every tab and the new release once the routes are there', async () => {
  mount('tra-ket-qua', true, undefined, [{ key: 'mock_exam_audiences', enabled: true }]);
  expect(await screen.findByRole('button', { name: 'Trả kết quả…' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: 'Phân tích' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: 'Nhật ký' })).toBeTruthy();
});

it('keeps typed marking when the examiner looks at another tab and comes back', async () => {
  mount('cham', false);
  fireEvent.click(await screen.findByRole('button', { name: 'Học viên A' }));
  const comment = () => screen.getByRole('textbox', { name: /Nhận xét tổng cho học viên/, hidden: true }) as HTMLTextAreaElement;
  await waitFor(() => comment());
  fireEvent.change(comment(), { target: { value: 'Nói rõ hơn ở phần 3' } });

  fireEvent.click(screen.getByRole('tab', { name: 'Trả kết quả' }));
  await screen.findByRole('button', { name: 'Trả kết quả ở thẻ Chấm' });
  expect(screen.queryByRole('textbox', { name: /Nhận xét tổng cho học viên/ })).toBeNull();

  fireEvent.click(screen.getByRole('tab', { name: 'Chấm' }));
  expect(comment().value).toBe('Nói rõ hơn ở phần 3');
  expect(screen.getByRole('textbox', { name: /Nhận xét tổng cho học viên/ })).toBeTruthy();
});

it('a bulk release that stopped half way is not counted as published', async () => {
  const post = vi.fn(async () => {
    releasedAs = { status: 'released', incomplete: true };
    return { released: ['sit-1'], skipped: [] };
  });
  mount('cham', false, post);
  fireEvent.click(await screen.findByLabelText('Chọn Học viên A'));
  fireEvent.click(await screen.findByRole('button', { name: 'Trả kết quả (1)' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xác nhận công bố' }));
  expect(await screen.findByText(/Máy chủ xác nhận 0\/1 bài đã công bố/)).toBeTruthy();
  expect(screen.getAllByText(/học viên chưa xem được/).length).toBeGreaterThan(1);
  expect(post).toHaveBeenCalledTimes(1);
});

it('a release whose list cannot be read again asks to compare instead of reporting success', async () => {
  const post = vi.fn(async () => {
    rosterFails = true;
    return { released: 1, partial: 0, skipped: 0, skipped_items: [], replayed: false };
  });
  mount('tra-ket-qua', true, post, [{ key: 'mock_exam_audiences', enabled: true }]);
  const open = await screen.findByRole('button', { name: 'Trả kết quả…' });
  await waitFor(() => expect((open as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(open);
  fireEvent.change(screen.getByLabelText(/Gõ đúng tên kỳ thi/), { target: { value: 'Mock 1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Xác nhận trả kết quả' }));
  expect(await screen.findByText(/chưa đọc lại được danh sách để xác nhận/)).toBeTruthy();
  expect(post).toHaveBeenCalledTimes(1);
});

it('enables the exam detail routes flag once backend routes are present', () => {
  expect(EXAM_DETAIL_ROUTES_READY).toBe(true);
});

it('disables release when the marking tab has unsaved changes', async () => {
  const post = mount('cham', true, undefined, [{ key: 'mock_exam_audiences', enabled: true }]);
  fireEvent.click(await screen.findByRole('button', { name: 'Học viên A' }));
  const comment = () => screen.getByRole('textbox', { name: /Nhận xét tổng cho học viên/, hidden: true }) as HTMLTextAreaElement;
  await waitFor(() => comment());
  fireEvent.change(comment(), { target: { value: 'Bản nháp chưa lưu' } });

  fireEvent.click(screen.getByRole('tab', { name: 'Trả kết quả' }));
  const releaseBtn = await screen.findByRole('button', { name: 'Trả kết quả…' });
  await waitFor(() => expect(screen.getByText(/Thẻ Chấm còn thay đổi chưa lưu/)).toBeTruthy());
  expect((releaseBtn as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(releaseBtn);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(post).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('tab', { name: 'Chấm' }));
  fireEvent.change(comment(), { target: { value: '' } });
  fireEvent.click(screen.getByRole('tab', { name: 'Trả kết quả' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Trả kết quả…' }) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByText(/Thẻ Chấm còn thay đổi chưa lưu/)).toBeNull();
});
