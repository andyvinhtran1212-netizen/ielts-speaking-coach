import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { GrammarCheckup } from '@/app/(authed)/course/grammar-checkup/grammar-checkup';
import { ReviewRoute } from '@/app/(authed)/course/grammar-checkup/review/[routeId]/review-route';

const nav = vi.hoisted(() => ({
  routeId: 'R-M04',
  search: 'session=sess-s025',
  replace: vi.fn(),
  auth: { status: 'signed-in' as const, user: { id: 'learner-s025' } },
}));

vi.mock('next/navigation', () => ({
  useParams: () => ({ routeId: nav.routeId }),
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ replace: nav.replace }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => nav.auth }));

function makeReport(overrides: Record<string, unknown> = {}) {
  return {
    session_id: 'sess-s025',
    assigned: true,
    profile_kind: 'Grammar Readiness Profile',
    calibration: 'structural_alpha',
    calibration_note: 'Hồ sơ theo bằng chứng.',
    test_length: 'QUICK',
    mode: 'REVIEW',
    module: 'ACADEMIC',
    productive_note: 'Chỉ bài giáo viên giao mới chấm tự luận.',
    priorities: [
      {
        attribute_id: 'M04',
        title: 'Mạo từ & Bị động',
        state: 'CONFIRMED_REVIEW_NEED',
        confidence_label: 'đã xác nhận',
        observed_pattern: 'Nhầm a/an/the.',
        risk: 'Giảm độ chính xác.',
        next_action: 'Ôn lại lý thuyết mạo từ và làm quiz.',
        contrast_example: 'a university vs an hour',
        route_id: 'R-M04',
        lesson_sources: 'B4, B17',
        exit_condition: 'Đạt 80% qua 2 lần kiểm tra.',
        evidence_status: { independent_items: 4, assisted_excluded: 0 },
      },
    ],
    strengths: [],
    insufficient_evidence: [],
    ...overrides,
  };
}

beforeEach(() => {
  nav.routeId = 'R-M04';
  nav.search = 'session=sess-s025';
  nav.replace.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('links ReviewRoute tags and primary Wiki CTA to the mapped Grammar Wiki article plus /grammar/exercises', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get: vi.fn(async () => makeReport()) },
  });

  render(<ReviewRoute />);

  const primaryWiki = await screen.findByRole('link', { name: 'Ôn bài: Articles — Mạo từ a, an, the' });
  expect(primaryWiki.getAttribute('href')).toBe('/grammar/foundations/articles');
  expect(screen.getByRole('link', { name: 'Luyện quiz ngữ pháp' }).getAttribute('href')).toBe('/grammar/exercises');
  expect(screen.getByRole('link', { name: /Bài 4 · Articles/ }).getAttribute('href')).toBe('/grammar/foundations/articles');
  expect(screen.getByRole('link', { name: /Bài 17 · Passive Voice/ }).getAttribute('href')).toBe('/grammar/sentence-structures/passive-voice');
  expect(screen.getByRole('link', { name: '← Quay lại báo cáo' }).getAttribute('href')).toBe('/course/grammar-checkup?session=sess-s025&view=report');
  expect(screen.queryByRole('link', { name: 'Mở Grammar Wiki để ôn' })).toBeNull();
});

it('falls back to Grammar Wiki search (not bare /grammar) when a route only lists checkpoint lessons', async () => {
  nav.routeId = 'R-CHECKPOINT';
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => makeReport({
        priorities: [
          {
            attribute_id: 'M99',
            title: 'Mệnh đề quan hệ',
            state: 'CONFIRMED_REVIEW_NEED',
            confidence_label: 'đã xác nhận',
            observed_pattern: 'Thiếu đại từ.',
            risk: 'Sai ngữ pháp câu phức.',
            next_action: 'Ôn bài tương ứng.',
            contrast_example: '',
            route_id: 'R-CHECKPOINT',
            lesson_sources: 'B07',
            exit_condition: 'Đúng 2 mẫu.',
            evidence_status: { independent_items: 3, assisted_excluded: 0 },
          },
        ],
      })),
    },
  });

  render(<ReviewRoute />);

  const searchLink = await screen.findByRole('link', { name: 'Tìm bài trong Grammar Wiki' });
  expect(searchLink.getAttribute('href')).toBe('/grammar/search?q=M%E1%BB%87nh%20%C4%91%E1%BB%81%20quan%20h%E1%BB%87');
  expect(screen.getByText('Bài 7').tagName).toBe('SPAN');
  expect(screen.getByRole('link', { name: 'Luyện quiz ngữ pháp' }).getAttribute('href')).toBe('/grammar/exercises');
});

it('restores completed report when GrammarCheckup opens with ?session= after a /review redirect without &view=report', async () => {
  nav.search = 'session=sess-s025';
  const get = vi.fn(async (path: string) => {
    if (path === '/api/grammar/diagnostics/sessions/sess-s025') {
      return { id: 'sess-s025', status: 'completed', phase: 'COMPLETED', mode: 'REVIEW', module: 'ACADEMIC', test_length: 'QUICK', objective_limit: 28, answered: 28, remaining: 0, calibration: 'structural_alpha', live_calibrated_ready: false };
    }
    if (path === '/api/grammar/diagnostics/sessions/sess-s025/report') {
      return makeReport();
    }
    throw new Error(`Unexpected GET ${path}`);
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get } });

  render(<GrammarCheckup />);

  await screen.findByRole('heading', { name: 'Bản đồ ưu tiên của bạn' });
  expect(screen.getByRole('link', { name: 'Mở tuyến ôn' }).getAttribute('href')).toBe('/course/grammar-checkup/review/R-M04?session=sess-s025');
  expect(screen.getByRole('link', { name: 'Ôn bài: Articles — Mạo từ a, an, the' }).getAttribute('href')).toBe('/grammar/foundations/articles');
  expect(screen.getByRole('link', { name: 'Luyện quiz ngữ pháp' }).getAttribute('href')).toBe('/grammar/exercises');
});
