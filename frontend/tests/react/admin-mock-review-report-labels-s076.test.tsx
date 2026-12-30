import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AdminMockReviewReport } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/report/admin-mock-review-report';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-a' }) }));

function setApiGet(impl: (path: string) => Promise<unknown>) {
  Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(impl) } });
}

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('shows Vietnamese loading status without technical canonical jargon', () => {
  setApiGet(() => new Promise(() => {}));
  render(<AdminMockReviewReport reviewId="review-1" examId="exam-1" />);
  const status = screen.getByRole('status');
  expect(status.textContent).toContain('Đang tải phiếu báo điểm…');
  expect(status.textContent).not.toContain('canonical');
});

it('shows Vietnamese missing-record error when reviewId is blank without review_id jargon', () => {
  const get = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { get } });
  render(<AdminMockReviewReport reviewId="   " examId="exam-1" />);
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toBe('LỗiThiếu mã hồ sơ duyệt; không thể xác định hồ sơ cần in.');
  expect(alert.textContent).not.toContain('review_id');
  expect(get).not.toHaveBeenCalled();
});

it('shows Vietnamese format/mismatch error without contract or review_id jargon', async () => {
  setApiGet(async () => ({ bad: true }));
  render(<AdminMockReviewReport reviewId="review-1" examId="exam-1" />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('LỗiKhông tải được phiếu điểm: Dữ liệu hồ sơ không đúng định dạng hoặc không khớp mã hồ sơ.');
  expect(alert.textContent).not.toContain('contract');
  expect(alert.textContent).not.toContain('review_id');
});

it('renders verified report footer without backend jargon while keeping report controls intact', async () => {
  setApiGet(async () => ({
    required_skills: ['listening', 'reading', 'writing', 'speaking'],
    blankable_skills: ['writing'],
    sitting: { id: 'sitting-1', student_name: 'Nguyen Van A', status: 'submitted' },
    review: {
      id: 'review-1',
      sitting_id: 'sitting-1',
      status: 'reviewed',
      final_bands: { listening: 7.0, reading: 6.5, speaking: 7.5, overall: 7.0 },
      retest_flags: { writing: true },
      examiner_comment_vi: 'Phát âm rõ ràng.',
    },
  }));
  render(<AdminMockReviewReport reviewId="review-1" examId="exam-1" />);
  expect(await screen.findByRole('heading', { name: 'Phiếu báo điểm' })).toBeTruthy();
  const footer = screen.getByText('Điểm trên phiếu đọc trực tiếp từ hồ sơ đã chốt trên máy chủ.');
  expect(footer).toBeTruthy();
  expect(footer.textContent).not.toContain('backend');
  expect(screen.getByRole('link', { name: '← Quay lại bàn duyệt' }).getAttribute('href')).toBe('/admin/mock-reviews?mock_exam_id=exam-1');
  expect(screen.getByRole('button', { name: 'In phiếu' })).toBeTruthy();
  expect(screen.getByText('Speaking')).toBeTruthy();
  expect(screen.getByText('Overall')).toBeTruthy();
  expect(screen.getByText('Cần test lại: Writing')).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
});

it('prints a raw-score exam with the Writing band and no Listening, Reading or Overall number', async () => {
  setApiGet(async () => ({
    required_skills: ['listening', 'reading', 'writing'],
    blankable_skills: ['listening', 'reading', 'writing'],
    sitting: { id: 'sitting-1', student_name: 'Fake Learner', status: 'all_submitted' },
    review: {
      id: 'review-1', sitting_id: 'sitting-1', status: 'reviewed',
      final_bands: { writing: 6.5, overall: null }, retest_flags: {},
    },
  }));
  render(<AdminMockReviewReport reviewId="review-1" examId="exam-1" />);
  await screen.findByRole('heading', { name: 'Phiếu báo điểm' });
  const cell = (label: string) => screen.getByText(label).parentElement?.querySelector('strong')?.textContent;
  expect([cell('Listening'), cell('Reading'), cell('Writing')]).toEqual(['—', '—', '6.5']);
  expect(screen.queryByText('Overall')).toBeNull();
});
