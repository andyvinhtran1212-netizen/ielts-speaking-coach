import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'u-777', email: null } }),
}));

const nav = vi.hoisted(() => ({ search: 'session=session-777' }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/course/grammar-checkup',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

import { GrammarDiagnosticReport } from '@/app/(authed-admin)/(grammar)/admin/grammar-diagnostic/report';
import { GrammarCheckupV2 } from '@/app/(authed)/course/grammar-checkup/grammar-checkup-v2';

const PROVISIONAL_PRIORITY = {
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
};

const BASE_EDUCATOR_REPORT = {
  profile_kind: 'Grammar Readiness Profile',
  calibration: 'structural_alpha',
  calibration_note: 'Bài này giúp giáo viên xếp lớp, không phải điểm IELTS.',
  test_length: 'QUICK',
  mode: 'ENTRY',
  module: 'GENERAL',
  objective_items: 28,
  correct_items: 0,
  release_id: 'rel-1',
  session_id: 'session-777',
  assigned: false,
  productive_note: 'Bài tạo câu cần giáo viên chấm.',
  priorities: [PROVISIONAL_PRIORITY],
  strengths: [],
  insufficient_evidence: [],
  hidden_review_count: 11,
  attribute_evidence: {
    M01: {
      state: 'PROVISIONAL_REVIEW_NEED',
      independent_items: 2,
      correct: 0,
      incorrect: 2,
      process_facets: ['P1'],
      dominant_process_facets: ['P1'],
      assisted_evidence_excluded: 0,
      item_ids: ['i1', 'i2'],
    },
  },
};

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

beforeEach(() => {
  nav.search = 'session=session-777';
});

it('renders PROVISIONAL_REVIEW_NEED labels on educator report without raw codes', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: { get: vi.fn(async () => BASE_EDUCATOR_REPORT) },
  });

  const { container } = render(<GrammarDiagnosticReport />);
  expect(await screen.findByText(/Có khả năng/)).toBeTruthy();
  expect(screen.getByText(/Cần ôn \(chưa đủ câu để xác nhận\)/)).toBeTruthy();
  expect(container.textContent).not.toContain('PROVISIONAL_REVIEW_NEED');
});

function mockLearnerApi(report: Record<string, unknown>) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (url.endsWith('/report')) return report;
        if (url.endsWith('/availability')) return { assigned_only: false };
        return {
          id: 'session-777',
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

it('renders hidden review count notice on learner v2 report and omits "Chưa có nhóm nào cần ôn gấp"', async () => {
  mockLearnerApi({
    profile_kind: 'Grammar Readiness Profile',
    calibration: 'structural_alpha',
    calibration_note: 'Không phải band IELTS.',
    test_length: 'QUICK',
    mode: 'ENTRY',
    module: 'GENERAL',
    session_id: 'session-777',
    assigned: false,
    priorities: [PROVISIONAL_PRIORITY],
    strengths: [],
    insufficient_evidence: [],
    hidden_review_count: 11,
    productive_note: 'Bài tự viết không tính.',
  });

  render(<GrammarCheckupV2 />);
  expect(
    await screen.findByText('Còn 11 nhóm khác cũng nên ôn. Bắt đầu từ nhóm nền này trước.'),
  ).toBeTruthy();
  expect(screen.queryByText('Chưa có nhóm nào cần ôn gấp.')).toBeNull();
});

it('opens legacy learner v2 report missing hidden_review_count cleanly', async () => {
  mockLearnerApi({
    profile_kind: 'Grammar Readiness Profile',
    calibration: 'structural_alpha',
    calibration_note: 'Không phải band IELTS.',
    test_length: 'QUICK',
    mode: 'ENTRY',
    module: 'GENERAL',
    session_id: 'session-777',
    assigned: false,
    priorities: [PROVISIONAL_PRIORITY],
    strengths: [],
    insufficient_evidence: [],
    productive_note: 'Bài tự viết không tính.',
  });

  render(<GrammarCheckupV2 />);
  expect(await screen.findByText('Thì hiện tại & quá khứ')).toBeTruthy();
  expect(screen.queryByText(/nhóm khác cũng nên ôn/)).toBeNull();
});
