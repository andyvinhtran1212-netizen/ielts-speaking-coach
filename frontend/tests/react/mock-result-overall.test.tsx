import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockResultBehavior } from '@/app/(authed-mock-result)/tests/mock/result/mock-result-behavior';

// G02-T05 (FR-02-004): the TRF draws an Overall only once enough skills carry
// a band. A one-skill result must not show "9.0 Overall" next to three blanks.
const mocks = vi.hoisted(() => ({ learnerV2: false }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('sitting=sitting-a') }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: mocks.learnerV2 ? 'on' : 'off', accountId: mocks.learnerV2 ? 'learner-a' : null }),
}));

let payload: Record<string, unknown>;
beforeEach(() => {
  mocks.learnerV2 = false;
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { getWith: vi.fn(async () => payload) },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const overallArea = () => document.getElementById('overall') as HTMLElement;

it('shows no Overall number while only Writing is banded', async () => {
  payload = {
    final_bands: { writing: 9, overall: 9 },
    overall_min_skills: 4,
    banded_skill_count: 1,
    sitting_skills: ['listening', 'reading', 'writing', 'speaking'],
  };
  render(<MockResultBehavior />);
  expect(await screen.findByText('Chưa có Overall · còn thiếu Listening, Reading, Speaking')).toBeTruthy();
  expect(screen.getByText('Overall cần đủ bốn kỹ năng trong cùng đề thi thử.')).toBeTruthy();
  expect(overallArea().querySelector('.trf-ring')).toBeNull();
  expect(screen.queryByRole('img', { name: /Overall/ })).toBeNull();
  // The skill bar keeps its own band.
  expect(overallArea().querySelector('.trf-sk__val')?.textContent).toBe('9.0');
  expect(overallArea().querySelectorAll('.trf-sk__val')).toHaveLength(1);
});

it('a payload without the readiness fields still needs all four skills, and names no missing skill', async () => {
  payload = { final_bands: { listening: 6, reading: 7, writing: 6, overall: 6.5 } };
  render(<MockResultBehavior />);
  expect(await screen.findByText('Chưa có Overall')).toBeTruthy();
  expect(screen.queryByText(/còn thiếu/)).toBeNull();
  expect(screen.queryByRole('img', { name: /Overall/ })).toBeNull();
});

it('a Listening/Reading-only sitting does not call Writing or Speaking missing', async () => {
  payload = {
    final_bands: { listening: 6, reading: 6.5, overall: 6.5 },
    overall_min_skills: 4,
    banded_skill_count: 2,
    sitting_skills: ['listening', 'reading'],
  };
  render(<MockResultBehavior />);
  expect(await screen.findByText('Chưa có Overall')).toBeTruthy();
  expect(screen.queryByText(/còn thiếu/)).toBeNull();
  expect(overallArea().textContent).toContain('Bài thi này chỉ gồm Listening, Reading.');
  expect(screen.queryByRole('img', { name: /Overall/ })).toBeNull();
  expect(overallArea().querySelectorAll('.trf-sk__val')).toHaveLength(2);
});

it('names only the skills the sitting ran that still lack a band', async () => {
  payload = {
    final_bands: { listening: 6, writing: 6 },
    overall_min_skills: 4,
    banded_skill_count: 2,
    sitting_skills: ['listening', 'reading', 'writing'],
  };
  render(<MockResultBehavior />);
  expect(await screen.findByText('Chưa có Overall · còn thiếu Reading')).toBeTruthy();
  expect(overallArea().textContent).toContain('Bài thi này chỉ gồm Listening, Reading, Writing.');
});

it('draws the Overall ring once all four skills are banded', async () => {
  payload = {
    final_bands: { listening: 6, reading: 7, writing: 6, speaking: 6.5, overall: 6.5 },
    overall_min_skills: 4,
    banded_skill_count: 4,
  };
  render(<MockResultBehavior />);
  expect(await screen.findByRole('img', { name: 'Overall 6.5' })).toBeTruthy();
  expect(screen.queryByTestId('overall-missing')).toBeNull();
});

it('renders In / Lưu PDF button when released, calls window.print(), and marks non-print regions (MOCK-RESULT-PRINT-1)', async () => {
  mocks.learnerV2 = true;
  const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});
  payload = {
    final_bands: { listening: 6, reading: 7, writing: 6, speaking: 6.5, overall: 6.5 },
    overall_min_skills: 4,
    banded_skill_count: 4,
    listening_attempt_id: 'lis-att-1',
  };
  render(<MockResultBehavior />);
  const printBtn = await screen.findByRole('button', { name: 'In / Lưu PDF' });
  expect(printBtn.getAttribute('type')).toBe('button');
  expect(printBtn.className).toContain('trf-noprint');
  fireEvent.click(printBtn);
  expect(printSpy).toHaveBeenCalledTimes(1);

  expect(screen.getByRole('link', { name: /Trang chủ/ }).className).toContain('trf-noprint');
  expect((await screen.findByText('Giáo viên chấm')).closest('.trf-noprint')).not.toBeNull();
  // D-098 replaces the generic "Bài tiếp" CTA with the weakest-skill link when >=2 skills have bands.
  expect((await screen.findByRole('heading', { name: 'Làm gì tiếp' })).closest('.trf-noprint')).not.toBeNull();
  expect((await screen.findByRole('link', { name: 'Luyện Listening →' })).closest('.trf-noprint')).not.toBeNull();
  const reviewHeading = screen.getByRole('heading', { name: 'Xem chữa bài chi tiết' });
  expect(reviewHeading.closest('section')?.className).toContain('trf-noprint');
});

it('omits In / Lưu PDF button in pending (403) and error states (MOCK-RESULT-PRINT-1)', async () => {
  const err403 = Object.assign(new Error('403 pending'), { status: 403 });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { getWith: vi.fn().mockRejectedValueOnce(err403).mockRejectedValueOnce(new Error('HTTP 500')) },
  });

  const viewPending = render(<MockResultBehavior />);
  expect(await screen.findByRole('heading', { name: 'Đang chờ giám khảo duyệt' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'In / Lưu PDF' })).toBeNull();
  viewPending.unmount();

  render(<MockResultBehavior />);
  expect(await screen.findByText(/Không tải được kết quả:/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'In / Lưu PDF' })).toBeNull();
});
