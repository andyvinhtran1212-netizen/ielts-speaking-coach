import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'u-1434', email: null } }),
}));

const nav = vi.hoisted(() => ({ search: 'session=session-1434' }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/course/grammar-checkup',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

import { GrammarCheckupV2 } from '@/app/(authed)/course/grammar-checkup/grammar-checkup-v2';

const BASE_REPORT = {
  profile_kind: 'Grammar Readiness Profile',
  calibration: 'structural_alpha',
  calibration_note: 'Bài này giúp giáo viên xếp lớp, không phải điểm IELTS.',
  test_length: 'QUICK',
  mode: 'ENTRY',
  module: 'GENERAL',
  objective_items: 28,
  correct_items: 10,
  release_id: 'rel-1',
  session_id: 'session-1434',
  assigned: false,
  productive_note: 'Bài tạo câu cần giáo viên chấm.',
  priorities: [
    {
      attribute_id: 'M01',
      title: 'Thì hiện tại & quá khứ',
      state: 'PROVISIONAL_REVIEW_NEED',
      confidence_label: 'có khả năng',
      observed_pattern: 'Câu trả lời chưa đúng khi nhận diện mốc thời gian.',
      risk: 'Dễ mất điểm độ chính xác.',
      next_action: 'Ôn lại thì cơ bản.',
      contrast_example: 'go → went',
      route_id: 'route-m01',
      lesson_sources: 'B1',
      exit_condition: 'Đúng 2 mẫu mới.',
      evidence_status: { independent_items: 2, assisted_excluded: 0 },
    },
  ],
  strengths: [],
  insufficient_evidence: [],
  hidden_review_count: 13,
};

function mockReportApi(report: Record<string, unknown>) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (url.endsWith('/availability')) return { assigned_only: false };
        if (url.endsWith('/report')) return report;
        return {
          id: 'session-1434',
          status: 'completed',
          test_length: 'QUICK',
          mode: 'ENTRY',
          module: 'GENERAL',
        };
      }),
      post: vi.fn(async () => ({ complete: true })),
    },
  });
}

beforeEach(() => {
  nav.search = 'session=session-1434';
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

it('shows clear title, note, and non-contradictory empty copy when hidden_review_count is 13', async () => {
  mockReportApi({
    ...BASE_REPORT,
    hidden_review_count: 13,
    strengths: [],
    insufficient_evidence: [],
  });

  render(<GrammarCheckupV2 />);
  expect(
    await screen.findByText('Còn 13 nhóm khác cũng nên ôn. Bắt đầu từ nhóm nền này trước.'),
  ).toBeTruthy();

  const heading = screen.getByRole('heading', {
    level: 2,
    name: 'Nhóm làm tốt và nhóm chưa đủ dữ liệu',
  });
  const block = heading.closest('section')!;
  expect(within(block).getByText('Tối đa hai nhóm làm tốt')).toBeTruthy();
  expect(
    within(block).getByText('Lượt này chưa có nhóm nào làm tốt rõ, và không có nhóm nào thiếu dữ liệu.'),
  ).toBeTruthy();
  expect(block.textContent).not.toContain('Chưa có nhóm nào khác trong lượt này.');
});

it('lists strengths when strengths are present and hides empty copy', async () => {
  mockReportApi({
    ...BASE_REPORT,
    strengths: [
      {
        attribute_id: 'S01',
        title: 'Mạo từ cơ bản',
        independent_items: 4,
        state: 'CONFIRMED_STRENGTH',
      },
      {
        attribute_id: 'S02',
        title: 'Số ít và số nhiều',
        independent_items: 2,
        state: 'PROVISIONAL_STRENGTH',
      },
    ],
    insufficient_evidence: [],
  });

  render(<GrammarCheckupV2 />);
  const heading = await screen.findByRole('heading', {
    level: 2,
    name: 'Nhóm làm tốt và nhóm chưa đủ dữ liệu',
  });
  const block = heading.closest('section')!;
  expect(within(block).getByText('Tối đa hai nhóm làm tốt')).toBeTruthy();
  expect(within(block).getByText('Mạo từ cơ bản')).toBeTruthy();
  expect(within(block).getByText('4 câu độc lập')).toBeTruthy();
  expect(within(block).getByText('Vững')).toBeTruthy();
  expect(within(block).getByText('Số ít và số nhiều')).toBeTruthy();
  expect(within(block).getByText('Có vẻ vững')).toBeTruthy();
  expect(
    within(block).queryByText('Lượt này chưa có nhóm nào làm tốt rõ, và không có nhóm nào thiếu dữ liệu.'),
  ).toBeNull();
});

it('still renders the list when there are no strengths but insufficient_evidence rows exist', async () => {
  mockReportApi({
    ...BASE_REPORT,
    strengths: [],
    insufficient_evidence: [
      {
        attribute_id: 'I01',
        title: 'Câu điều kiện loại 3',
      },
    ],
  });

  render(<GrammarCheckupV2 />);
  const heading = await screen.findByRole('heading', {
    level: 2,
    name: 'Nhóm làm tốt và nhóm chưa đủ dữ liệu',
  });
  const block = heading.closest('section')!;
  expect(within(block).getByText('Tối đa hai nhóm làm tốt')).toBeTruthy();
  expect(within(block).getByText('Câu điều kiện loại 3')).toBeTruthy();
  expect(within(block).getByText('Chưa đủ dữ liệu')).toBeTruthy();
  expect(
    within(block).queryByText('Lượt này chưa có nhóm nào làm tốt rõ, và không có nhóm nào thiếu dữ liệu.'),
  ).toBeNull();
});
