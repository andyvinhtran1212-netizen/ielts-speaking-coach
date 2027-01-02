// Mục 1430 · D-1909 (HOMEWORK-ROOM-DONE-1): Listening and Reading prestart
// screens explain when a homework item already has a submitted attempt without
// writing any score, flashing "Start test", or blocking the learner on error/timeout.
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import {
  HOMEWORK_DONE_ERROR_COPY,
  HOMEWORK_DONE_LOADING_COPY,
  HOMEWORK_DONE_RECORDED_COPY,
  HOMEWORK_DONE_TIMEOUT_MS,
  HOMEWORK_DONE_UNRECORDED_COPY,
  useHomeworkDone,
} from '@/lib/use-homework-done';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1430', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const CLASS_ITEM = 'item-uuid-1430';
const LISTENING_TEST = {
  id: 'listen-1',
  title: 'Homework Listening 1',
  test_type: 'mini',
  audio_url: 'https://fixture.test/audio.wav',
  sections: [{
    section_num: 1,
    title: 'Part 1',
    exercises: [{
      id: 'ex-1',
      exercise_type: 'dictation_gap_fill',
      payload: {
        questions: [{ q_num: 1, prompt: 'Prompt 1' }],
        template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
      },
    }],
  }],
};
const READING_TEST = {
  test_id: 'read-1',
  title: 'Homework Reading 1',
  test_type: 'mini',
  time_limit_minutes: 20,
  total_questions: 1,
  passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Passage body' }],
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who?' }],
};
const OPEN_ATTEMPT = () => ({
  attempt_id: 'open-attempt-1',
  started_at: new Date().toISOString(),
  time_limit_minutes: 20,
  answers: [],
  renderer_affinity: 'next',
});
const SUBMITTED_ATTEMPT = (classResultRecorded: boolean) => ({
  attempt: {
    attempt_id: 'done-attempt-9',
    submitted_at: '2026-12-30T10:00:00Z',
    class_result_recorded: classResultRecorded,
  },
});

function homeworkCalls(spy: ReturnType<typeof vi.fn>) {
  return spy.mock.calls.filter(([url]) => String(url).includes('/homework-done'));
}

function makeListeningApi({
  homework,
  inProgress = null,
  admissionRequired = false,
}: {
  homework: (url: string) => Promise<unknown>;
  inProgress?: Record<string, unknown> | null;
  admissionRequired?: boolean;
}) {
  const getWith = vi.fn(async (url: string) => {
    if (url.includes('/homework-done')) return homework(url);
    return {};
  });
  const get = vi.fn(async (url: string) => {
    if (url.includes('/homework-done')) return homework(url);
    if (url.includes('/in-progress')) return { attempt: inProgress };
    if (admissionRequired) {
      throw Object.assign(new Error('admission required'), { status: 409, detail: { reason: 'admission_required' } });
    }
    return LISTENING_TEST;
  });
  return {
    get,
    getWith,
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async () => ({ renderer_affinity: 'next' })),
    patchWith: vi.fn(async () => ({ ok: true })),
    putWith: vi.fn(async () => ({ ok: true })),
  };
}

function makeReadingApi({
  homework,
  inProgress = null,
  admissionRequired = false,
}: {
  homework: (url: string) => Promise<unknown>;
  inProgress?: Record<string, unknown> | null;
  admissionRequired?: boolean;
}) {
  const getWith = vi.fn(async (url: string) => {
    if (url.includes('/homework-done')) return homework(url);
    if (url.includes('/boot')) {
      if (admissionRequired) {
        throw Object.assign(new Error('admission required'), { status: 409, detail: { reason: 'admission_required' } });
      }
      return { test: READING_TEST, in_progress: inProgress };
    }
    return {};
  });
  const get = vi.fn(async (url: string) => {
    if (url.includes('/homework-done')) return homework(url);
    return {};
  });
  return {
    get,
    getWith,
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async () => ({ renderer_affinity: 'next' })),
    patchWith: vi.fn(async () => ({ ok: true })),
    putWith: vi.fn(async () => ({ ok: true })),
  };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  Object.assign(window, { renderMarkdown: (text: string) => `<p>${text}</p>` });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
  Reflect.deleteProperty(window, 'api');
  window.history.replaceState(null, '', '/');
});

describe('Listening prestart (1430)', () => {
  for (const roomFlag of [false, true]) {
    const modeLabel = roomFlag ? 'room' : 'legacy';

    it(`[${modeLabel}] shows recorded copy, View results, and Start a new attempt when submitted and ledger recorded`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['listening'] : [] };
      const api = makeListeningApi({ homework: async () => SUBMITTED_ATTEMPT(true) });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/listening/test/session?id=listen-1&class_item=${CLASS_ITEM}`);

      render(<ListeningTestSession />);
      expect(await screen.findByText(HOMEWORK_DONE_RECORDED_COPY)).toBeTruthy();
      const viewResults = screen.getByRole('link', { name: 'View results' });
      expect(viewResults.getAttribute('href')).toBe(
        `/listening/review?attempt_id=done-attempt-9&from=my-class&class_item=${CLASS_ITEM}`,
      );
      expect(screen.getByRole('button', { name: 'Start a new attempt' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Start test' })).toBeNull();
      expect(homeworkCalls(api.getWith)).toHaveLength(1);
      expect(String(homeworkCalls(api.getWith)[0][0])).toBe(
        `/api/listening/tests/listen-1/attempts/homework-done?class_item=${CLASS_ITEM}`,
      );
    });

    it(`[${modeLabel}] omits class result sentence when class_result_recorded is false`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['listening'] : [] };
      const api = makeListeningApi({ homework: async () => SUBMITTED_ATTEMPT(false) });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/listening/test/session?id=listen-1&class_item=${CLASS_ITEM}`);

      render(<ListeningTestSession />);
      expect(await screen.findByText(HOMEWORK_DONE_UNRECORDED_COPY)).toBeTruthy();
      expect(screen.queryByText(/class result/i)).toBeNull();
      expect(screen.getByRole('link', { name: 'View results' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Start a new attempt' })).toBeTruthy();
    });

    it(`[${modeLabel}] shows normal Start test when attempt is null`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['listening'] : [] };
      const api = makeListeningApi({ homework: async () => ({ attempt: null }) });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/listening/test/session?id=listen-1&class_item=${CLASS_ITEM}`);

      render(<ListeningTestSession />);
      expect(await screen.findByRole('button', { name: 'Start test' })).toBeTruthy();
      expect(screen.queryByText(/already submitted/i)).toBeNull();
      expect(homeworkCalls(api.getWith)).toHaveLength(1);
    });

    it(`[${modeLabel}] matches behavior on admission_required prestart variant`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['listening'] : [] };
      const api = makeListeningApi({
        admissionRequired: true,
        homework: async () => SUBMITTED_ATTEMPT(true),
      });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/listening/test/session?id=listen-1&class_item=${CLASS_ITEM}`);

      render(<ListeningTestSession />);
      expect(await screen.findByText(HOMEWORK_DONE_RECORDED_COPY)).toBeTruthy();
      expect(screen.getByRole('link', { name: 'View results' }).getAttribute('href')).toBe(
        `/listening/review?attempt_id=done-attempt-9&from=my-class&class_item=${CLASS_ITEM}`,
      );
      expect(screen.getByRole('button', { name: 'Start a new attempt' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Start test' })).toBeNull();
    });

    it(`[${modeLabel}] does not flash Start test while loading`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['listening'] : [] };
      let resolveHomework!: (value: unknown) => void;
      const pending = new Promise((resolve) => { resolveHomework = resolve; });
      const api = makeListeningApi({ homework: () => pending });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/listening/test/session?id=listen-1&class_item=${CLASS_ITEM}`);

      render(<ListeningTestSession />);
      expect(await screen.findByText(HOMEWORK_DONE_LOADING_COPY)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Start test' })).toBeNull();

      await act(async () => {
        resolveHomework(SUBMITTED_ATTEMPT(true));
      });
      expect(await screen.findByText(HOMEWORK_DONE_RECORDED_COPY)).toBeTruthy();
    });

    it(`[${modeLabel}] on read error shows normal start screen with Retry button and never claims submitted or not submitted`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['listening'] : [] };
      let calls = 0;
      const api = makeListeningApi({
        homework: async () => {
          calls += 1;
          if (calls === 1) throw Object.assign(new Error('boom'), { status: 500 });
          return SUBMITTED_ATTEMPT(true);
        },
      });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/listening/test/session?id=listen-1&class_item=${CLASS_ITEM}`);

      render(<ListeningTestSession />);
      expect(await screen.findByText(HOMEWORK_DONE_ERROR_COPY)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Start test' })).toBeTruthy();
      expect(screen.queryByText(/already submitted|not submitted|chưa nộp|đã nộp/i)).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText(HOMEWORK_DONE_RECORDED_COPY)).toBeTruthy();
      expect(calls).toBe(2);
    });

    it(`[${modeLabel}] falls back to normal Start test after 3 seconds timeout without blocking`, async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['listening'] : [] };
      const api = makeListeningApi({ homework: () => new Promise(() => {}) });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/listening/test/session?id=listen-1&class_item=${CLASS_ITEM}`);

      render(<ListeningTestSession />);
      expect(await screen.findByText(HOMEWORK_DONE_LOADING_COPY)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Start test' })).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(HOMEWORK_DONE_TIMEOUT_MS + 50);
      });
      expect(await screen.findByRole('button', { name: 'Start test' })).toBeTruthy();
      expect(screen.queryByText(HOMEWORK_DONE_LOADING_COPY)).toBeNull();
      expect(screen.queryByText(/already submitted/i)).toBeNull();
    });
  }

  it('does not call homework-done when an attempt is in progress', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['listening'] };
    const api = makeListeningApi({
      inProgress: OPEN_ATTEMPT(),
      homework: async () => SUBMITTED_ATTEMPT(true),
    });
    Object.defineProperty(window, 'api', { configurable: true, value: api });
    window.history.replaceState(null, '', `/listening/test/session?id=listen-1&class_item=${CLASS_ITEM}`);

    render(<ListeningTestSession />);
    expect(await screen.findByRole('button', { name: 'Resume test' })).toBeTruthy();
    expect(homeworkCalls(api.getWith)).toHaveLength(0);
    expect(homeworkCalls(api.get)).toHaveLength(0);
  });

  it('does not call homework-done for a mock sitting', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['listening'] };
    const api = makeListeningApi({ homework: async () => SUBMITTED_ATTEMPT(true) });
    Object.defineProperty(window, 'api', { configurable: true, value: api });
    window.history.replaceState(null, '', `/listening/test/session?id=listen-1&class_item=${CLASS_ITEM}&sitting_id=sitting-1`);

    render(<ListeningTestSession />);
    expect(await screen.findByRole('button', { name: 'Start test' })).toBeTruthy();
    expect(homeworkCalls(api.getWith)).toHaveLength(0);
    expect(homeworkCalls(api.get)).toHaveLength(0);
  });

  it('does not call homework-done without class_item', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['listening'] };
    const api = makeListeningApi({ homework: async () => SUBMITTED_ATTEMPT(true) });
    Object.defineProperty(window, 'api', { configurable: true, value: api });
    window.history.replaceState(null, '', '/listening/test/session?id=listen-1');

    render(<ListeningTestSession />);
    expect(await screen.findByRole('button', { name: 'Start test' })).toBeTruthy();
    expect(homeworkCalls(api.getWith)).toHaveLength(0);
    expect(homeworkCalls(api.get)).toHaveLength(0);
  });

  it('does not call homework-done for admin_preview or mock_embed', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['listening'] };
    const apiAdmin = makeListeningApi({ homework: async () => SUBMITTED_ATTEMPT(true) });
    Object.defineProperty(window, 'api', { configurable: true, value: apiAdmin });
    window.history.replaceState(null, '', `/listening/test/session?id=listen-1&class_item=${CLASS_ITEM}&admin_preview=1`);
    render(<ListeningTestSession />);
    await waitFor(() => expect(apiAdmin.get).toHaveBeenCalled());
    expect(homeworkCalls(apiAdmin.getWith)).toHaveLength(0);
    expect(homeworkCalls(apiAdmin.get)).toHaveLength(0);
    cleanup();

    const apiEmbed = makeListeningApi({ homework: async () => SUBMITTED_ATTEMPT(true) });
    Object.defineProperty(window, 'api', { configurable: true, value: apiEmbed });
    window.history.replaceState(null, '', `/listening/test/session?id=listen-1&class_item=${CLASS_ITEM}&mock_embed=1`);
    render(<ListeningTestSession />);
    await waitFor(() => expect(apiEmbed.get).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(homeworkCalls(apiEmbed.getWith)).toHaveLength(0);
    expect(homeworkCalls(apiEmbed.get)).toHaveLength(0);
  });
});

describe('Reading prestart (1430)', () => {
  for (const roomFlag of [false, true]) {
    const modeLabel = roomFlag ? 'room' : 'legacy';

    it(`[${modeLabel}] shows recorded copy, View results, and Start a new attempt when submitted and ledger recorded`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['reading'] : [] };
      const api = makeReadingApi({ homework: async () => SUBMITTED_ATTEMPT(true) });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/reading/exam/session?test_id=read-1&class_item=${CLASS_ITEM}`);

      render(<ReadingExamSession />);
      expect(await screen.findByText(HOMEWORK_DONE_RECORDED_COPY)).toBeTruthy();
      expect(screen.getByRole('link', { name: 'View results' }).getAttribute('href')).toBe(
        `/reading/review?attempt_id=done-attempt-9&from=my-class&class_item=${CLASS_ITEM}`,
      );
      expect(screen.getByRole('button', { name: 'Start a new attempt' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Start test' })).toBeNull();
      expect(String(homeworkCalls(api.getWith)[0][0])).toBe(
        `/api/reading/test/read-1/attempts/homework-done?class_item=${CLASS_ITEM}`,
      );
    });

    it(`[${modeLabel}] omits class result sentence when class_result_recorded is false`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['reading'] : [] };
      const api = makeReadingApi({ homework: async () => SUBMITTED_ATTEMPT(false) });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/reading/exam/session?test_id=read-1&class_item=${CLASS_ITEM}`);

      render(<ReadingExamSession />);
      expect(await screen.findByText(HOMEWORK_DONE_UNRECORDED_COPY)).toBeTruthy();
      expect(screen.queryByText(/class result/i)).toBeNull();
    });

    it(`[${modeLabel}] shows normal Start test when attempt is null`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['reading'] : [] };
      const api = makeReadingApi({ homework: async () => ({ attempt: null }) });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/reading/exam/session?test_id=read-1&class_item=${CLASS_ITEM}`);

      render(<ReadingExamSession />);
      expect(await screen.findByRole('button', { name: 'Start test' })).toBeTruthy();
      expect(screen.queryByText(/already submitted/i)).toBeNull();
      expect(homeworkCalls(api.getWith)).toHaveLength(1);
    });

    it(`[${modeLabel}] matches behavior on admission_required prestart variant`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['reading'] : [] };
      const api = makeReadingApi({
        admissionRequired: true,
        homework: async () => SUBMITTED_ATTEMPT(false),
      });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/reading/exam/session?test_id=read-1&class_item=${CLASS_ITEM}`);

      render(<ReadingExamSession />);
      expect(await screen.findByText(HOMEWORK_DONE_UNRECORDED_COPY)).toBeTruthy();
      expect(screen.getByRole('link', { name: 'View results' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Start a new attempt' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Start test' })).toBeNull();
    });

    it(`[${modeLabel}] on read error shows normal start screen with Retry button`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['reading'] : [] };
      let calls = 0;
      const api = makeReadingApi({
        homework: async () => {
          calls += 1;
          if (calls === 1) throw Object.assign(new Error('boom'), { status: 503 });
          return SUBMITTED_ATTEMPT(true);
        },
      });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/reading/exam/session?test_id=read-1&class_item=${CLASS_ITEM}`);

      render(<ReadingExamSession />);
      expect(await screen.findByText(HOMEWORK_DONE_ERROR_COPY)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Start test' })).toBeTruthy();
      expect(screen.queryByText(/already submitted|not submitted|chưa nộp|đã nộp/i)).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText(HOMEWORK_DONE_RECORDED_COPY)).toBeTruthy();
      expect(calls).toBe(2);
    });

    it(`[${modeLabel}] falls back to normal Start test after 3 seconds timeout without blocking`, async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: roomFlag ? ['reading'] : [] };
      const api = makeReadingApi({ homework: () => new Promise(() => {}) });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/reading/exam/session?test_id=read-1&class_item=${CLASS_ITEM}`);

      render(<ReadingExamSession />);
      expect(await screen.findByText(HOMEWORK_DONE_LOADING_COPY)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Start test' })).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(HOMEWORK_DONE_TIMEOUT_MS + 50);
      });
      expect(await screen.findByRole('button', { name: 'Start test' })).toBeTruthy();
      expect(screen.queryByText(HOMEWORK_DONE_LOADING_COPY)).toBeNull();
    });
  }

  it('does not call homework-done when an attempt is in progress', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['reading'] };
    const api = makeReadingApi({
      inProgress: OPEN_ATTEMPT(),
      homework: async () => SUBMITTED_ATTEMPT(true),
    });
    Object.defineProperty(window, 'api', { configurable: true, value: api });
    window.history.replaceState(null, '', `/reading/exam/session?test_id=read-1&class_item=${CLASS_ITEM}`);

    render(<ReadingExamSession />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy());
    expect(homeworkCalls(api.getWith)).toHaveLength(0);
  });

  it('does not call homework-done for a mock sitting', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['reading'] };
    const api = makeReadingApi({ homework: async () => SUBMITTED_ATTEMPT(true) });
    Object.defineProperty(window, 'api', { configurable: true, value: api });
    window.history.replaceState(null, '', `/reading/exam/session?test_id=read-1&class_item=${CLASS_ITEM}&sitting_id=sitting-1`);

    render(<ReadingExamSession />);
    expect(await screen.findByRole('button', { name: 'Start test' })).toBeTruthy();
    expect(homeworkCalls(api.getWith)).toHaveLength(0);
  });

  it('does not call homework-done without class_item', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['reading'] };
    const api = makeReadingApi({ homework: async () => SUBMITTED_ATTEMPT(true) });
    Object.defineProperty(window, 'api', { configurable: true, value: api });
    window.history.replaceState(null, '', '/reading/exam/session?test_id=read-1');

    render(<ReadingExamSession />);
    expect(await screen.findByRole('button', { name: 'Start test' })).toBeTruthy();
    expect(homeworkCalls(api.getWith)).toHaveLength(0);
  });

  it('does not call homework-done for admin_preview, mock_embed, or share links', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['reading'] };
    for (const extra of ['admin_preview=1', 'mock_embed=1', 'share=share-token-1']) {
      const api = makeReadingApi({ homework: async () => SUBMITTED_ATTEMPT(true) });
      Object.defineProperty(window, 'api', { configurable: true, value: api });
      window.history.replaceState(null, '', `/reading/exam/session?test_id=read-1&class_item=${CLASS_ITEM}&${extra}`);

      render(<ReadingExamSession />);
      await waitFor(() => expect(api.getWith.mock.calls.length + api.get.mock.calls.length).toBeGreaterThan(0));
      await act(async () => { await Promise.resolve(); });
      expect(homeworkCalls(api.getWith)).toHaveLength(0);
      expect(homeworkCalls(api.get)).toHaveLength(0);
      cleanup();
    }
  });
});

describe('useHomeworkDone re-entering prestart (1430)', () => {
  it('resets synchronously to loading when enabled cycles true -> false -> true so Start test never flashes stale state', async () => {
    let call = 0;
    let resolveSecond!: (value: unknown) => void;
    const secondPromise = new Promise((resolve) => { resolveSecond = resolve; });
    const getWith = vi.fn(() => {
      call += 1;
      if (call === 1) return Promise.resolve({ attempt: null });
      return secondPromise;
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useHomeworkDone({
        skill: 'listening',
        testId: 'listen-1',
        classItem: CLASS_ITEM,
        enabled,
      }),
      { initialProps: { enabled: true } },
    );

    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(result.current.status).toBe('none'));
    expect(call).toBe(1);

    // Leave prestart -> cleanup aborts and clears cached result.
    rerender({ enabled: false });
    expect(result.current.status).toBe('idle');

    // Return to prestart while second fetch is still pending -> MUST be 'loading', not stale 'none'.
    rerender({ enabled: true });
    expect(result.current.status).toBe('loading');
    expect(call).toBe(2);

    await act(async () => {
      resolveSecond(SUBMITTED_ATTEMPT(true));
    });
    await waitFor(() => expect(result.current.status).toBe('done'));
  });
});
