// D-254 / READING-EXPIRED-RESUME-1 (#231): non-room Reading prestart and submit
// handle overdue attempts cleanly without looping on "Không thể nộp bài".
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { localCopyKey, readLocalCopy, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.com' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const makeTest = () => ({
  test_id: 'test-1',
  title: 'Reading Test 1',
  time_limit_minutes: 20,
  total_questions: 1,
  passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Passage text' }],
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Question 1' }],
});

const makeAttempt = (extra: Record<string, unknown> = {}) => ({
  attempt_id: 'attempt-old',
  started_at: new Date(Date.now() - 40 * 60_000).toISOString(),
  time_limit_minutes: 20,
  answers: [],
  renderer_affinity: 'next',
  ...extra,
});

const scope = { surface: 'reading', ownerKey: 'learner-1', attemptKey: 'attempt-old' };

describe('ReadingExamSession expired attempt handling (#231)', () => {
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

  it('prestart expired hides Resume test, explains no score, clears device copy once, and starts without confirm', async () => {
    writeLocalCopy(localStorage, { ...scope, answers: { 1: { value: 'draft', baseValue: null, baseSavedAt: null } }, expiresAt: Date.now() + 60_000 });
    expect(readLocalCopy(localStorage, scope)?.answers['1']?.value).toBe('draft');
    const removeSpy = vi.spyOn(Storage.prototype, 'removeItem');
    const setSpy = vi.spyOn(Storage.prototype, 'setItem');
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

    let bootCount = 0;
    const getWith = vi.fn(async () => {
      bootCount += 1;
      if (bootCount === 1) {
        return { test: makeTest(), in_progress: makeAttempt({ submit_deadline_passed: true }) };
      }
      return { test: makeTest(), in_progress: makeAttempt({ attempt_id: 'attempt-new', started_at: new Date().toISOString(), submit_deadline_passed: false }) };
    });
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return { attempt_id: 'attempt-new', server_now: new Date().toISOString() };
    });
    Object.assign(window, { api: { getWith, postWith, patchWith: vi.fn() } });

    render(<ReadingExamSession />);
    expect(await screen.findByText('Your previous attempt ran out of time while you were away. It could not be submitted and has no score.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resume test' })).toBeNull();
    // clearLocalCopy runs in a passive useEffect (reading-exam-session.tsx:1455),
    // which React 19 may flush after findByText resolves under CI load.
    await waitFor(() => expect(readLocalCopy(localStorage, scope)).toBeNull());

    const copyKey = localCopyKey(scope);
    const clearedForScope = removeSpy.mock.calls.filter(([k]) => String(k) === copyKey).length;
    expect(clearedForScope).toBe(1);
    expect(setSpy.mock.calls.filter(([k]) => String(k) === copyKey)).toHaveLength(0);

    const startBtn = screen.getByRole('button', { name: 'Start a new attempt' });
    expect(startBtn.className).toContain('exam-btn--primary');
    fireEvent.click(startBtn);

    await waitFor(() => expect(postWith).toHaveBeenCalledWith(
      expect.stringContaining('/api/reading/test/test-1/attempts'),
      expect.anything(),
      expect.anything(),
    ));
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('prestart non-expired keeps Resume test, confirm on Start a new attempt, and keeps local copy', async () => {
    writeLocalCopy(localStorage, { ...scope, answers: { 1: { value: 'keep-me', baseValue: null, baseSavedAt: null } }, expiresAt: Date.now() + 60_000 });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const getWith = vi.fn(async () => ({
      test: makeTest(),
      in_progress: makeAttempt({ started_at: new Date(Date.now() - 60_000).toISOString(), submit_deadline_passed: false }),
    }));
    const postWith = vi.fn(async () => ({ renderer_affinity: 'next' }));
    Object.assign(window, { api: { getWith, postWith, patchWith: vi.fn() } });

    render(<ReadingExamSession />);
    expect(await screen.findByRole('button', { name: 'Resume test' })).toBeTruthy();
    expect(screen.queryByText(/ran out of time while you were away/)).toBeNull();
    expect(readLocalCopy(localStorage, scope)?.answers['1']?.value).toBe('keep-me');

    fireEvent.click(screen.getByRole('button', { name: 'Start a new attempt' }));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(postWith).not.toHaveBeenCalledWith(
      expect.stringContaining('/attempts'),
      expect.anything(),
      expect.anything(),
    );
  });

  it('non-room submit 422 past grace with deadlinePassed=true shows expired message and start new button (no Retry)', async () => {
    let bootCount = 0;
    const expiredAttempt = makeAttempt({
      started_at: new Date(Date.now() - 30 * 60_000).toISOString(),
      time_limit_minutes: 20,
      submit_deadline_passed: false,
    });
    const getWith = vi.fn(async () => {
      bootCount += 1;
      if (bootCount === 1) return { test: makeTest(), in_progress: expiredAttempt };
      return { test: makeTest(), in_progress: { ...expiredAttempt, submit_deadline_passed: true } };
    });
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.endsWith('/submit')) throw Object.assign(new Error('HTTP 422'), { status: 422 });
      return { attempt_id: 'attempt-new', server_now: new Date().toISOString() };
    });
    Object.assign(window, { api: { getWith, postWith, patchWith: vi.fn() } });

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    // Past grace triggers auto-submit -> 422 -> readAttemptState confirms deadlinePassed=true.
    expect(await screen.findByText('Bài này đã hết giờ trước khi được nộp nên không có điểm.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Làm lượt mới' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '← Về danh sách đề' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  });

  it('non-room submit 422 before grace keeps old error message and Retry button', async () => {
    const activeAttempt = makeAttempt({
      started_at: new Date(Date.now() - 60_000).toISOString(),
      time_limit_minutes: 20,
      submit_deadline_passed: false,
    });
    const getWith = vi.fn(async () => ({ test: makeTest(), in_progress: activeAttempt }));
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.endsWith('/submit')) throw Object.assign(new Error('HTTP 422'), { status: 422 });
      return {};
    });
    Object.assign(window, { api: { getWith, postWith, patchWith: vi.fn() } });

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    fireEvent.click(await screen.findByRole('button', { name: /Submit/i }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Submit/i }));

    expect(await screen.findByText('Không thể nộp bài. Kiểm tra kết nối và thử lại.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(getWith.mock.calls.filter(([u]) => String(u).includes('/boot'))).toHaveLength(1);
  });

  it('non-room submit 422 past grace with missing submit_deadline_passed keeps old error message', async () => {
    let bootCount = 0;
    const oldAttempt = makeAttempt({
      started_at: new Date(Date.now() - 30 * 60_000).toISOString(),
      time_limit_minutes: 20,
    });
    const getWith = vi.fn(async () => {
      bootCount += 1;
      if (bootCount === 1) return { test: makeTest(), in_progress: { ...oldAttempt, submit_deadline_passed: false } };
      return { test: makeTest(), in_progress: oldAttempt };
    });
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.endsWith('/submit')) throw Object.assign(new Error('HTTP 422'), { status: 422 });
      return {};
    });
    Object.assign(window, { api: { getWith, postWith, patchWith: vi.fn() } });

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    expect(await screen.findByText('Không thể nộp bài. Kiểm tra kết nối và thử lại.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Làm lượt mới' })).toBeNull();
  });

  it('non-room submit 422 past grace when readAttemptState fails keeps old error message', async () => {
    let bootCount = 0;
    const oldAttempt = makeAttempt({
      started_at: new Date(Date.now() - 30 * 60_000).toISOString(),
      time_limit_minutes: 20,
      submit_deadline_passed: false,
    });
    const getWith = vi.fn(async () => {
      bootCount += 1;
      if (bootCount === 1) return { test: makeTest(), in_progress: oldAttempt };
      throw new Error('network down');
    });
    const postWith = vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.endsWith('/submit')) throw Object.assign(new Error('HTTP 422'), { status: 422 });
      return {};
    });
    Object.assign(window, { api: { getWith, postWith, patchWith: vi.fn() } });

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    expect(await screen.findByText('Không thể nộp bài. Kiểm tra kết nối và thử lại.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Làm lượt mới' })).toBeNull();
  });
});
