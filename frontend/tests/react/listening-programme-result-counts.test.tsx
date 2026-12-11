import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProgrammeResult } from '@/app/(authed-listening-review)/listening/programmes/result/[attemptId]/programme-result';
import type { components } from '@/types/api';
const route = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'count-learner' } }) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => route.params }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

// G02-T06 (FR-02-005): the result never shows a count of nothing ("0/0").
const unscored = (q: number) => ({ q_num: q, state: 'unscored', prompt: `Self-review ${q}`, expected: 'ref' });
const result = (summary: Record<string, number>, review: Array<Record<string, unknown>>) => async () => ({
  programme_id: 'ielts-80-days-listening', scoring_policy: 'report_only', title: 'Count result', result_summary: summary, review });

beforeEach(() => {
  route.params = new URLSearchParams();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {}); vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Object.assign(window, { api: { getWith: vi.fn(), postWith: vi.fn(), patchWith: vi.fn(async () => ({})) } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('says the lesson is self-review instead of 0/0 when no item was checked', async () => {
  window.api.getWith = vi.fn(result({ checked_count: 0, correct_count: 0, unscored_count: 2, item_count: 2, completion_count: 2 }, [unscored(1), unscored(2)]));
  render(<ProgrammeResult attemptId="self-review" />);
  await screen.findByRole('heading', { name: 'Count result' });
  expect(screen.getByText('Bài này để bạn tự đối chiếu, không chấm đúng/sai tự động.')).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Tóm tắt kết quả' }).textContent).not.toContain('0/0');
  expect(document.body.textContent).not.toContain('0/0');
});

it('drops the checked box when nothing was checked but not every item is self-review', async () => {
  window.api.getWith = vi.fn(result({ blank_count: 1, unscored_count: 1, item_count: 2 }, [unscored(1), { q_num: 2, state: 'blank', prompt: 'Left blank', expected: 'B' }]));
  render(<ProgrammeResult attemptId="mixed" />);
  await screen.findByRole('heading', { name: 'Count result' });
  expect(screen.queryByText('Câu được kiểm tra đúng')).toBeNull();
  expect(screen.queryByText(/Bài này để bạn tự đối chiếu/)).toBeNull();
  expect(document.body.textContent).not.toContain('0/0');
});

it('keeps the correct/checked count when items were checked, and hides an empty completion count', async () => {
  window.api.getWith = vi.fn(result({ checked_count: 4, correct_count: 3, item_count: 4, completion_count: 4 }, []));
  render(<ProgrammeResult attemptId="checked" />);
  await screen.findByRole('heading', { name: 'Count result' });
  expect(screen.getByText('3/4')).toBeTruthy();
  expect(screen.getByText('Câu được kiểm tra đúng')).toBeTruthy();
  window.api.getWith = vi.fn(result({}, []));
  cleanup(); render(<ProgrammeResult attemptId="empty" />);
  await screen.findByRole('heading', { name: 'Count result' });
  expect(document.body.textContent).not.toMatch(/Hoàn thành 0\/0/);
  expect(document.body.textContent).not.toContain('0/0');
});

it('shows truthful assisted notice when checked_count is 0 (self-review or all blank) and keeps existing copy otherwise', async () => {
  const mkPayload = (programmeId: string, assisted: boolean, summary: Record<string, number>, review: Array<Record<string, unknown>>) => async () => ({
    programme_id: programmeId,
    scoring_policy: 'report_only',
    title: 'Assisted notice test',
    assisted,
    result_summary: summary,
    review,
  });

  // (1) Assisted + checked_count > 0 keeps existing checked notice
  window.api.getWith = vi.fn(mkPayload('general-listening-practice', true, { checked_count: 2, correct_count: 2, item_count: 2, completion_count: 2 }, []));
  render(<ProgrammeResult attemptId="assisted-checked" />);
  await screen.findByRole('heading', { name: 'Assisted notice test' });
  expect(screen.getByText('Bạn đã xem đối chiếu trong lúc làm. Số câu đúng dưới đây là bản cuối sau khi sửa, không phải kết quả làm độc lập.')).toBeTruthy();

  // (2) Assisted + checked_count === 0 + allSelfReview shows self-review assisted notice
  cleanup();
  window.api.getWith = vi.fn(mkPayload('general-listening-practice', true, { checked_count: 0, unscored_count: 2, item_count: 2, completion_count: 2 }, [unscored(1), unscored(2)]));
  render(<ProgrammeResult attemptId="assisted-self-review" />);
  await screen.findByRole('heading', { name: 'Assisted notice test' });
  expect(screen.getByText('Bạn đã xem đối chiếu trong lúc làm. Bài này chỉ có câu tự đối chiếu, nên không có số câu đúng.')).toBeTruthy();
  expect(screen.queryByText(/Số câu đúng dưới đây/)).toBeNull();

  // (3) Assisted + checked_count === 0 + NOT allSelfReview (all blank) shows self-review assisted notice
  cleanup();
  window.api.getWith = vi.fn(mkPayload('general-listening-practice', true, { checked_count: 0, blank_count: 2, item_count: 2 }, [{ q_num: 1, state: 'blank', prompt: 'Blank 1', expected: 'A' }]));
  render(<ProgrammeResult attemptId="assisted-blank" />);
  await screen.findByRole('heading', { name: 'Assisted notice test' });
  expect(screen.getByText('Bạn đã xem đối chiếu trong lúc làm. Bài này chỉ có câu tự đối chiếu, nên không có số câu đúng.')).toBeTruthy();

  // (4) Not assisted (General) keeps standard independent notice
  cleanup();
  window.api.getWith = vi.fn(mkPayload('general-listening-practice', false, { checked_count: 0, unscored_count: 1, item_count: 1 }, [unscored(1)]));
  render(<ProgrammeResult attemptId="general-indep" />);
  await screen.findByRole('heading', { name: 'Assisted notice test' });
  expect(screen.getByText('Câu lựa chọn/bản đồ được kiểm tra chính xác; câu viết được giữ nguyên để bạn tự so với gợi ý.')).toBeTruthy();

  // (5) Not assisted (80 days) keeps 80-days independent notice
  cleanup();
  window.api.getWith = vi.fn(mkPayload('ielts-80-days-listening', false, { checked_count: 1, correct_count: 1, item_count: 1 }, []));
  render(<ProgrammeResult attemptId="80-days-indep" />);
  await screen.findByRole('heading', { name: 'Assisted notice test' });
  expect(screen.getByText('Chỉ câu đã được kiểm duyệt và đủ điều kiện chấm mới có kết quả đúng/sai. Các câu còn lại được giữ ở chế độ tự đối chiếu.')).toBeTruthy();
});

it('shows "Làm lại bài này" first in "Làm gì tiếp" only for assisted eligible programmes with form_id', async () => {
  const mkReview = (programmeId: string, assisted: boolean, formId?: string | null) => async () => ({
    attempt_id: 'attempt-uuid-999',
    test_id: 'GEN-EXT-01',
    form_id: formId,
    programme_id: programmeId,
    scoring_policy: 'report_only',
    title: 'Retry eligibility',
    assisted,
    result_summary: { checked_count: 1, correct_count: 1, item_count: 1 },
    review: [],
  });
  const formIdContract: components['schemas']['ListeningAttemptReviewResponse']['form_id'] = 'form-uuid-1';
  const subtext = 'Muốn có kết quả tự làm: nộp xong rồi mới bấm đối chiếu.';

  // Assisted General + form_id -> shows button first + preserves context query
  route.params = new URLSearchParams('from=general&filter=completed');
  window.api.getWith = vi.fn(mkReview('general-listening-practice', true, formIdContract));
  render(<ProgrammeResult attemptId="attempt-uuid-999" />);
  await screen.findByRole('heading', { name: 'Retry eligibility' });
  const retryLink = screen.getByRole('link', { name: /Làm lại bài này/ });
  expect(retryLink.getAttribute('href')).toBe('/listening/programmes/form/form-uuid-1?from=general&filter=completed');
  expect(screen.getByText(subtext)).toBeTruthy();
  const nextActions = document.querySelectorAll('.programme-result__next-actions a');
  expect(nextActions[0]).toBe(retryLink);

  // Non-assisted General -> hidden
  cleanup();
  route.params = new URLSearchParams();
  window.api.getWith = vi.fn(mkReview('general-listening-practice', false, 'form-uuid-1'));
  render(<ProgrammeResult attemptId="attempt-indep" />);
  await screen.findByRole('heading', { name: 'Retry eligibility' });
  expect(screen.queryByRole('link', { name: /Làm lại bài này/ })).toBeNull();
  expect(screen.queryByText(subtext)).toBeNull();

  // Assisted 80-days -> hidden
  cleanup();
  window.api.getWith = vi.fn(mkReview('ielts-80-days-listening', true, 'form-uuid-1'));
  render(<ProgrammeResult attemptId="attempt-80-days" />);
  await screen.findByRole('heading', { name: 'Retry eligibility' });
  expect(screen.queryByRole('link', { name: /Làm lại bài này/ })).toBeNull();
  expect(screen.queryByText(subtext)).toBeNull();

  // Assisted Black Eye -> hidden
  cleanup();
  window.api.getWith = vi.fn(mkReview('blackeye-v5-upper-listening', true, 'form-uuid-1'));
  render(<ProgrammeResult attemptId="attempt-blackeye" />);
  await screen.findByRole('heading', { name: 'Retry eligibility' });
  expect(screen.queryByRole('link', { name: /Làm lại bài này/ })).toBeNull();

  // Assisted General without form_id -> hidden
  cleanup();
  window.api.getWith = vi.fn(mkReview('general-listening-practice', true, null));
  render(<ProgrammeResult attemptId="attempt-no-form" />);
  await screen.findByRole('heading', { name: 'Retry eligibility' });
  expect(screen.queryByRole('link', { name: /Làm lại bài này/ })).toBeNull();
});
