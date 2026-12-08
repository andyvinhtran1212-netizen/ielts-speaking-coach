import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { GrammarDiagnosticReport } from '@/app/(authed-admin)/(grammar)/admin/grammar-diagnostic/report';

const route = vi.hoisted(() => ({ search: 'session=session-1' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(route.search),
}));

const BASE_REPORT = {
  profile_kind: 'Grammar Readiness Profile',
  calibration: 'structural_alpha',
  calibration_note: 'Bài này giúp giáo viên xếp lớp, không phải điểm IELTS.',
  test_length: 'QUICK',
  mode: 'ENTRY',
  module: 'GENERAL',
  objective_items: 28,
  correct_items: 21,
  release_id: 'rel-1',
  session_id: 'session-1',
  assigned: true,
  productive_note: 'Bài tạo câu cần giáo viên chấm.',
  priorities: [
    {
      attribute_id: 'M04',
      title: 'Câu bị động',
      state: 'CONFIRMED_REVIEW_NEED',
      confidence_label: 'đã xác nhận',
      observed_pattern: 'Nhầm dạng phân từ.',
      risk: 'Dễ mất điểm độ chính xác.',
      next_action: 'Ôn lại cấu trúc bị động.',
      contrast_example: 'was written',
      route_id: 'route-m04',
      lesson_sources: 'B4',
      exit_condition: 'Đúng 2 mẫu mới.',
      evidence_status: { independent_items: 3, assisted_excluded: 0 },
    },
  ],
  strengths: [
    { attribute_id: 'M01', title: 'Thì hiện tại & quá khứ', state: 'CONFIRMED_STRENGTH', independent_items: 3 },
    { attribute_id: 'M05', title: 'Mệnh đề quan hệ', state: 'PROVISIONAL_STRENGTH', independent_items: 2 },
  ],
  insufficient_evidence: [],
  attribute_evidence: {
    M01: {
      state: 'CONFIRMED_STRENGTH',
      independent_items: 3,
      correct: 3,
      incorrect: 0,
      process_facets: ['P1', 'P2'],
      dominant_process_facets: [],
      assisted_evidence_excluded: 0,
      item_ids: ['i1', 'i2', 'i3'],
    },
  },
};

let get: ReturnType<typeof vi.fn>;
beforeEach(() => {
  route.search = 'session=session-1';
  get = vi.fn(async () => BASE_REPORT);
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get } });
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

it('renders the Điểm mạnh block and non-band placement note', async () => {
  const { container } = render(<GrammarDiagnosticReport />);
  expect(await screen.findByText('Bài này giúp giáo viên xếp lớp, không phải điểm IELTS.')).toBeTruthy();

  const strengthsHeading = screen.getByRole('heading', { name: 'Điểm mạnh' });
  const strengthsSection = strengthsHeading.closest('section');
  expect(strengthsSection).toBeTruthy();
  const scope = within(strengthsSection as HTMLElement);
  expect(scope.getByText('Thì hiện tại & quá khứ')).toBeTruthy();
  expect(scope.getByText('M01 · Đã xác nhận')).toBeTruthy();
  expect(scope.getByText('3 mẫu độc lập')).toBeTruthy();
  expect(scope.getByText('Mệnh đề quan hệ')).toBeTruthy();
  expect(scope.getByText('M05 · Tạm thời')).toBeTruthy();
  expect(scope.getByText('2 mẫu độc lập')).toBeTruthy();

  expect(screen.getByRole('heading', { name: 'Ưu tiên đã phát hiện' })).toBeTruthy();
  expect(screen.getByText('Câu bị động')).toBeTruthy();
  expect(/\bband\b/i.test(container.textContent || '')).toBe(false);
});

it('replaces legacy calibration_note containing "band" and renders empty states cleanly', async () => {
  get.mockResolvedValueOnce({
    ...BASE_REPORT,
    calibration_note: 'Đây là hồ sơ sẵn sàng ngữ pháp, không phải dự đoán band IELTS.',
    priorities: [],
    strengths: [],
  });

  const { container } = render(<GrammarDiagnosticReport />);
  expect(await screen.findByText('Bài này giúp giáo viên xếp lớp, không phải điểm IELTS.')).toBeTruthy();
  expect(screen.getByText('Chưa có vùng đủ bằng chứng để gọi là điểm mạnh.')).toBeTruthy();
  expect(screen.getByText('Chưa phát hiện nhóm ưu tiên cần can thiệp.')).toBeTruthy();
  expect(/\bband\b/i.test(container.textContent || '')).toBe(false);
});

it('localizes educator header, workspace back-link, and objective counter without English labels or band word', async () => {
  const { container } = render(<GrammarDiagnosticReport />);
  expect(await screen.findByRole('heading', { name: 'Hồ sơ sẵn sàng ngữ pháp', level: 1 })).toBeTruthy();

  const backLink = screen.getByRole('link', { name: '← Khu vực Grammar' });
  expect(backLink.getAttribute('href')).toBe('/admin/grammar');
  expect(screen.getByText('Chẩn đoán ngữ pháp · Góc nhìn giáo viên')).toBeTruthy();
  expect(screen.getByText('28')).toBeTruthy();
  expect(screen.getByText('câu trắc nghiệm')).toBeTruthy();

  expect(screen.queryByRole('link', { name: '← Grammar workspace' })).toBeNull();
  expect(screen.queryByText(/MASTER30 · EDUCATOR VIEW/)).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Grammar Readiness Profile' })).toBeNull();
  expect(screen.queryByText('câu objective')).toBeNull();
  expect(/\bband\b/i.test(container.textContent || '')).toBe(false);
});
