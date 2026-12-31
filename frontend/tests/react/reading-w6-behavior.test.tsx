import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiState = vi.hoisted(() => ({
  get: vi.fn(),
  getWith: vi.fn(),
  post: vi.fn(),
  postWith: vi.fn(),
}));
const nav = vi.hoisted(() => ({ params: new URLSearchParams('') }));
const originalLocation = window.location;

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

beforeEach(() => {
  localStorage.clear();
  nav.params = new URLSearchParams('');
  apiGet = apiState.get;
  apiGetWith = apiState.getWith;
  apiPost = apiState.post;
  apiPostWith = apiState.postWith;
  apiGet.mockReset();
  apiGetWith.mockReset();
  apiPost.mockReset();
  apiPostWith.mockReset();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  if (typeof window.matchMedia !== 'function') {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    });
  }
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
    value: (t: string) => (t ? `<p>${t}</p>` : ''),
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
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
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

  it('ReadingDetail renders 0-tab without tablist, 2-pane data-count="2", and 3-pane Grammar tab with InlineStrong and plain-text XSS safety', async () => {
    const basePassage = {
      id: 'p-1',
      slug: 'solar-power',
      title: 'Solar Power',
      body_markdown: 'Paragraph one.',
      translation_vi: null as string | null,
      grammar_focus: [] as Array<Record<string, string>>,
      glossary: [],
      questions: [{ q_num: 1, question_type: 'mcq', prompt: 'Pick A.', payload: { options: ['A', 'B'] } }],
    };

    apiGetWith.mockResolvedValue(basePassage);
    const zeroPaneView = render(<ReadingDetail library="vocab" slug="solar-power" />);
    await screen.findByRole('heading', { level: 1, name: 'Solar Power' });
    expect(screen.queryByRole('tablist')).toBeNull();
    zeroPaneView.unmount();

    apiGetWith.mockResolvedValue({ ...basePassage, translation_vi: 'Đoạn một.' });
    const twoPaneView = render(<ReadingDetail library="vocab" slug="solar-power" />);
    const tablist2 = await screen.findByRole('tablist', { name: 'Chế độ xem bài đọc' });
    expect(tablist2.getAttribute('data-count')).toBe('2');
    expect(screen.getByRole('tab', { name: 'Văn bản gốc' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Bài dịch' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Phân tích grammar' })).toBeNull();
    twoPaneView.unmount();

    apiGetWith.mockResolvedValue({
      ...basePassage,
      translation_vi: 'Đoạn một.',
      grammar_focus: [
        {
          point: 'Passive voice',
          example: 'Power **is stored** cleanly.',
          analysis: 'Plain <img src=x onerror=alert(1)><script>window.__xss=1</script> check.',
        },
      ],
    });
    const threePaneView = render(<ReadingDetail library="skill" slug="solar-power" />);
    const tablist3 = await screen.findByRole('tablist', { name: 'Chế độ xem bài đọc' });
    expect(tablist3.getAttribute('data-count')).toBe('3');
    expect(screen.getByRole('tab', { name: 'Văn bản gốc' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Bài dịch' })).toBeTruthy();
    const grammarTab = screen.getByRole('tab', { name: 'Phân tích grammar' });
    fireEvent.click(grammarTab);
    expect(grammarTab.getAttribute('aria-selected')).toBe('true');
    const grammarPanel = threePaneView.container.querySelector('#rv-panel-grammar');
    expect(grammarPanel?.hasAttribute('hidden')).toBe(false);
    expect(grammarPanel?.querySelector('strong')?.textContent).toBe('is stored');
    expect(grammarPanel?.textContent).toContain('<img src=x onerror=alert(1)><script>window.__xss=1</script>');
    expect(grammarPanel?.querySelectorAll('script, img[src="x"]').length).toBe(0);
    expect((window as any).__xss).toBeUndefined();
    threePaneView.unmount();
  });

  it('ReadingReviewWorkspace wires student AverFeedback, solution toggle without highlight, noRedirect on anon 401/403, 409 state, and admin preview', async () => {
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
        passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Body text sentence.' }],
        review: [{
          q_num: 1,
          passage_order: 1,
          correct: true,
          user_answer: 'A',
          expected: 'A',
          prompt: 'Q1',
          explanation: 'Evidence explanation text.',
          solution: { source_excerpt: 'Body text sentence.', tips: 'Look at paragraph 1.' },
        }],
        my_flagged_q_nums: [],
      };
    });

    const studentView = render(<ReadingReviewWorkspace />);
    expect(await screen.findByText('Student Review W6')).toBeTruthy();
    expect(apiGetWith).toHaveBeenCalledWith(
      '/api/reading/test/attempts/att-w6/review',
      { 'X-Reading-Anon': 'tok-w6' },
      expect.objectContaining({ noRedirect: true, signal: expect.any(AbortSignal) }),
    );
    const backLink = screen.getByRole('link', { name: /Về kết quả thi thử/i });
    expect(backLink.getAttribute('href')).toBe('/tests/mock/result?sitting=sit-w6');

    await waitFor(() => {
      expect(studentView.container.querySelector('#rr-passage-pane p')?.textContent).toContain('Body text sentence.');
    });

    expect(screen.getByText('Xem lời giải')).toBeTruthy();
    const detailPanel = studentView.container.querySelector('.rr-card__detail');
    expect(detailPanel?.hasAttribute('hidden')).toBe(true);
    fireEvent.click(studentView.container.querySelector('.rr-card__top')!);
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(screen.getByText('Ẩn lời giải')).toBeTruthy();
    expect(detailPanel?.hasAttribute('hidden')).toBe(false);
    expect(studentView.container.querySelector('.rr-src-hl')).toBeNull();
    expect(studentView.container.querySelectorAll('mark.rr-practice-quote')).toHaveLength(0);
    fireEvent.click(studentView.container.querySelector('.rr-card__top')!);
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(screen.getByText('Xem lời giải')).toBeTruthy();
    expect(detailPanel?.hasAttribute('hidden')).toBe(true);
    expect(studentView.container.querySelector('.rr-src-hl')).toBeNull();
    expect(studentView.container.querySelectorAll('mark.rr-practice-quote')).toHaveLength(0);

    fireEvent.click(studentView.container.querySelector('.rr-card__top')!);
    fireEvent.click(screen.getByRole('button', { name: 'Đến đoạn này trong bài đọc' }));
    await waitFor(() => {
      const highlighted = studentView.container.querySelector('#rr-passage-pane p.rr-src-hl');
      expect(highlighted?.textContent).toContain('Body text sentence.');
    });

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

    // Item 421: the class is set in an effect after the data arrives, so wait
    // for it (default timeout), and prove it was not already on the body.
    expect(document.body.classList.contains('is-exam-preview')).toBe(false);
    const previewView = render(<ReadingReviewWorkspace />);
    expect(await screen.findByText('Admin Preview W6')).toBeTruthy();
    expect(apiGetWith).toHaveBeenCalledWith(
      '/admin/reading/content/tests/test-uuid-6/preview',
      undefined,
      expect.objectContaining({ noRedirect: true, signal: expect.any(AbortSignal) }),
    );
    await waitFor(() => expect(document.body.classList.contains('is-exam-preview')).toBe(true));
    expect(screen.getByText(/XEM TRƯỚC/i)).toBeTruthy();
    expect(fb.mountSurvey).not.toHaveBeenCalled();
    expect(fb.attachCardFlag).not.toHaveBeenCalled();
    previewView.unmount();

    for (const statusCode of [401, 403]) {
      const replaceSpy = vi.fn();
      window.history.replaceState(null, '', `/reading/review?attempt_id=att-anon-${statusCode}&anon=stale-tok`);
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...originalLocation, search: `?attempt_id=att-anon-${statusCode}&anon=stale-tok`, replace: replaceSpy },
      });
      apiGetWith.mockRejectedValueOnce(Object.assign(new Error(`HTTP ${statusCode}`), { status: statusCode }));
      const deniedView = render(<ReadingReviewWorkspace />);
      expect(await screen.findByText(/không còn hiệu lực hoặc thuộc phiên khác/)).toBeTruthy();
      expect(apiGetWith).toHaveBeenCalledWith(
        `/api/reading/test/attempts/att-anon-${statusCode}/review`,
        { 'X-Reading-Anon': 'stale-tok' },
        expect.objectContaining({ noRedirect: true, signal: expect.any(AbortSignal) }),
      );
      expect(replaceSpy).not.toHaveBeenCalled();
      deniedView.unmount();
    }

    window.history.replaceState(null, '', '/reading/review?attempt_id=att-409');
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    apiGetWith.mockRejectedValueOnce(Object.assign(new Error('HTTP 409'), { status: 409 }));
    const unsubmittedView = render(<ReadingReviewWorkspace />);
    expect(await screen.findByText(/Bài làm này chưa nộp/)).toBeTruthy();
    unsubmittedView.unmount();
  });

  it('MockExamLayout loads speaking-debt.js and MockExamRunner covers SpeakingDebt, released redirect, in-flight Writing edit + pagehide keepalive, and hidden-tab integrity', async () => {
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

    (window as any).__AVER_RUNTIME_CONFIG__ = { examRoomSurfaces: ['mock'] };
    nav.params = new URLSearchParams('sitting=sit-w6-autow');
    let resolveWritingSave!: (value: unknown) => void;
    const writingPosts: Array<{ body: any; opts: any }> = [];
    const integrityPosts: Array<{ body: any; opts: any }> = [];
    apiGetWith.mockResolvedValue({
      sitting: {
        id: 'sit-w6-autow',
        user_id: 'learner-w6',
        status: 'lrw_in_progress',
        listening_submitted_at: '2026-12-01T00:00:00Z',
        reading_submitted_at: '2026-12-01T00:00:00Z',
      },
      exam: {
        reading_test_code: 'rt-1',
        reading_title: 'Mock Writing W6',
        writing_task1: 'Task 1 prompt',
        writing_task2: 'Task 2 prompt',
        writing_minutes: 60,
      },
      active_section: 'writing',
      section_time_left_seconds: 1800,
      section_duration_seconds: 3600,
    });
    apiPostWith.mockImplementation((path: string, body: any, _headers: any, opts: any) => {
      if (path.endsWith('/writing')) {
        writingPosts.push({ body, opts });
        if (writingPosts.length === 1) {
          return new Promise((resolve) => { resolveWritingSave = resolve; });
        }
        return Promise.resolve({});
      }
      if (path.endsWith('/integrity')) {
        integrityPosts.push({ body, opts });
      }
      return Promise.resolve({});
    });

    let nowMs = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const writingView = render(<MockExamRunner />);
    await waitFor(() => {
      expect(writingView.container.querySelector('[data-mock-writing-room]')).toBeTruthy();
    });
    const task1Box = await screen.findByRole('textbox', { name: 'Answer for Task 1' }) as HTMLTextAreaElement;
    await waitFor(() => expect(task1Box.readOnly).toBe(false));
    const firstDraft = 'A'.repeat(405);
    fireEvent.change(task1Box, { target: { value: firstDraft } });
    await waitFor(() => expect(writingPosts).toHaveLength(1));
    expect(writingPosts[0].opts?.keepalive).toBe(false);

    const secondDraft = `${firstDraft} edited while saving`;
    fireEvent.change(task1Box, { target: { value: secondDraft } });
    expect(document.visibilityState).toBe('visible');
    window.dispatchEvent(new Event('pagehide'));

    await waitFor(() => expect(
      writingPosts.some((p) => p.opts?.keepalive === true && p.body.task1_text === secondDraft),
    ).toBe(true));
    const pagehideSave = writingPosts.find((p) => p.opts?.keepalive === true && p.body.task1_text === secondDraft);
    expect(pagehideSave).toBeTruthy();
    expect(writingPosts[0].body.task1_text).toBe(firstDraft);
    expect(integrityPosts.some((p) => (p.body?.blur_count ?? 0) >= 1)).toBe(false);
    resolveWritingSave?.({});
    writingView.unmount();

    writingPosts.length = 0;
    integrityPosts.length = 0;
    nav.params = new URLSearchParams('sitting=sit-w6-integ');
    apiGetWith.mockResolvedValue({
      sitting: {
        id: 'sit-w6-integ',
        user_id: 'learner-w6',
        status: 'lrw_in_progress',
        listening_submitted_at: '2026-12-01T00:00:00Z',
        reading_submitted_at: '2026-12-01T00:00:00Z',
      },
      exam: {
        reading_test_code: 'rt-1',
        reading_title: 'Mock Integrity W6',
        writing_task1: 'Task 1 prompt',
        writing_task2: 'Task 2 prompt',
        writing_minutes: 60,
      },
      active_section: 'writing',
      section_time_left_seconds: 1800,
      section_duration_seconds: 3600,
    });
    const integrityView = render(<MockExamRunner />);
    await waitFor(() => {
      expect(integrityView.container.querySelector('[data-mock-writing-room]')).toBeTruthy();
    });
    const integrityTask1Box = await screen.findByRole('textbox', { name: 'Answer for Task 1' }) as HTMLTextAreaElement;
    await waitFor(() => expect(integrityTask1Box.readOnly).toBe(false));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    nowMs += 3_000;
    window.dispatchEvent(new Event('pagehide'));

    await waitFor(() => {
      const pagehideIntegrity = integrityPosts.find((p) => p.opts?.keepalive === true && p.body?.blur_count >= 1);
      expect(pagehideIntegrity).toBeTruthy();
      expect(pagehideIntegrity!.body.blur_count).toBeGreaterThanOrEqual(1);
      expect(pagehideIntegrity!.body.blur_seconds).toBeGreaterThanOrEqual(3);
    });
    integrityView.unmount();

    delete (window as any).__AVER_RUNTIME_CONFIG__;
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

  it('MockExamRunner /integrity bumps resumes only when resuming a live sitting (not on creation or ended sitting)', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const integrityCalls: Array<{ path: string; body: any }> = [];
    const debt = (window as any).SpeakingDebt;

    // 1. New sitting created via POST /sittings (created: true): resumes must NOT increment.
    nav.params = new URLSearchParams('code=MOCK-NEW-W6');
    apiGetWith.mockResolvedValueOnce({
      sitting: { id: 'sit-new-6', user_id: 'learner-w6', status: 'registered' },
      exam: { reading_test_code: 'rt-1', reading_title: 'Mock New W6' },
      active_section: 'not_started',
    });
    apiPostWith.mockImplementation((path: string, body: any) => {
      if (path.endsWith('/sittings')) return Promise.resolve({ id: 'sit-new-6', created: true });
      if (path.endsWith('/integrity')) integrityCalls.push({ path, body });
      return Promise.resolve(path.endsWith('/MOCK-NEW-W6/sittings') ? { id: 'sit-new-6', created: true } : {});
    });

    const createdView = render(<MockExamRunner />);
    await waitFor(() => expect(debt.retryAll).toHaveBeenCalledTimes(1));
    // 1127 + 972: signed-out answer throws and legacy open-sitting keeps 60s timeout.
    expect(apiPostWith).toHaveBeenCalledWith(
      '/api/mock-exams/MOCK-NEW-W6/sittings',
      {},
      undefined,
      { timeoutMs: 60_000, rejectUnauthorized: true },
    );
    expect(integrityCalls).toHaveLength(0);
    expect(localStorage.getItem('mock-integrity:sit-new-6')).toBeNull();
    createdView.unmount();

    // 2. Re-entering live sittings (?sitting= in MOCK_LIVE_STATUSES: registered & lrw_in_progress): resumes === 1.
    for (const [idx, liveStatus] of (['registered', 'lrw_in_progress'] as const).entries()) {
      integrityCalls.length = 0;
      debt.retryAll.mockClear();
      const liveId = `sit-live-${idx}`;
      nav.params = new URLSearchParams(`sitting=${liveId}`);
      apiGetWith.mockResolvedValueOnce({
        sitting: { id: liveId, user_id: 'learner-w6', status: liveStatus },
        exam: { reading_test_code: 'rt-1', reading_title: `Mock Live ${liveStatus}` },
        active_section: liveStatus === 'registered' ? 'not_started' : 'reading',
        section_time_left_seconds: 1800,
        section_duration_seconds: 3600,
      });

      const liveView = render(<MockExamRunner />);
      await waitFor(() => {
        expect(integrityCalls).toContainEqual(expect.objectContaining({
          path: `/api/mock-exams/sittings/${liveId}/integrity`,
          body: expect.objectContaining({ resumes: 1 }),
        }));
      });
      await waitFor(() => expect(debt.retryAll).toHaveBeenCalledTimes(1));
      expect(JSON.parse(localStorage.getItem(`mock-integrity:${liveId}`) || '{}').resumes).toBe(1);
      liveView.unmount();
    }

    // 3. Ended/collected sitting (status outside MOCK_LIVE_STATUSES): resumes must NOT increment.
    integrityCalls.length = 0;
    debt.retryAll.mockClear();
    nav.params = new URLSearchParams('sitting=sit-ended-6');
    apiGetWith.mockResolvedValueOnce({
      sitting: { id: 'sit-ended-6', user_id: 'learner-w6', status: 'all_submitted' },
      exam: { reading_test_code: 'rt-1', reading_title: 'Mock Ended W6' },
      active_section: 'done',
    });

    const endedView = render(<MockExamRunner />);
    await waitFor(() => expect(debt.retryAll).toHaveBeenCalledTimes(1));
    expect(integrityCalls).toHaveLength(0);
    expect(localStorage.getItem('mock-integrity:sit-ended-6')).toBeNull();
    endedView.unmount();
  });
});
