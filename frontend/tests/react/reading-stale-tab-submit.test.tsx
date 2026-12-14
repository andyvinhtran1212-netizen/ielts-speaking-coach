// D-203 / READING-STALE-TAB-SUBMIT-1: non-room Reading submit sends only
// unacknowledged or unsynced answers so stale tabs do not overwrite newer edits.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
});
