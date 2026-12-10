import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const params = vi.hoisted(() => new URLSearchParams({ id: 'essay-s044' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-s044' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: 'off', accountId: 'learner-s044' }),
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
    'ai-content': 'aiContentAnalysis',
  },
  SECTION_RENDERERS: Object.fromEntries([
    'key-takeaways', 'overview', 'criteria', 'trajectory', 'mistakes', 'recurring',
    'lexical', 'sentence-structure', 'coherence', 'idea-development', 'counterargument',
    'improved', 'ai-content',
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

describe('K-D52-S044-REGRADE-WARNING — #regrade-modal temporary-hide warning', () => {
  it('shows temporary-hide warning alongside band outcome warning and preserves 50-char submit flow', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === '/api/writing/my-essays/essay-s044') {
        return {
          essay: {
            id: 'essay-s044',
            status: 'delivered',
            task_type: 'task2',
            prompt_text: 'Prompt text',
            essay_text: 'Student essay body',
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
      if (path === '/api/writing/essays/essay-s044/regrade-request') {
        return { request: null };
      }
      if (path === '/api/writing/tips') {
        return { tips: [] };
      }
      return {};
    });
    const post = vi.fn(async () => ({ request: { status: 'pending' } }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<WritingResultBehavior />);

    const openBtn = await screen.findByRole('button', { name: 'Yêu cầu chấm lại' });
    fireEvent.click(openBtn);

    const dialog = await screen.findByRole('dialog');
    expect(dialog.getAttribute('id')).toBe('regrade-modal');
    expect(within(dialog).getByText(/tăng, giữ nguyên, hoặc giảm/)).toBeTruthy();
    expect(
      within(dialog).getByText((_, node) =>
        Boolean(node?.id === 'regrade-hide-warning' && /phiếu kết quả hiện tại sẽ tạm ẩn cho tới khi giáo viên chấm xong và trả bài mới/.test(node.textContent || '')),
      ),
    ).toBeTruthy();

    const submitBtn = within(dialog).getByRole('button', { name: 'Gửi yêu cầu' }) as HTMLButtonElement;
    const textarea = dialog.querySelector('#regrade-reason') as HTMLTextAreaElement;
    expect(submitBtn.disabled).toBe(true);

    fireEvent.change(textarea, { target: { value: 'Quá ngắn.' } });
    expect(submitBtn.disabled).toBe(true);

    const validReason = 'Bài viết có nhiều ví dụ cụ thể nhưng phần Task Response đánh giá còn thiếu sót.';
    fireEvent.change(textarea, { target: { value: validReason } });
    expect(submitBtn.disabled).toBe(false);

    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(post).toHaveBeenCalledWith('/api/writing/essays/essay-s044/regrade-request', { reason: validReason });
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(screen.getByText('⏳ Đã gửi yêu cầu chấm lại — chờ giáo viên phản hồi.')).toBeTruthy();
  });
});
