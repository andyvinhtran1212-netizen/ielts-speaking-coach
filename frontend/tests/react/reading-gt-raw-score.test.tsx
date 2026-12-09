import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { MockResultBehavior } from '@/app/(authed-mock-result)/tests/mock/result/mock-result-behavior';
import { ResultView as ReadingResultView } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';
import { normalizeReadingReview } from '@/lib/reading-review-model.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('sitting=s1') }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

it('mock result displays 38/40 raw score for Reading General Training without below-table text', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async () => ({
        final_bands: { listening: 7.0 },
        lr_skills: [{ skill: 'reading', state: 'general_training_raw', score: 38, max: 40 }],
      })),
    },
  });
  const view = render(<MockResultBehavior />);
  expect(await screen.findByText('Reading — Điểm thô 38/40')).toBeTruthy();
  expect(view.container.textContent).toContain(
    'Bạn đúng 38/40 câu. Đề Reading General Training hiện hiển thị điểm thô, chưa áp dụng bảng quy đổi band IELTS.',
  );
  expect(view.container.textContent).not.toMatch(/dưới mức thấp nhất|dưới bảng quy đổi/);
});

it('mock result keeps genuine Academic below-table message intact', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async () => ({
        final_bands: {},
        lr_skills: [{ skill: 'reading', state: 'below_table', score: 3, max: 40 }],
      })),
    },
  });
  const view = render(<MockResultBehavior />);
  expect(await screen.findByText('Reading — Không có band')).toBeTruthy();
  expect(view.container.textContent).toContain(
    'Bạn đúng 3/40 câu — dưới mức thấp nhất của bảng quy đổi band IELTS, nên không có band cho phần này.',
  );
});

it('standalone Reading GT result shows 38/40 raw score instead of blank band', () => {
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(async () => null) } });
  const view = render(
    <ReadingResultView
      result={{
        score: 38,
        max_score: 40,
        band_estimate: null,
        module: 'general_training',
        per_question: Array.from({ length: 40 }, (_, i) => ({
          q_num: i + 1,
          correct: i < 38,
          user_answer: 'A',
        })),
      }}
      title="GT Reading Test 1"
      attemptId="att-gt-1"
      anonId={null}
      from={null}
      sittingId={null}
      module="general_training"
    />,
  );
  expect(screen.getByText('Điểm thô')).toBeTruthy();
  expect(screen.getByText('38/40')).toBeTruthy();
  expect(screen.getByText('General Training · chưa quy đổi band')).toBeTruthy();
  expect(view.container.textContent).not.toMatch(/Band —|dưới mức thấp nhất|dưới bảng quy đổi/);
});

it('standalone Reading Academic result still displays Band estimate', () => {
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(async () => null) } });
  const view = render(
    <ReadingResultView
      result={{
        score: 38,
        max_score: 40,
        band_estimate: 8.5,
        module: 'academic',
        per_question: Array.from({ length: 40 }, (_, i) => ({
          q_num: i + 1,
          correct: i < 38,
          user_answer: 'A',
        })),
      }}
      title="Academic Reading Test 1"
      attemptId="att-ac-1"
      anonId={null}
      from={null}
      sittingId={null}
      module="academic"
    />,
  );
  expect(screen.getByText('Band ước lượng')).toBeTruthy();
  expect(screen.getByText('8.5')).toBeTruthy();
  expect(view.container.textContent).toContain('38/40');
});

it('reading review normalizes module and displays raw score for GT without Band —', async () => {
  const gtNormalized = normalizeReadingReview({
    attempt_id: 'att-gt',
    status: 'submitted',
    test_id: 'gt-1',
    title: 'GT Review',
    module: 'general_training',
    score: 38,
    max_score: 40,
    band_estimate: null,
    passages: [{ passage_order: 1, title: 'P1', body_markdown: 'Body' }],
    review: [{ q_num: 1, passage_order: 1, correct: true, user_answer: 'A', expected: 'A' }],
  });
  expect(gtNormalized.module).toBe('general_training');
  expect(gtNormalized.bandEstimate).toBeNull();

  window.history.replaceState(null, '', '/reading/review?attempt_id=att-gt');
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (t: string) => t });
  Object.defineProperty(window, 'AverFeedback', {
    configurable: true,
    value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() },
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => {
        if (path.startsWith('/api/review-notes')) return { notes: [] };
        return {
          attempt_id: 'att-gt',
          status: 'submitted',
          test_id: 'gt-1',
          title: 'GT Review',
          module: 'general_training',
          score: 38,
          max_score: 40,
          band_estimate: null,
          skill_breakdown: {},
          passages: [{ passage_order: 1, title: 'P1', body_markdown: 'Body' }],
          review: [{ q_num: 1, passage_order: 1, correct: true, user_answer: 'A', expected: 'A', prompt: 'Q1' }],
          my_flagged_q_nums: [],
        };
      }),
    },
  });
  const view = render(<ReadingReviewWorkspace />);
  expect(await screen.findByText('GT Review')).toBeTruthy();
  expect(view.container.querySelector('.rr-topbar-summary__band')?.textContent).toBe('General TrainingĐiểm thô 38/40');
  expect(view.container.textContent).not.toContain('Band —');
});
