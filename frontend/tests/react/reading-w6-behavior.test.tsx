import type { ReactNode } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ params: new URLSearchParams('') }));

vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/script', () => ({
  default: ({ src, strategy }: { src?: string; strategy?: string }) => (
    <script data-next-script={src} data-strategy={strategy} />
  ),
}));
vi.mock('@/components/authed-shell', () => ({
  AuthedShell: ({ extraScripts, children }: { extraScripts?: ReactNode; children?: ReactNode }) => (
    <div data-testid="authed-shell">
      {extraScripts}
      {children}
    </div>
  ),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-w6', email: 'w6@aver.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import MockExamLayout from '@/app/(authed-mock-exam)/layout';
import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';
import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';
import { ReadingMiniTestBehavior } from '@/app/(authed-reading)/reading/mini-test/reading-mini-test-behavior';
import { ReadingTestBehavior } from '@/app/(authed-reading)/reading/test/reading-test-behavior';
import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';

let apiGet: ReturnType<typeof vi.fn>;
let apiGetWith: ReturnType<typeof vi.fn>;
let apiPost: ReturnType<typeof vi.fn>;
let apiPostWith: ReturnType<typeof vi.fn>;
const originalLocation = window.location;

beforeEach(() => {
  localStorage.clear();
  nav.params = new URLSearchParams('');
  apiGet = vi.fn();
  apiGetWith = vi.fn();
  apiPost = vi.fn();
  apiPostWith = vi.fn();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: apiGet,
      getWith: apiGetWith,
      post: apiPost,
      postWith: apiPostWith,
      patch: vi.fn(),
      patchWith: vi.fn(),
    },
  });
  Object.defineProperty(window, 'renderMarkdown', {
    configurable: true,
    value: (t: string) => t,
  });
  Object.defineProperty(window, 'AverFeedback', {
    configurable: true,
    value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() },
  });
  Object.defineProperty(window, 'SpeakingDebt', {
    configurable: true,
    value: { retryAll: vi.fn() },
  });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  document.body.className = '';
  window.history.replaceState(null, '', '/');
});

describe('LEGACYJS-0075 W6 Reading & Mock behavioral parity', () => {
  it('ReadingTestBehavior and ReadingMiniTestBehavior stamp ?from=full and ?from=mini on exam card links', async () => {
    apiGetWith.mockImplementation(async (path: string) => {
      if (path.includes('test_type=full')) {
        return {
          total: 1,
          items: [{ id: '1', test_id: 'AC-R1', title: 'Academic Reading 1', module: 'academic', passage_count: 3, total_questions: 40 }],
        };
      }
      if (path.includes('test_type=mini')) {
        return {
          total: 5,
          items: [{ id: '2', test_id: 'MINI-R1', title: 'Mini Reading 1', module: 'academic', passage_count: 1 }],
        };
      }
      return { resume: [], recent_attempts: [] };
    });

    const fullView = render(<ReadingTestBehavior />);
    const fullLink = await screen.findByRole('link', { name: 'Bắt đầu bài thi Academic Reading 1' });
    expect(fullLink.getAttribute('href')).toContain('from=full');
    expect(apiGetWith).toHaveBeenCalledWith(
      expect.stringContaining('test_type=full'),
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    fullView.unmount();

    const miniView = render(<ReadingMiniTestBehavior />);
    const miniLink = await screen.findByRole('link', { name: 'Bắt đầu mini test Mini Reading 1' });
    expect(miniLink.getAttribute('href')).toContain('from=mini');
    expect(miniView.container.querySelector('#rv-result-count')?.textContent).toBe('5 mini test · đang hiển thị 1');
    expect(miniView.container.querySelector('.rv-card__cta')?.textContent).toContain('Bắt đầu mini test');
    expect(apiGetWith).toHaveBeenCalledWith(
      expect.stringContaining('test_type=mini'),
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    miniView.unmount();
  });

  it('ReadingDetail renders 2-pane data-count="2" without grammar and all three Vietnamese pane labels with grammar', async () => {
    const basePassage = {
      id: 'p-1',
      slug: 'solar-power',
      title: 'Solar Power',
      body_markdown: 'Paragraph one.',
      translation_vi: 'Đoạn một.',
      grammar_focus: [],
      glossary: [],
      questions: [{ q_num: 1, question_type: 'mcq', prompt: 'Pick A.', payload: { options: ['A', 'B'] } }],
    };

    apiGetWith.mockResolvedValue(basePassage);
    const twoPaneView = render(<ReadingDetail library="vocab" slug="solar-power" />);
    const tablist2 = await screen.findByRole('tablist', { name: 'Chế độ xem bài đọc' });
    expect(tablist2.getAttribute('data-count')).toBe('2');
    expect(screen.getByRole('tab', { name: 'Văn bản gốc' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Bài dịch' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Phân tích grammar' })).toBeNull();
    twoPaneView.unmount();

    apiGetWith.mockResolvedValue({
      ...basePassage,
      grammar_focus: [{ point: 'Passive voice', example: 'Power **is stored**.', analysis: 'Focuses on result.' }],
    });
    const threePaneView = render(<ReadingDetail library="skill" slug="solar-power" />);
    const tablist3 = await screen.findByRole('tablist', { name: 'Chế độ xem bài đọc' });
    expect(tablist3.getAttribute('data-count')).toBe('3');
    expect(screen.getByRole('tab', { name: 'Văn bản gốc' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Bài dịch' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Phân tích grammar' })).toBeTruthy();
    threePaneView.unmount();
  });

  it('ReadingReviewWorkspace wires student AverFeedback with anonId + mock back target, and neutralizes admin preview', async () => {
    window.history.replaceState(null, '', '/reading/review?attempt_id=att-w6&anon=tok-w6&from=mock&sitting=sit-w6');
    apiGetWith.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/review-notes')) return { notes: [] };
      return {
        attempt_id: 'att-w6',
        status: 'submitted',
        test_id: 'T-W6',
        title: 'Student Review W6',
        score: 30,
        max_score: 40,
        band_estimate: 7.0,
        skill_breakdown: {},
        passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Body text.' }],
        review: [{ q_num: 1, passage_order: 1, correct: true, user_answer: 'A', expected: 'A', prompt: 'Q1' }],
        my_flagged_q_nums: [],
      };
    });

    const studentView = render(<ReadingReviewWorkspace />);
    expect(await screen.findByText('Student Review W6')).toBeTruthy();
    expect(apiGetWith).toHaveBeenCalledWith(
      '/api/reading/test/attempts/att-w6/review',
      { 'X-Reading-Anon': 'tok-w6' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const backLink = screen.getByRole('link', { name: /Về kết quả thi thử/i });
    expect(backLink.getAttribute('href')).toBe('/tests/mock/result?sitting=sit-w6');

    const fb = (window as any).AverFeedback;
    await waitFor(() => {
      expect(fb.mountSurvey).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({ skill: 'reading', attemptId: 'att-w6', hasAudio: false, anonId: 'tok-w6', qNums: [1] }),
      );
      expect(fb.attachCardFlag).toHaveBeenCalledWith(
        expect.objectContaining({ skill: 'reading', attemptId: 'att-w6', qNum: 1, anonId: 'tok-w6' }),
      );
    });
    studentView.unmount();

    vi.clearAllMocks();
    window.history.replaceState(null, '', '/reading/review?admin_test_id=test-uuid-6');
    apiGetWith.mockResolvedValue({
      attempt_id: null,
      status: 'submitted',
      preview: true,
      test_id: 'T-PREVIEW',
      title: 'Admin Preview W6',
      passages: [{ passage_order: 1, title: 'P1', body_markdown: 'Preview passage.' }],
      review: [{ q_num: 1, passage_order: 1, correct: false, user_answer: '', expected: 'A', prompt: 'Q1' }],
    });

    const previewView = render(<ReadingReviewWorkspace />);
    expect(await screen.findByText('Admin Preview W6')).toBeTruthy();
    expect(apiGetWith).toHaveBeenCalledWith(
      '/admin/reading/content/tests/test-uuid-6/preview',
      undefined,
      expect.objectContaining({ noRedirect: true, signal: expect.any(AbortSignal) }),
    );
    expect(document.body.classList.contains('is-exam-preview')).toBe(true);
    expect(screen.getByText(/XEM TRƯỚC/i)).toBeTruthy();
    expect(fb.mountSurvey).not.toHaveBeenCalled();
    expect(fb.attachCardFlag).not.toHaveBeenCalled();
    previewView.unmount();

    const replaceSpy = vi.fn();
    window.history.replaceState(null, '', '/reading/review?attempt_id=att-anon-403&anon=stale-tok');
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, search: '?attempt_id=att-anon-403&anon=stale-tok', replace: replaceSpy },
    });
    apiGetWith.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    const deniedView = render(<ReadingReviewWorkspace />);
    expect(await screen.findByText(/không còn hiệu lực hoặc thuộc phiên khác/)).toBeTruthy();
    expect(replaceSpy).not.toHaveBeenCalled();
    deniedView.unmount();
  });

  it('MockExamLayout loads speaking-debt.js and MockExamRunner calls SpeakingDebt.retryAll after auth state load and redirects released sittings', async () => {
    const layoutView = render(<MockExamLayout><div>Mock child</div></MockExamLayout>);
    expect(layoutView.container.querySelector('script[data-next-script="/js/speaking-debt.js"]')).toBeTruthy();
    layoutView.unmount();

    const replaceSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, replace: replaceSpy },
    });
    nav.params = new URLSearchParams('sitting=sit-w6');

    let resolveState!: (value: unknown) => void;
    apiGetWith.mockImplementation((path: string) => {
      if (path === '/api/mock-exams/sittings/sit-w6') {
        return new Promise((resolve) => {
          resolveState = resolve;
        });
      }
      return Promise.resolve({});
    });
    apiPostWith.mockResolvedValue({});

    const runnerView = render(<MockExamRunner />);
    await waitFor(() => expect(apiGetWith).toHaveBeenCalledWith(
      '/api/mock-exams/sittings/sit-w6',
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ));
    const debt = (window as any).SpeakingDebt;
    expect(debt.retryAll).not.toHaveBeenCalled();

    resolveState({
      sitting: { id: 'sit-w6', user_id: 'learner-w6', status: 'lrw_in_progress' },
      exam: { reading_test_code: 'rt-1', reading_title: 'Mock W6' },
      active_section: 'reading',
      section_time_left_seconds: 1800,
      section_duration_seconds: 3600,
    });

    await waitFor(() => expect(debt.retryAll).toHaveBeenCalledTimes(1));
    expect(replaceSpy).not.toHaveBeenCalled();
    runnerView.unmount();

    nav.params = new URLSearchParams('sitting=sit-rel-6');
    apiGetWith.mockResolvedValue({
      sitting: { id: 'sit-rel-6', user_id: 'learner-w6', status: 'released' },
      exam: { reading_test_code: 'rt-1', reading_title: 'Mock W6' },
    });
    const releasedView = render(<MockExamRunner />);
    await waitFor(() => {
      expect(replaceSpy).toHaveBeenCalledWith('/tests/mock/result?sitting=sit-rel-6');
    });
    releasedView.unmount();
  });
});
