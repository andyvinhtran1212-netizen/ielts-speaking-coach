import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-alarm', email: 'alarm@aver.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const paper = {
  id: 'lis-alarm-1',
  title: 'Listening Alarm Test',
  test_type: 'practice',
  audio_url: 'https://fixture.test/audio.mp3',
  sections: [{
    section_num: 1,
    title: 'Part 1',
    exercises: [{
      id: 'ex-1',
      exercise_type: 'dictation_gap_fill',
      payload: {
        questions: [{ q_num: 1, prompt: 'First word ____' }, { q_num: 2, prompt: 'Second word ____' }],
      },
    }],
  }],
};

let api: Record<string, ReturnType<typeof vi.fn>>;
let fetchSpy: ReturnType<typeof vi.fn>;
let currentAttempt: Record<string, unknown> | null;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  sessionStorage.clear();
  currentAttempt = null;
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['listening'] };
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();

  fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchSpy);

  api = {
    base: 'https://api.aver.test',
    getWith: vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: currentAttempt };
      return { attempt_id: 'att-1', status: 'in_progress' };
    }),
    get: vi.fn(async (path: string) => {
      if (path.includes('/in-progress')) return { attempt: currentAttempt };
      return paper;
    }),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      currentAttempt = {
        attempt_id: 'att-1',
        started_at: new Date().toISOString(),
        answers: [],
        renderer_affinity: 'next',
        attempt_purpose: 'practice',
      };
      return currentAttempt;
    }),
    patchWith: vi.fn(async () => {
      throw Object.assign(new Error('Network down'), { status: 503 });
    }),
    putWith: vi.fn(async () => ({ ok: true })),
  };

  Object.defineProperty(window, 'api', { configurable: true, value: api });
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (navigator as any).onLine;
  window.history.replaceState(null, '', '/');
});

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
}

async function waitForPatchCalled(maxSteps = 6) {
  for (let i = 0; i < maxSteps; i += 1) {
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    await flushMicrotasks();
    if (api.patchWith.mock.calls.length > 0) return;
  }
}

describe('ListeningTestSession >= 45s nothingSaved alarm', () => {
  it('stays silent on idle page load, fires after 45s when every save fails, logs once to /api/error-logs, and clears on resend all', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=lis-alarm-1');
    render(<ListeningTestSession />);

    const startBtn = await screen.findByRole('button', { name: 'Start test' });
    fireEvent.click(startBtn);
    const input = await screen.findByLabelText('Answer 1');

    // Idle 60s before any answer attempt must NEVER raise the alarm.
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(document.getElementById('ft-nothing-saved')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Enter an answer whose saves keep failing (400 + 1200 + 3000ms retries).
    // Wait for the 500ms save debounce first so triedSaveAtRef is stamped deterministically.
    fireEvent.change(input, { target: { value: 'airport' } });
    await waitForPatchCalled();
    expect(api.patchWith).toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(34000); });
    expect(document.getElementById('ft-nothing-saved')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Advance past the 45s threshold + 10s check interval + 500ms save debounce
    // regardless of interval phase under shouldAdvanceTime: true on slow runners.
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    await flushMicrotasks();
    const alarm = document.getElementById('ft-nothing-saved');
    expect(alarm).toBeTruthy();
    expect(alarm?.getAttribute('role')).toBe('alert');
    expect(alarm?.getAttribute('aria-live')).toBe('assertive');
    expect(alarm?.textContent).toContain('CHƯA NHẬN ĐƯỢC CÂU TRẢ LỜI NÀO');
    expect(alarm?.textContent).toContain('chấm 0');
    expect(alarm?.textContent).toContain('BÁO GIÁM THỊ NGAY');

    // /api/error-logs reported via plain fetch once, not on subsequent ticks.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [logUrl, logInit] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(logUrl).toBe('https://api.aver.test/api/error-logs');
    expect(logInit.method).toBe('POST');
    const payload = JSON.parse(String(logInit.body));
    expect(payload.message).toBe('MOCK/LISTENING: no answer save has reached the server');
    expect(payload.extra.attempt_id).toBe('att-1');
    expect(payload.extra.answers_held_locally).toBe(1);
    expect(payload.extra.seconds_since_first_try).toBeGreaterThanOrEqual(45);

    await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Recover connectivity and click "Gửi lại toàn bộ".
    api.patchWith.mockImplementation(async () => ({ attempt_id: 'att-1', ok: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Gửi lại toàn bộ' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await flushMicrotasks();

    expect(document.getElementById('ft-nothing-saved')).toBeNull();
  });

  it('does NOT fire on a resumed attempt that already has answers.length > 0 on the server even when new saves fail > 60s', async () => {
    const resumed = {
      attempt_id: 'att-resumed',
      started_at: new Date().toISOString(),
      answers: [{ q_num: 1, user_answer: 'library' }],
      renderer_affinity: 'next',
      attempt_purpose: 'practice',
    };
    api.get.mockImplementation(async (path: string) => (path.includes('/in-progress') ? { attempt: resumed } : paper));
    api.getWith.mockImplementation(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-resumed', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: resumed };
      return { attempt_id: 'att-resumed', status: 'in_progress' };
    });

    window.history.replaceState(null, '', '/listening/test/session?id=lis-alarm-1');
    render(<ListeningTestSession />);

    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    const input2 = await screen.findByLabelText('Answer 2');
    await flushMicrotasks();
    fireEvent.change(input2, { target: { value: 'station' } });
    await waitForPatchCalled();
    expect(api.patchWith).toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(70000); });
    await flushMicrotasks();
    expect(document.getElementById('ft-nothing-saved')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('also fires and recovers cleanly on the non-examRoom ListeningTestSession surface', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: [] };
    window.history.replaceState(null, '', '/listening/test/session?id=lis-alarm-1');
    render(<ListeningTestSession />);

    fireEvent.click(await screen.findByRole('button', { name: 'Start test' }));
    const input = await screen.findByLabelText('Answer 1');
    await flushMicrotasks();
    fireEvent.change(input, { target: { value: 'museum' } });
    await waitForPatchCalled();
    expect(api.patchWith).toHaveBeenCalled();

    // 69s + 1s above covers 500ms save debounce + 45s threshold + 10s interval period with margin.
    await act(async () => { await vi.advanceTimersByTimeAsync(69000); });
    await flushMicrotasks();
    const alarm = document.getElementById('ft-nothing-saved');
    expect(alarm).toBeTruthy();
    expect(alarm?.textContent).toContain('CHƯA NHẬN ĐƯỢC CÂU TRẢ LỜI NÀO');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    api.patchWith.mockImplementation(async () => ({ attempt_id: 'att-1', ok: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Gửi lại toàn bộ' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await flushMicrotasks();

    expect(document.getElementById('ft-nothing-saved')).toBeNull();
  });
});
