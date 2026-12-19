import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const params = vi.hoisted(() => new URLSearchParams({ id: 'essay-p5' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-p5' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: 'off', accountId: 'learner-p5' }),
}));

import { WritingResultBehavior } from '@/app/(authed-writing-result)/writing/result/writing-result-behavior';

const stubRenderers = {
  SECTION_KEYS: {
    'key-takeaways': 'keyTakeaways',
    overview: 'overallBandScoreSummary',
    criteria: 'criteriaFeedback',
    trajectory: 'bandTrajectoryAnalysis',
    mistakes: 'mistakeAnalysis',
    recurring: 'recurringPatterns',
    lexical: 'lexicalAnalysis',
    'sentence-structure': 'sentenceStructureAnalysis',
    coherence: 'coherenceAnalysis',
    'idea-development': 'ideaDevelopmentAnalysis',
    counterargument: 'counterargumentAnalysis',
    improved: 'improvedEssay',
  },
  SECTION_RENDERERS: Object.fromEntries([
    'key-takeaways', 'overview', 'criteria', 'trajectory', 'mistakes', 'recurring',
    'lexical', 'sentence-structure', 'coherence', 'idea-development', 'counterargument',
    'improved',
  ].map((key) => [key, () => ''])),
  hasAIContent: () => false,
  renderInstructorNote: () => '',
};

beforeEach(() => {
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: stubRenderers });
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false }) });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mount(essayExtra: Record<string, unknown>) {
  const get = vi.fn(async (path: string) => {
    if (path === '/api/writing/my-essays/essay-p5') {
      return {
        essay: {
          id: 'essay-p5',
          status: 'delivered',
          task_type: 'task2',
          prompt_text: 'Prompt text',
          essay_text: 'Student essay body',
          ...essayExtra,
        },
        feedback: {
          overall_band_score: 6.5,
          band_source: 'ai',
          feedback_json: {
            overallBandScore: 6.5,
            criteriaFeedback: {
              mainCriterion: { title: 'TR', explanation: '', feedback: '', bandScore: 6 },
              coherenceCohesion: { title: 'CC', explanation: '', feedback: '', bandScore: 7 },
              lexicalResource: { title: 'LR', explanation: '', feedback: '', bandScore: 6 },
              grammaticalRange: { title: 'GRA', explanation: '', feedback: '', bandScore: 7 },
            },
            mistakeAnalysis: [],
            keyTakeaways: { strengths: [], areasForImprovement: [] },
          },
        },
        instructor_note: null,
      };
    }
    if (path === '/api/writing/essays/essay-p5/regrade-request') return { request: null };
    if (path === '/api/writing/tips') return { tips: [] };
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });
  render(<WritingResultBehavior />);
}

// WR-REGRADE-ONLINE-COPY-1 (D-336 P5 a): online buyers ask Aver and get an
// answer within 3 days; class (or unknown) essays keep the teacher copy.
describe('WR-REGRADE-ONLINE-COPY-1 — regrade copy follows where the essay came from', () => {
  async function expectOnlineCopy() {
    const btn = await screen.findByRole('button', { name: 'Gửi thắc mắc về điểm cho Aver' });
    expect(btn.getAttribute('title')).not.toMatch(/giáo viên/);
    expect(screen.getByText('Trả lời trong 3 ngày · Mỗi bài được gửi 1 lần')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Yêu cầu chấm lại' })).toBeNull();
    fireEvent.click(btn);
    const dialog = await screen.findByRole('dialog');
    const text = dialog.textContent || '';
    expect(text).not.toMatch(/giáo viên|Giáo viên/);
    expect(text).not.toMatch(/vài ngày/);
    // Review on #3382: 3 days is the reply time, not the regrade time.
    expect(text).toMatch(/Aver sẽ phản hồi thắc mắc của bạn trong 3 ngày\. Nếu cần chấm lại, Aver sẽ thông báo bước tiếp theo\./);
    expect(text).not.toMatch(/chấm tay, trong 3 ngày/);
    expect(dialog.querySelector('#regrade-hide-warning')?.textContent).toMatch(/phiếu kết quả hiện tại sẽ tạm ẩn/);
    expect(text).toMatch(/lý do để Aver xem lại/);
    expect(text).toMatch(/cho tới khi Aver chấm xong và trả bài mới/);
  }

  it('online essay with review_mode="ai_instant"', async () => {
    mount({ review_mode: 'ai_instant', credit_source: null });
    await expectOnlineCopy();
  });

  it('online essay known only by credit_source="online" (review_mode null)', async () => {
    mount({ review_mode: null, credit_source: 'online' });
    await expectOnlineCopy();
  });

  it('class essay (review_mode and credit_source both null) keeps the teacher copy', async () => {
    mount({ review_mode: null, credit_source: null });
    const btn = await screen.findByRole('button', { name: 'Yêu cầu chấm lại' });
    expect(btn.getAttribute('title')).toBe('Yêu cầu giáo viên chấm lại bài này');
    expect(screen.queryByText(/Trả lời trong 3 ngày/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Gửi thắc mắc về điểm cho Aver' })).toBeNull();
    fireEvent.click(btn);
    const dialog = await screen.findByRole('dialog');
    const text = dialog.textContent || '';
    expect(text).toMatch(/Giáo viên sẽ xem lại yêu cầu — có thể chấm lại bằng AI hoặc chấm tay, thường trong vài ngày\./);
    expect(text).toMatch(/lý do để giáo viên xem lại/);
    expect(text).not.toMatch(/Aver/);
  });
});
