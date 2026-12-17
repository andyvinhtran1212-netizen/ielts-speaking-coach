import type { ReactNode } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

import { GrammarDiagnosticReport } from '@/app/(authed-admin)/(grammar)/admin/grammar-diagnostic/report';
import AdminGrammarPage from '@/app/(authed-admin)/(grammar)/admin/grammar/page';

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
  expect(screen.getByText('M04 · Đã xác nhận')).toBeTruthy();
  expect(screen.getByText('Hồ sơ sẵn sàng ngữ pháp')).toBeTruthy();
  expect(screen.getByText('CHẨN ĐOÁN NGỮ PHÁP · BÁO CÁO GIÁO VIÊN')).toBeTruthy();
  expect(screen.getByText('Kiểm tra nhanh · Nền tảng phổ thông · Tiếng Anh tổng quát')).toBeTruthy();
  expect(screen.getByText('Điểm mạnh (đã xác nhận)')).toBeTruthy();

  const htmlText = container.textContent || '';
  for (const forbidden of [
    'MASTER30',
    'EDUCATOR VIEW',
    'Grammar Readiness Profile',
    'CONFIRMED_REVIEW_NEED',
    'CONFIRMED_STRENGTH',
    'PROVISIONAL_STRENGTH',
    'INSUFFICIENT_EVIDENCE',
    'QUICK',
    'ENTRY',
    'GENERAL',
    'route-m04',
  ]) {
    expect(htmlText).not.toContain(forbidden);
  }
  expect(/\bband\b/i.test(htmlText)).toBe(false);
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
  expect(screen.getByText('CHẨN ĐOÁN NGỮ PHÁP · BÁO CÁO GIÁO VIÊN')).toBeTruthy();
  expect(screen.getByText('28')).toBeTruthy();
  expect(screen.getByText('câu trắc nghiệm')).toBeTruthy();

  expect(screen.queryByRole('link', { name: '← Grammar workspace' })).toBeNull();
  expect(screen.queryByText(/MASTER30 · EDUCATOR VIEW/)).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Grammar Readiness Profile' })).toBeNull();
  expect(screen.queryByText('câu objective')).toBeNull();
  expect(/\bband\b/i.test(container.textContent || '')).toBe(false);
});

it('maps FULL/REVIEW/ACADEMIC metadata and all priority & evidence states to Vietnamese labels', async () => {
  get.mockResolvedValueOnce({
    ...BASE_REPORT,
    test_length: 'FULL',
    mode: 'REVIEW',
    module: 'ACADEMIC',
    priorities: [
      ...BASE_REPORT.priorities,
      {
        ...BASE_REPORT.priorities[0],
        attribute_id: 'M02',
        title: 'Mạo từ xác định',
        state: 'UNSTABLE',
        confidence_label: 'có khả năng',
      },
    ],
    attribute_evidence: {
      M01: { ...BASE_REPORT.attribute_evidence.M01, state: 'CONFIRMED_STRENGTH' },
      M02: { ...BASE_REPORT.attribute_evidence.M01, state: 'UNSTABLE' },
      M04: { ...BASE_REPORT.attribute_evidence.M01, state: 'CONFIRMED_REVIEW_NEED' },
      M05: { ...BASE_REPORT.attribute_evidence.M01, state: 'PROVISIONAL_STRENGTH' },
      M06: { ...BASE_REPORT.attribute_evidence.M01, state: 'INSUFFICIENT_EVIDENCE' },
      M07: { ...BASE_REPORT.attribute_evidence.M01, state: 'UNKNOWN_CUSTOM_STATE' },
    },
  });

  const { container } = render(<GrammarDiagnosticReport />);
  expect(await screen.findByText('Chẩn đoán đầy đủ · Ôn tập ngữ pháp · IELTS Academic')).toBeTruthy();
  expect(screen.getByText('M04 · Đã xác nhận')).toBeTruthy();
  expect(screen.getByText('M02 · Có khả năng')).toBeTruthy();

  const evidenceHeading = screen.getByRole('heading', { name: 'Bằng chứng theo 14 năng lực' });
  const evidenceTable = within(evidenceHeading.closest('section') as HTMLElement);
  expect(evidenceTable.getByText('Điểm mạnh (đã xác nhận)')).toBeTruthy();
  expect(evidenceTable.getByText('Chưa ổn định')).toBeTruthy();
  expect(evidenceTable.getByText('Cần ôn (đã xác nhận)')).toBeTruthy();
  expect(evidenceTable.getByText('Điểm mạnh (tạm thời)')).toBeTruthy();
  expect(evidenceTable.getByText('Chưa đủ bằng chứng')).toBeTruthy();
  expect(evidenceTable.getByText('Chưa xác định')).toBeTruthy();

  const text = container.textContent || '';
  for (const raw of ['FULL', 'REVIEW', 'ACADEMIC', 'UNSTABLE', 'UNKNOWN_CUSTOM_STATE', 'CONFIRMED_REVIEW_NEED', 'INSUFFICIENT_EVIDENCE', 'route-m04']) {
    expect(text).not.toContain(raw);
  }
});

it('falls back safely when metadata or prototype-like state keys are unexpected', async () => {
  get.mockResolvedValueOnce({
    ...BASE_REPORT,
    test_length: 'CONSTRUCTOR' as any,
    mode: '__proto__' as any,
    module: 'UNKNOWN_MODULE' as any,
    priorities: [{ ...BASE_REPORT.priorities[0], state: 'constructor' }],
    strengths: [{ attribute_id: 'M09', title: 'Câu điều kiện', state: 'toString', independent_items: 2 }],
    attribute_evidence: {
      M09: { ...BASE_REPORT.attribute_evidence.M01, state: 'constructor' },
    },
  });

  const { container } = render(<GrammarDiagnosticReport />);
  expect(await screen.findByText('Kiểm tra ngữ pháp · Theo lộ trình · Khác')).toBeTruthy();
  expect(screen.getByText('M04 · Đang theo dõi')).toBeTruthy();
  expect(screen.getByText('M09 · Tạm thời')).toBeTruthy();
  expect(screen.getByText('Chưa xác định')).toBeTruthy();
  expect(container.textContent).not.toContain('UNKNOWN_MODULE');
  expect(container.textContent).not.toContain('route-m04');
});

it('renders AdminGrammarPage diagnostic card without internal MASTER30 code or "band"', () => {
  const { container } = render(<AdminGrammarPage />);
  expect(screen.getByRole('link', { name: /Diagnostic reports/ }).getAttribute('href')).toBe('/admin/classes');
  expect(screen.getByText('Chẩn đoán ngữ pháp')).toBeTruthy();
  expect(screen.getByText('Bằng chứng khách quan · Không quy đổi điểm IELTS')).toBeTruthy();
  const text = container.textContent || '';
  expect(text).not.toContain('MASTER30');
  expect(/\bband\b/i.test(text)).toBe(false);
});
