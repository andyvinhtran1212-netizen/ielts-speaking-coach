// D-203 / READING-STALE-TAB-SUBMIT-1: non-room Reading submit sends only
// unacknowledged or unsynced answers so stale tabs do not overwrite newer edits.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ReadingExamSession,
  readingSubmitAnswers,
} from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.com' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const makeTest = () => ({
  test_id: 'test-1',
  title: 'Reading Test 1',
  time_limit_minutes: 60,
  total_questions: 3,
  passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Passage text' }],
  questions: [
    { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Question 1' },
    { q_num: 2, passage_order: 1, question_type: 'short_answer', prompt: 'Question 2' },
    { q_num: 3, passage_order: 1, question_type: 'short_answer', prompt: 'Question 3' },
  ],
});

const makeAttempt = (answers: { q_num: number; user_answer: string }[]) => ({
  attempt_id: 'attempt-1',
  started_at: new Date(Date.now() - 60_000).toISOString(),
  time_limit_minutes: 60,
  answers,
  renderer_affinity: 'next',
});

describe('readingSubmitAnswers helper', () => {
  it('returns empty array when all answers are confirmed by server and coordinator snapshot is empty', () => {
    const out = readingSubmitAnswers({
      coordinator: { snapshot: () => new Map() },
      answers: new Map([[1, 'alpha'], [3, 'A']]),
      serverAnswers: new Map([[1, 'alpha'], [3, 'A']]),
    });
    expect(out).toEqual([]);
  });

  it('includes only pending/failed question from coordinator when others match server', () => {
    const out = readingSubmitAnswers({
      coordinator: { snapshot: () => new Map([[2, 'failed']]) },
      answers: new Map([[1, 'alpha'], [2, 'beta']]),
      serverAnswers: new Map([[1, 'alpha']]),
    });
    expect(out).toEqual([{ q_num: 2, user_answer: 'beta' }]);
  });

  it('omits stale tab answer (Q3="A") untouched since boot even if another tab changed server to "B"', () => {
    const out = readingSubmitAnswers({
      coordinator: { snapshot: () => new Map() },
      answers: new Map([[3, 'A']]),
      serverAnswers: new Map([[3, 'A']]),
    });
    expect(out).toEqual([]);
  });

  it('recovers unsynced answer after coordinator rebuild when keepalive failed', () => {
    const out = readingSubmitAnswers({
      coordinator: { snapshot: () => new Map() },
      answers: new Map([[1, 'new-value'], [3, 'same']]),
      serverAnswers: new Map([[1, 'old-value'], [3, 'same']]),
    });
    expect(out).toEqual([{ q_num: 1, user_answer: 'new-value' }]);
  });

  it('sends empty string when a saved answer was cleared locally and keepalive failed after coordinator rebuild', () => {
    const out = readingSubmitAnswers({
      coordinator: { snapshot: () => new Map() },
      answers: new Map([[3, 'same']]),
      serverAnswers: new Map([[1, 'saved-before'], [3, 'same']]),
    });
    expect(out).toEqual([{ q_num: 1, user_answer: '' }]);
  });

  it('falls back to all local answers when coordinator is null (adminPreview)', () => {
    const out = readingSubmitAnswers({
      coordinator: null,
      answers: new Map([[1, 'one'], [3, 'three']]),
      serverAnswers: new Map([[1, 'one']]),
    });
    expect(out).toEqual([{ q_num: 1, user_answer: 'one' }, { q_num: 3, user_answer: 'three' }]);
  });
});

describe('ReadingExamSession non-room submit()', () => {
  beforeEach(() => {
    Object.assign(window, {
      renderMarkdown: (text: string) => `<p>${text}</p>`,
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: [] },
    });
    window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1&from=mini');
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
    delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
  });

  it('updates serverAnswersRef on normal saveAnswer and submits only failed/unsynced answers (omitting stale Q3 and acked Q1)', async () => {
    const patchWith = vi.fn(async (_url: string, body: { q_num: number; user_answer: string }) => {
      if (body.q_num === 2) throw Object.assign(new Error('HTTP 422'), { status: 422 });
      return { attempt_id: 'attempt-1', q_num: body.q_num };
    });
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return { attempt_id: 'attempt-1', score: 2, max_score: 3, per_question: [] };
    });
    const getWith = vi.fn(async (url: string) => {
      if (url.includes('/boot')) {
        return {
          test: makeTest(),
          in_progress: makeAttempt([
            { q_num: 1, user_answer: 'old-1' },
            { q_num: 3, user_answer: 'A' },
          ]),
        };
      }
      return {};
    });
    Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith } });

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));

    const inputs = await screen.findAllByRole('textbox');
    expect(inputs).toHaveLength(3);

    fireEvent.change(inputs[0], { target: { value: 'edited-1' } });
    fireEvent.change(inputs[1], { target: { value: 'unsaved-2' } });

    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Submit answers' }));

    await waitFor(() => {
      expect(postWith.mock.calls.some(([url]) => String(url).endsWith('/submit'))).toBe(true);
    });
    const submitCall = postWith.mock.calls.find(([url]) => String(url).endsWith('/submit'))!;
    expect(submitCall[1]).toEqual({
      answers: [{ q_num: 2, user_answer: 'unsaved-2' }],
    });
  });

  it('sends user_answer: "" when a saved answer is cleared and its PATCH fails', async () => {
    const patchWith = vi.fn(async (_url: string, body: { q_num: number; user_answer: string }) => {
      if (body.q_num === 1 && body.user_answer === '') {
        throw Object.assign(new Error('HTTP 422'), { status: 422 });
      }
      return { attempt_id: 'attempt-1', q_num: body.q_num };
    });
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return { attempt_id: 'attempt-1', score: 1, max_score: 3, per_question: [] };
    });
    const getWith = vi.fn(async (url: string) => {
      if (url.includes('/boot')) {
        return {
          test: makeTest(),
          in_progress: makeAttempt([
            { q_num: 1, user_answer: 'saved-1' },
            { q_num: 3, user_answer: 'keep-3' },
          ]),
        };
      }
      return {};
    });
    Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith } });

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));

    const inputs = await screen.findAllByRole('textbox');
    fireEvent.change(inputs[0], { target: { value: '' } });

    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Submit answers' }));

    await waitFor(() => {
      expect(postWith.mock.calls.some(([url]) => String(url).endsWith('/submit'))).toBe(true);
    });
    const submitCall = postWith.mock.calls.find(([url]) => String(url).endsWith('/submit'))!;
    expect(submitCall[1]).toEqual({
      answers: [{ q_num: 1, user_answer: '' }],
    });
  });

  it('ignores delayed PATCH from attempt-1 after boot() switches to attempt-2, while preserving attempt-2 real clears', async () => {
    vi.useFakeTimers();
    let bootCount = 0;
    let resolveOldPatch!: (value: unknown) => void;
    const patchCalls: { url: string; body: { q_num: number; user_answer: string } }[] = [];

    const patchWith = vi.fn((url: string, body: { q_num: number; user_answer: string }) => {
      patchCalls.push({ url, body });
      if (url.includes('/attempt-1/')) {
        return new Promise((resolve) => { resolveOldPatch = resolve; });
      }
      if (url.includes('/attempt-2/') && body.q_num === 2 && body.user_answer === '') {
        return Promise.reject(Object.assign(new Error('HTTP 422'), { status: 422 }));
      }
      return Promise.resolve({ attempt_id: 'attempt-2', q_num: body.q_num });
    });

    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.includes('/attempt-1/submit')) {
        throw Object.assign(new Error('HTTP 500'), { status: 500 });
      }
      return { attempt_id: 'attempt-2', score: 1, max_score: 3, per_question: [] };
    });

    const getWith = vi.fn(async (url: string) => {
      if (url.includes('/boot')) {
        bootCount += 1;
        if (bootCount === 1) {
          return {
            test: makeTest(),
            in_progress: {
              ...makeAttempt([{ q_num: 1, user_answer: 'old-1' }, { q_num: 2, user_answer: 'keep-2' }]),
              attempt_id: 'attempt-1',
            },
          };
        }
        return {
          test: makeTest(),
          in_progress: {
            ...makeAttempt([{ q_num: 1, user_answer: 'fresh-2' }, { q_num: 2, user_answer: 'clear-me' }]),
            attempt_id: 'attempt-2',
          },
        };
      }
      return {};
    });
    Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith } });

    render(<ReadingExamSession />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    fireEvent.click(screen.getByRole('button', { name: 'Resume test' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const inputsAttempt1 = screen.getAllByRole('textbox') as HTMLInputElement[];
    fireEvent.change(inputsAttempt1[0], { target: { value: 'stale-edit-1' } });
    // Trigger attempt-1 debounce PATCH and keep it pending in-flight
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(patchCalls.some((c) => c.url.includes('/attempt-1/') && c.body.user_answer === 'stale-edit-1')).toBe(true);

    // Submit attempt-1 -> advance past flush timeout (20s) + bounded save (15s) -> /submit 500 -> error screen
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit answers' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });

    // Click "Thử lại" -> boot() switches active attempt to attempt-2
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole('button', { name: 'Resume test' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Late resolution of attempt-1 PATCH MUST NOT overwrite attempt-2's baseline for q1 ('fresh-2')
    await act(async () => {
      resolveOldPatch({ attempt_id: 'attempt-1', q_num: 1 });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Leave q1 ('fresh-2') untouched in attempt-2, and clear q2 ('clear-me' -> '') whose PATCH fails
    const inputsAttempt2 = screen.getAllByRole('textbox') as HTMLInputElement[];
    expect(inputsAttempt2[0].value).toBe('fresh-2');
    fireEvent.change(inputsAttempt2[1], { target: { value: '' } });

    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit answers' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });

    const attempt2Submit = postWith.mock.calls.find(([url]) => String(url).includes('/attempt-2/submit'))!;
    expect(attempt2Submit).toBeTruthy();
    // Q1 was untouched in attempt-2 (must NOT be submitted despite delayed attempt-1 PATCH);
    // Q2 was cleared in attempt-2 with failed PATCH (must send user_answer: '').
    expect(attempt2Submit[1]).toEqual({
      answers: [{ q_num: 2, user_answer: '' }],
    });
  });

  it('drains delayed first PATCH and re-confirms newer edit before non-room submit completes', async () => {
    vi.useFakeTimers();
    let releaseFirstPatch!: (value: unknown) => void;
    const patchValues: string[] = [];

    const patchWith = vi.fn((_url: string, body: { q_num: number; user_answer: string }) => {
      patchValues.push(body.user_answer);
      if (patchValues.length === 1) {
        return new Promise((resolve) => { releaseFirstPatch = resolve; });
      }
      return Promise.resolve({ attempt_id: 'attempt-1', q_num: body.q_num });
    });
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return { attempt_id: 'attempt-1', score: 1, max_score: 3, per_question: [] };
    });
    const getWith = vi.fn(async (url: string) => {
      if (url.includes('/boot')) {
        return {
          test: makeTest(),
          in_progress: makeAttempt([{ q_num: 1, user_answer: 'old-1' }]),
        };
      }
      return {};
    });
    Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith } });

    render(<ReadingExamSession />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole('button', { name: 'Resume test' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const inputs = screen.getAllByRole('textbox') as HTMLInputElement[];
    fireEvent.change(inputs[0], { target: { value: 'first-1' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(patchValues).toEqual(['first-1']);

    // Edit to 'second-1' whose PATCH resolves immediately while 'first-1' is still in flight
    fireEvent.change(inputs[0], { target: { value: 'second-1' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(patchValues).toEqual(['first-1', 'second-1']);

    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit answers' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Submit must wait while delayed 'first-1' PATCH is still pending
    expect(postWith.mock.calls.some(([url]) => String(url).endsWith('/submit'))).toBe(false);

    // Release delayed 'first-1' PATCH -> coordinator drains and re-confirms 'second-1' before /submit runs
    await act(async () => {
      releaseFirstPatch({ attempt_id: 'attempt-1', q_num: 1 });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(patchValues).toEqual(['first-1', 'second-1', 'second-1']);
    const submitCall = postWith.mock.calls.find(([url]) => String(url).endsWith('/submit'))!;
    expect(submitCall).toBeTruthy();
    expect(submitCall[1]).toEqual({ answers: [] });
  });

  it('keeps standalone player open with unsynced edits intact on 503 reading_reimport_in_progress and retries cleanly via Nộp lại', async () => {
    const serverMsg =
      'Đề đang được cập nhật nên chưa thể chấm bài lúc này. Các đáp án đã đồng bộ trước đó vẫn được giữ nguyên; nếu bạn vừa sửa đáp án chưa kịp lưu, hãy giữ nguyên trang và nộp lại sau ít phút.';
    let bootCount = 0;
    let submitAttempts = 0;

    const patchWith = vi.fn(async (_url: string, body: { q_num: number; user_answer: string }) => {
      // Terminal 422 keeps Q2 unsynced immediately without coordinator retry backoff.
      if (body.q_num === 2) throw Object.assign(new Error('HTTP 422'), { status: 422 });
      return { attempt_id: 'attempt-1', q_num: body.q_num };
    });
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.endsWith('/submit')) {
        submitAttempts += 1;
        if (submitAttempts === 1) {
          throw Object.assign(new Error(serverMsg), {
            status: 503,
            detail: { error_code: 'reading_reimport_in_progress', message: serverMsg },
          });
        }
        return { attempt_id: 'attempt-1', score: 2, max_score: 3, per_question: [] };
      }
      return {};
    });
    const getWith = vi.fn(async (url: string) => {
      if (url.includes('/boot')) {
        bootCount += 1;
        return {
          test: makeTest(),
          in_progress: makeAttempt([{ q_num: 1, user_answer: 'saved-1' }]),
        };
      }
      return {};
    });
    Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith } });

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));

    const inputs = (await screen.findAllByRole('textbox')) as HTMLInputElement[];
    fireEvent.change(inputs[1], { target: { value: 'unsynced-local-2' } });

    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Submit answers' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(serverMsg);
    // Notice must live inside footer.exam-palette so the 4-row grid keeps <main className="exam-split"> in Row 3.
    const footer = document.querySelector('footer.exam-palette') as HTMLElement;
    expect(footer).toBeTruthy();
    expect(footer.contains(alert)).toBe(true);
    expect(within(footer).getByRole('button', { name: 'Nộp lại' })).toBeTruthy();
    expect(document.querySelector('section.reading-next-part-strip')?.nextElementSibling).toBe(
      document.querySelector('main.exam-split'),
    );
    // Must stay in the inprogress view with unsynced local edit intact and 0 extra /boot calls.
    const liveInputs = screen.getAllByRole('textbox') as HTMLInputElement[];
    expect(liveInputs[1].value).toBe('unsynced-local-2');
    expect(bootCount).toBe(1);

    // Retry directly via "Nộp lại" button -> submits unsynced local edit cleanly and finishes.
    fireEvent.click(within(footer).getByRole('button', { name: 'Nộp lại' }));
    await waitFor(() => {
      expect(submitAttempts).toBe(2);
    });
    const submitCalls = postWith.mock.calls.filter(([url]) => String(url).endsWith('/submit'));
    expect(submitCalls[0][1]).toEqual({
      answers: [{ q_num: 2, user_answer: 'unsynced-local-2' }],
    });
    expect(submitCalls[1][1]).toEqual({
      answers: [{ q_num: 2, user_answer: 'unsynced-local-2' }],
    });
    expect(bootCount).toBe(1);
    expect(screen.queryByRole('button', { name: 'Nộp lại' })).toBeNull();
  });

  it('does not auto-resubmit after countdown expires while a manual 503 reimport submit is in flight until Nộp lại is clicked', async () => {
    const serverMsg =
      'Đề đang được cập nhật nên chưa thể chấm bài lúc này. Các đáp án đã đồng bộ trước đó vẫn được giữ nguyên; nếu bạn vừa sửa đáp án chưa kịp lưu, hãy giữ nguyên trang và nộp lại sau ít phút.';
    let submitAttempts = 0;
    let rejectFirstSubmit!: (err: unknown) => void;

    const patchWith = vi.fn(async (_url: string, body: { q_num: number; user_answer: string }) => ({
      attempt_id: 'attempt-1',
      q_num: body.q_num,
    }));
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.endsWith('/submit')) {
        submitAttempts += 1;
        if (submitAttempts === 1) {
          return await new Promise((_resolve, reject) => {
            rejectFirstSubmit = reject;
          });
        }
        return { attempt_id: 'attempt-1', score: 1, max_score: 3, per_question: [] };
      }
      return {};
    });
    const getWith = vi.fn(async (url: string) => {
      if (url.includes('/boot')) {
        return {
          test: makeTest(),
          in_progress: {
            ...makeAttempt([{ q_num: 1, user_answer: 'saved-1' }]),
            // 2 seconds left on timer.
            started_at: new Date(Date.now() - (60 * 60_000 - 2_000)).toISOString(),
          },
        };
      }
      return {};
    });
    Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith } });

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    await screen.findAllByRole('textbox');

    // The page counts on the monotonic clock too: the fake one starts at 0, so it is carried on from the real one.
    const monotonicNow = performance.now();
    vi.useFakeTimers();
    const fakeNow = performance.now.bind(performance);
    const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow + fakeNow());
    try {
      // Start manual submit before countdown expires.
      fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
      fireEvent.click(screen.getByRole('button', { name: 'Submit answers' }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(submitAttempts).toBe(1);

      // Countdown hits 0 while the first POST /submit is still in flight.
      await act(async () => {
        vi.advanceTimersByTime(2_500);
      });

      // Reject first POST with structured 503 reading_reimport_in_progress.
      await act(async () => {
        rejectFirstSubmit(
          Object.assign(new Error(serverMsg), {
            status: 503,
            detail: { error_code: 'reading_reimport_in_progress', message: serverMsg },
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      // Advancing further timer ticks must NOT fire a duplicate automatic POST or clear submitNotice.
      await act(async () => {
        vi.advanceTimersByTime(3_000);
      });
      expect(submitAttempts).toBe(1);
      const footer = document.querySelector('footer.exam-palette') as HTMLElement;
      expect(within(footer).getByRole('alert').textContent).toContain(serverMsg);
      const retryBtn = within(footer).getByRole('button', { name: 'Nộp lại' });

      // Clicking "Nộp lại" triggers the second POST cleanly.
      await act(async () => {
        fireEvent.click(retryBtn);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(submitAttempts).toBe(2);
    } finally {
      monotonic.mockRestore();
      vi.useRealTimers();
    }
  });

  it('includes unsynced cleared answer ("") in exam-room submitRoom retry via readingSubmitAnswers', async () => {
    // The room loads through next/dynamic: compiling it on a busy machine can outlast the 1 s of findByRole.
    await import('@/app/(authed-reading-player)/reading/exam/session/reading-exam-room');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['reading'] },
    });
    try {
      let submitAttempts = 0;

      const patchWith = vi.fn(async (_url: string, body: { q_num: number; user_answer: string }) => {
        // Terminal 422 keeps the Q1 clear unsynced immediately while serverAnswersRef retains 'old-saved'.
        if (body.q_num === 1 && body.user_answer === '') {
          throw Object.assign(new Error('HTTP 422'), { status: 422 });
        }
        return { attempt_id: 'attempt-1', q_num: body.q_num };
      });
      const postWith = vi.fn(async (url: string) => {
        if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        if (url.endsWith('/submit')) {
          submitAttempts += 1;
          if (submitAttempts === 1) {
            throw Object.assign(new Error('HTTP 503'), {
              status: 503,
              detail: { error_code: 'reading_reimport_in_progress', message: 'Đề đang được cập nhật' },
            });
          }
          return { attempt_id: 'attempt-1', score: 1, max_score: 3, per_question: [] };
        }
        return {};
      });
      const getWith = vi.fn(async (url: string) => {
        if (url.includes('/boot')) {
          return {
            test: makeTest(),
            in_progress: {
              ...makeAttempt([
                { q_num: 1, user_answer: 'old-saved' },
                { q_num: 3, user_answer: 'keep-3' },
              ]),
              // One minute left, not two seconds: the fake clock also follows the real one, and on a busy
              // machine the paper expired and submitted before Q1 was cleared.
              started_at: new Date(Date.now() - 59 * 60_000).toISOString(),
            },
          };
        }
        if (url.endsWith('/review')) {
          throw Object.assign(new Error('HTTP 409'), { status: 409 });
        }
        return {};
      });
      Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith } });

      render(<ReadingExamSession />);
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
      await screen.findByLabelText('Reading passage');
      await waitFor(() => expect(screen.getByLabelText('Answer 1').closest('fieldset')?.disabled).toBe(false));
      // The frame opens its fieldset one step before the page gives this tab the write right; until then the field is
      // read-only and the page drops the edit. Wait for the field itself.
      await waitFor(() => expect((screen.getByLabelText('Answer 1') as HTMLInputElement).readOnly).toBe(false));

      const q1 = screen.getByLabelText('Answer 1') as HTMLInputElement;
      expect(q1.value).toBe('old-saved');
      // Clear Q1 locally while PATCH fails -> answersRef deletes Q1 while serverAnswersRef still has 'old-saved'.
      fireEvent.change(q1, { target: { value: '' } });

      // Time expires inside the 5-minute grace window -> auto submitRoom(true) hits 503 reading_reimport_in_progress.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_500);
      });
      await waitFor(() => expect(submitAttempts).toBe(1));

      // Reconnect triggers retry of submitRoom(true) -> succeeds with the same cleared Q1 delta.
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(50);
      });
      await waitFor(() => expect(submitAttempts).toBe(2));

      const submitCalls = postWith.mock.calls.filter(([url]) => String(url).endsWith('/submit'));
      // Must carry explicit { q_num: 1, user_answer: '' } (not omit Q1 and not send untouched Q3).
      expect(submitCalls[0][1]).toEqual({ answers: [{ q_num: 1, user_answer: '' }] });
      expect(submitCalls[1][1]).toEqual({ answers: [{ q_num: 1, user_answer: '' }] });
    } finally {
      vi.useRealTimers();
      delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
    }
  });
});
