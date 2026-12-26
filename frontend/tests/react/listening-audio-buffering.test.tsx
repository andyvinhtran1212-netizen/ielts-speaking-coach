import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

function makeTestData(audioUrl = 'https://fixture.test/audio-v1.wav') {
  return {
    id: 'paper-a',
    title: 'Buffering Test',
    test_type: 'full',
    audio_url: audioUrl,
    audio_duration_seconds: 1800,
    sections: [{
      section_num: 1,
      title: 'Part 1',
      exercises: [{
        id: 'exercise-a',
        exercise_type: 'dictation_gap_fill',
        payload: {
          questions: [{ q_num: 1, prompt: 'Prompt 1' }],
          template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
        },
      }],
    }],
  };
}

function makeAttempt() {
  return {
    attempt_id: 'attempt-a',
    started_at: new Date().toISOString(),
    time_limit_minutes: 60,
    answers: [],
    renderer_affinity: 'next',
    attempt_purpose: 'test',
  };
}

let testData: ReturnType<typeof makeTestData>;
let api: Record<string, ReturnType<typeof vi.fn>>;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  testData = makeTestData();
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});

  api = {
    getWith: vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'attempt-a', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: makeAttempt() };
      if (path.startsWith('/api/listening/tests/paper-a')) return testData;
      return { attempt_id: 'attempt-a', status: 'in_progress' };
    }),
    get: vi.fn(async (path: string) => (path.includes('/in-progress') ? { attempt: makeAttempt() } : testData)),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      return { ok: true };
    }),
    patchWith: vi.fn(async () => ({ ok: true })),
    putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (navigator as any).onLine;
  window.history.replaceState(null, '', '/');
});

async function startSession({ examRoom }: { examRoom: boolean }) {
  (window as any).__AVER_RUNTIME_CONFIG__ = {
    environment: 'staging',
    examRoomSurfaces: examRoom ? ['listening'] : [],
  };
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  const rendered = render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  if (examRoom) {
    await screen.findByText('Submit answers');
  } else {
    await screen.findByText(/Audio ready|Audio paused|Audio is Playing/);
  }
  const audio = rendered.container.querySelector('audio') as HTMLAudioElement;
  expect(audio).not.toBeNull();
  // Item 369: the session loads on real timers (findBy* polls with them), and
  // a strict fake clock takes over only now, before any buffering timer
  // exists. The old `useFakeTimers({ shouldAdvanceTime: true })` let wall
  // time leak into the fake clock: on a loaded runner the real time spent
  // between `waiting` and the 999 ms check pushed the 1 s buffering timer past
  // its boundary (#3444 CI, "Audio is loading" at the 999 ms assertion).
  vi.useFakeTimers();
  return { ...rendered, audio };
}

describe('LIS-AUDIO-BUFFERING-1 — ListeningTestSession buffering lifecycle', () => {
  it('legacy frame: waiting >= 1000ms shows loading text, playing clears it, waiting < 1000ms never flashes loading, and stalled is ignored', async () => {
    const { container, audio } = await startSession({ examRoom: false });
    const statusBox = () => container.querySelector('.listening-next-audio-state') as HTMLElement;

    act(() => {
      fireEvent(audio, new Event('play'));
      fireEvent(audio, new Event('playing'));
    });
    expect(statusBox().textContent).toContain('Audio is Playing');
    expect(statusBox().textContent).toContain('Do not close this page');

    // Short stall (< 1s): waiting then playing at 600ms must never switch to loading.
    act(() => { fireEvent(audio, new Event('waiting')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(statusBox().textContent).toContain('Audio is Playing');
    act(() => { fireEvent(audio, new Event('playing')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(statusBox().textContent).toContain('Audio is Playing');
    expect(statusBox().textContent).not.toContain('Audio is loading');

    // `stalled` must not trigger buffering.
    act(() => { fireEvent(audio, new Event('stalled')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(statusBox().textContent).not.toContain('Audio is loading');

    // Waiting >= 1000ms switches to loading message, then `playing` restores normal text.
    act(() => { fireEvent(audio, new Event('waiting')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(999); });
    expect(statusBox().textContent).toContain('Audio is Playing');

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(statusBox().textContent).toContain('Audio is loading (slow connection)…');
    expect(statusBox().textContent).toContain('Please wait. Do not reload this page.');

    act(() => { fireEvent(audio, new Event('playing')); });
    expect(statusBox().textContent).toContain('Audio is Playing');
    expect(statusBox().textContent).toContain('Do not close this page');
  });

  it('legacy frame: cancels pending 1s buffering timer cleanly on unmount without React warnings', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { audio, unmount } = await startSession({ examRoom: false });

    act(() => {
      fireEvent(audio, new Event('play'));
      fireEvent(audio, new Event('waiting'));
    });
    unmount();

    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('exam room: updates subtitle and announces sr-only once across time updates, then resets when audioReloadKey changes', async () => {
    const { container, audio } = await startSession({ examRoom: true });
    act(() => {
      fireEvent(audio, new Event('play'));
      fireEvent(audio, new Event('playing'));
    });

    const srRegion = container.querySelector('.listening-next-player .sr-only[aria-live="polite"]') as HTMLElement;
    expect(srRegion).not.toBeNull();
    expect(srRegion.textContent).toBe('');

    const srChanges: string[] = [];
    const observer = new MutationObserver(() => {
      srChanges.push(srRegion.textContent ?? '');
    });
    observer.observe(srRegion, { childList: true, characterData: true, subtree: true });

    act(() => { fireEvent(audio, new Event('waiting')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });

    expect(screen.getAllByText(/Audio loading \(slow connection\) · /).length).toBeGreaterThan(0);
    expect(srRegion.textContent).toBe('Audio loading, slow connection');

    // Time ticks while buffering must NOT re-trigger sr-only text or add aria-live to subtitle.
    Object.defineProperty(audio, 'currentTime', { configurable: true, value: 42 });
    act(() => { fireEvent(audio, new Event('timeupdate')); });
    await act(async () => { await Promise.resolve(); });
    expect(srChanges).toEqual(['Audio loading, slow connection']);
    const subtitle = screen.getAllByText(/Audio loading \(slow connection\) · 0:42/)[0];
    expect(subtitle.closest('[aria-live]')).toBeNull();

    // Error cancels an in-flight waiting timer, suppresses buffering for stale waiting, and prioritizes error until retry.
    testData = makeTestData('https://fixture.test/audio-v2.wav');
    act(() => { fireEvent(audio, new Event('waiting')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    act(() => { fireEvent(audio, new Event('error')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(srRegion.textContent).toBe('');
    expect(screen.getAllByText(/Audio interrupted · Reload audio/).length).toBeGreaterThan(0);

    // `error -> stale waiting` must NOT schedule buffering or show loading status while Reload audio is shown.
    act(() => { fireEvent(audio, new Event('waiting')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
    expect(srRegion.textContent).toBe('');
    expect(screen.queryByText(/Audio loading \(slow connection\)/)).toBeNull();
    expect(screen.getAllByText(/Audio interrupted · Reload audio/).length).toBeGreaterThan(0);

    // Retry mounts a fresh audio element; stale waiting on old element stays ignored, while `retry -> new waiting -> playing` announces and clears.
    const reloadBtn = screen.getByRole('button', { name: 'Reload audio' });
    await act(async () => {
      fireEvent.click(reloadBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    const reloadedAudio = container.querySelector('audio') as HTMLAudioElement;
    expect(reloadedAudio).not.toBeNull();
    expect(reloadedAudio).not.toBe(audio);

    act(() => { fireEvent(audio, new Event('waiting')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(srRegion.textContent).toBe('');

    act(() => { fireEvent(reloadedAudio, new Event('waiting')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getAllByText(/Audio loading \(slow connection\) · /).length).toBeGreaterThan(0);
    expect(srRegion.textContent).toBe('Audio loading, slow connection');

    act(() => { fireEvent(reloadedAudio, new Event('playing')); });
    expect(srRegion.textContent).toBe('');
    expect(screen.queryByText(/Audio loading \(slow connection\)/)).toBeNull();
    observer.disconnect();
  });
});
