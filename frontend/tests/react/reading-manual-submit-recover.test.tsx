// READING-MANUAL-SUBMIT-RECOVER-1 (mục 439, D-499): the standard (non-room) Reading submit checks the canonical
// attempt with one GET /review before it reports "Không thể nộp bài", like the exam-room and auto-submit branches.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.com' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const FAILED = 'Không thể nộp bài. Kiểm tra kết nối và thử lại.';
const EXPIRED = 'Bài này đã hết giờ trước khi được nộp nên không có điểm.';

const makeTest = () => ({
  test_id: 'test-1',
  title: 'Reading Test 1',
  time_limit_minutes: 20,
  total_questions: 1,
  passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Passage text' }],
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Question 1' }],
});

const makeAttempt = (extra: Record<string, unknown> = {}) => ({
  attempt_id: 'attempt-1',
  started_at: new Date(Date.now() - 60_000).toISOString(),
  time_limit_minutes: 20,
  answers: [],
  renderer_affinity: 'next',
  submit_deadline_passed: false,
  ...extra,
});

const storedReview = {
  attempt_id: 'attempt-1',
  status: 'submitted',
  score: 1,
  max_score: 1,
  review: [{ q_num: 1, user_answer: 'tree', correct_answer: 'tree', is_correct: true }],
};

type Review = () => unknown;

function install({ submitError, review, boot }: { submitError: unknown; review: Review; boot?: () => unknown }) {
  const getWith = vi.fn(async (url: string) => {
    if (url.endsWith('/review')) return review();
    return boot ? boot() : { test: makeTest(), in_progress: makeAttempt() };
  });
  const postWith = vi.fn(async (url: string) => {
    if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (url.endsWith('/submit')) throw submitError;
    return {};
  });
  Object.assign(window, { api: { get: vi.fn(), getWith, postWith, patchWith: vi.fn() } });
  return { getWith, postWith };
}

const reviewCalls = (getWith: ReturnType<typeof vi.fn>) =>
  getWith.mock.calls.filter(([url]) => String(url).endsWith('/review'));
const submitCalls = (postWith: ReturnType<typeof vi.fn>) =>
  postWith.mock.calls.filter(([url]) => String(url).endsWith('/submit'));

async function resumeAndSubmit() {
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  fireEvent.click(await screen.findByRole('button', { name: /Submit/i }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: /Submit/i }));
}

const conflict = () => { throw Object.assign(new Error('HTTP 409'), { status: 409 }); };

describe('Reading standard submit recovers a stored submission (mục 439)', () => {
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
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
  });

  it('(a) lost reply + review submitted shows the stored result, no error, one GET and no re-POST', async () => {
    const { getWith, postWith } = install({ submitError: new TypeError('Failed to fetch'), review: () => storedReview });
    render(<ReadingExamSession />);
    await resumeAndSubmit();

    expect(await screen.findByText('READING · HOÀN THÀNH')).toBeTruthy();
    expect(screen.getByText('Đã nộp')).toBeTruthy();
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
    expect(reviewCalls(getWith)).toHaveLength(1);
    expect(submitCalls(postWith)).toHaveLength(1);
  });

  it('(b) lost reply + review 409 keeps the old error with Retry', async () => {
    const { getWith, postWith } = install({ submitError: new TypeError('Failed to fetch'), review: conflict });
    render(<ReadingExamSession />);
    await resumeAndSubmit();

    expect(await screen.findByText(FAILED)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(reviewCalls(getWith)).toHaveLength(1);
    expect(submitCalls(postWith)).toHaveLength(1);
  });

  it('(c) 503 reimport keeps the notice and never calls /review', async () => {
    const message = 'Đề đang được cập nhật.';
    const { getWith } = install({
      submitError: Object.assign(new Error(message), { status: 503, detail: { error_code: 'reading_reimport_in_progress', message } }),
      review: () => storedReview,
    });
    render(<ReadingExamSession />);
    await resumeAndSubmit();

    expect((await screen.findByRole('alert')).textContent).toContain(message);
    expect(screen.getByRole('button', { name: 'Nộp lại' })).toBeTruthy();
    expect(reviewCalls(getWith)).toHaveLength(0);
  });

  it('(d) manual submit, one POST answered 422 after the grace ended, review 409, deadline passed → expired message', async () => {
    let deadlinePassed = false;
    const realNow = Date.now.bind(Date);
    let shiftMs = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shiftMs);
    const { getWith, postWith } = install({
      submitError: null,
      review: conflict,
      boot: () => ({ test: makeTest(), in_progress: makeAttempt({ submit_deadline_passed: deadlinePassed }) }),
    });
    // The single submit POST is slow: by the time it is answered the 20-minute limit and the 5-minute grace are over.
    postWith.mockImplementation(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.endsWith('/submit')) {
        shiftMs = 30 * 60_000;
        deadlinePassed = true;
        throw Object.assign(new Error('HTTP 422'), { status: 422 });
      }
      return {};
    });
    render(<ReadingExamSession />);
    await resumeAndSubmit();

    expect(await screen.findByText(EXPIRED)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Làm lượt mới' })).toBeTruthy();
    expect(submitCalls(postWith)).toHaveLength(1);
    expect(reviewCalls(getWith)).toHaveLength(1);
  });

  it('(f) a generic 503 (no re-import code) + review submitted for this attempt shows the stored result', async () => {
    const { getWith, postWith } = install({
      submitError: Object.assign(new Error('HTTP 503'), { status: 503 }),
      review: () => storedReview,
    });
    render(<ReadingExamSession />);
    await resumeAndSubmit();

    expect(await screen.findByText('READING · HOÀN THÀNH')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Nộp lại' })).toBeNull();
    expect(reviewCalls(getWith)).toHaveLength(1);
    expect(submitCalls(postWith)).toHaveLength(1);
  });

  it('(g) a generic 503 + review 409 keeps the existing 503 notice and Nộp lại', async () => {
    const { getWith } = install({ submitError: Object.assign(new Error('HTTP 503'), { status: 503 }), review: conflict });
    render(<ReadingExamSession />);
    await resumeAndSubmit();

    expect(await screen.findByRole('button', { name: 'Nộp lại' })).toBeTruthy();
    expect(reviewCalls(getWith)).toHaveLength(1);
    expect(screen.queryByText('READING · HOÀN THÀNH')).toBeNull();
  });

  it('(h) a submitted review for another attempt is not taken as this result', async () => {
    const { getWith } = install({
      submitError: new TypeError('Failed to fetch'),
      review: () => ({ ...storedReview, attempt_id: 'attempt-other' }),
    });
    render(<ReadingExamSession />);
    await resumeAndSubmit();

    expect(await screen.findByText(FAILED)).toBeTruthy();
    expect(screen.queryByText('READING · HOÀN THÀNH')).toBeNull();
    expect(reviewCalls(getWith)).toHaveLength(1);
  });

  it('(e) share link sends X-Reading-Anon on the /review recovery', async () => {
    window.history.replaceState(null, '', '/reading/exam/session?share=share-1&from=mini');
    localStorage.setItem('reading-anon:share-1', 'anon-cap');
    const { getWith } = install({ submitError: new TypeError('Failed to fetch'), review: () => storedReview });
    render(<ReadingExamSession />);
    await resumeAndSubmit();

    expect(await screen.findByText('READING · HOÀN THÀNH')).toBeTruthy();
    expect(reviewCalls(getWith)).toHaveLength(1);
    expect(reviewCalls(getWith)[0][1]).toEqual({ 'X-Reading-Anon': 'anon-cap' });
    expect(screen.queryByText(FAILED)).toBeNull();
  });
});
