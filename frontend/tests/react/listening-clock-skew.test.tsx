import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { AFTER_DEADLINE_MS, readLocalCopy } from '@/lib/exam-room/local-copy.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@aver.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const minute = 60_000;
const hour = 60 * minute;
const serverStart = Date.parse('2026-12-15T10:00:00Z');
const paper = {
  id: 'paper-full-1',
  test_id: 'LIS-FULL-1',
  title: 'Full Listening Test',
  test_type: 'full',
  audio_url: 'https://cdn.test/full-listening.mp3',
  audio_duration_seconds: 1800,
  sections: [{
    section_num: 1,
    title: 'Part 1',
    exercises: [{
      id: 'ex-1',
      exercise_type: 'dictation_gap_fill',
      payload: {
        questions: [{ q_num: 1, prompt: 'Answer ____' }],
        template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
      },
    }],
  }],
};

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = function () { this.setAttribute('open', ''); };
  proto.close = function () { this.removeAttribute('open'); };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  window.history.replaceState(null, '', '/listening/test/session?id=paper-full-1');
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'production', examRoomSurfaces: ['listening'] });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

function loadAudioMetadata(container: HTMLElement, durationSeconds = 1800): HTMLAudioElement {
  const audio = container.querySelector('audio[src="https://cdn.test/full-listening.mp3"]') as HTMLAudioElement | null;
  expect(audio).not.toBeNull();
  Object.defineProperty(audio!, 'duration', { configurable: true, value: durationSeconds });
  fireEvent.loadedMetadata(audio!);
  return audio!;
}

it.each([90_000, 5 * minute])('starts full-test audio near zero on first entry when device clock is %dms fast', async (fastSkewMs) => {
  const startServerMs = serverStart;
  vi.setSystemTime(startServerMs + fastSkewMs);
  let started = false;
  const freshAttempt = () => ({
    attempt_id: 'attempt-fresh',
    started_at: new Date(startServerMs).toISOString(),
    server_now: new Date(startServerMs + 300).toISOString(),
    answers: [],
    renderer_affinity: 'next',
    write_guarded: false,
  });

  const api = {
    get: vi.fn(async (path: string) => (path.includes('/attempts/in-progress') ? { attempt: started ? freshAttempt() : null } : paper)),
    getWith: vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'attempt-fresh', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/attempts/in-progress')) return { attempt: freshAttempt() };
      return {};
    }),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      started = true;
      return { attempt_id: 'attempt-fresh' };
    }),
    patchWith: vi.fn(async () => ({ ok: true })),
    putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });

  const view = render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: /Start test/i }));
  await waitFor(() => expect(view.container.querySelector('audio[src="https://cdn.test/full-listening.mp3"]')).not.toBeNull());

  const audio = loadAudioMetadata(view.container);
  expect(audio.currentTime).toBe(0);
});

it('measures RTT strictly around the in-progress fetch rather than a slow test bundle download', async () => {
  const fastSkewMs = 5 * minute;
  vi.setSystemTime(serverStart + fastSkewMs);
  const resumedAttempt = () => ({
    attempt_id: 'attempt-slow-bundle',
    started_at: new Date(serverStart).toISOString(),
    server_now: new Date(serverStart).toISOString(),
    answers: [],
    renderer_affinity: 'next',
    write_guarded: false,
  });

  const api = {
    get: vi.fn(async (path: string) => {
      if (path.includes('/attempts/in-progress')) return { attempt: resumedAttempt() };
      await Promise.resolve();
      await Promise.resolve();
      vi.setSystemTime(Date.now() + 6000);
      return paper;
    }),
    getWith: vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'attempt-slow-bundle', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/attempts/in-progress')) return { attempt: resumedAttempt() };
      return {};
    }),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      return { renderer_affinity: 'next' };
    }),
    patchWith: vi.fn(async () => ({ ok: true })),
    putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });

  const view = render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: /Resume test/i }));
  await waitFor(() => expect(view.container.querySelector('audio[src="https://cdn.test/full-listening.mp3"]')).not.toBeNull());

  const audio = loadAudioMetadata(view.container);
  expect(audio.currentTime).toBe(6);
});

it('seeks resumed audio to true server elapsed time when device clock is 10 minutes slow', async () => {
  const serverElapsedMs = 12 * minute;
  const currentServerMs = serverStart + serverElapsedMs;
  vi.setSystemTime(currentServerMs - 10 * minute);

  const resumedAttempt = () => ({
    attempt_id: 'attempt-resume',
    started_at: new Date(serverStart).toISOString(),
    server_now: new Date(currentServerMs).toISOString(),
    answers: [{ q_num: 1, user_answer: 'hall' }],
    renderer_affinity: 'next',
    write_guarded: false,
  });

  const api = {
    get: vi.fn(async (path: string) => (path.includes('/attempts/in-progress') ? { attempt: resumedAttempt() } : paper)),
    getWith: vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'attempt-resume', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/attempts/in-progress')) return { attempt: resumedAttempt() };
      return {};
    }),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      return { renderer_affinity: 'next' };
    }),
    patchWith: vi.fn(async () => ({ ok: true })),
    putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });

  const view = render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: /Resume test/i }));
  await waitFor(() => expect(view.container.querySelector('audio[src="https://cdn.test/full-listening.mp3"]')).not.toBeNull());

  const audio = loadAudioMetadata(view.container);
  expect(audio.currentTime).toBe(12 * 60);
});

it.each([{}, { server_now: 'garbage' }, { server_now: '2026-02-30T00:00:00Z' }])(
  'preserves legacy device-clock audio offset when server_now is missing or invalid (%j)',
  async (clockField) => {
    vi.setSystemTime(serverStart + 3 * minute);
    const legacyAttempt = () => ({
      attempt_id: 'attempt-legacy',
      started_at: new Date(serverStart).toISOString(),
      ...clockField,
      answers: [],
      renderer_affinity: 'next',
      write_guarded: false,
    });

    const api = {
      get: vi.fn(async (path: string) => (path.includes('/attempts/in-progress') ? { attempt: legacyAttempt() } : paper)),
      getWith: vi.fn(async (path: string) => {
        if (path.endsWith('/review-flags')) return { attempt_id: 'attempt-legacy', protocol: 'question-cas-v1', review_flags: [] };
        if (path.includes('/attempts/in-progress')) return { attempt: legacyAttempt() };
        return {};
      }),
      post: vi.fn(async () => ({ renderer_affinity: 'next' })),
      postWith: vi.fn(async (path: string) => {
        if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
        return { renderer_affinity: 'next' };
      }),
      patchWith: vi.fn(async () => ({ ok: true })),
      putWith: vi.fn(async () => ({ ok: true })),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    const view = render(<ListeningTestSession />);
    fireEvent.click(await screen.findByRole('button', { name: /Resume test/i }));
    await waitFor(() => expect(view.container.querySelector('audio[src="https://cdn.test/full-listening.mp3"]')).not.toBeNull());

    const audio = loadAudioMetadata(view.container);
    expect(audio.currentTime).toBe(180);
  },
);

it('adjusts on-device local draft copy expiry to device time when device clock is far ahead', async () => {
  const currentServerMs = serverStart + 10 * minute;
  const deviceSkewMs = 50 * hour;
  vi.setSystemTime(currentServerMs + deviceSkewMs);

  const guardedAttempt = () => ({
    attempt_id: 'attempt-copy',
    started_at: new Date(serverStart).toISOString(),
    server_now: new Date(currentServerMs).toISOString(),
    answers: [],
    renderer_affinity: 'next',
    write_guarded: true,
  });

  const api = {
    get: vi.fn(async (path: string) => (path.includes('/attempts/in-progress') ? { attempt: guardedAttempt() } : paper)),
    getWith: vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'attempt-copy', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/attempts/in-progress')) return { attempt: guardedAttempt() };
      return {};
    }),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/write-lease')) return { lease_token: 'lease-1', expires_in_seconds: 60 };
      return { renderer_affinity: 'next' };
    }),
    patchWith: vi.fn().mockRejectedValue(Object.assign(new Error('Lease taken'), { status: 409, detail: { reason: 'lease_lost' } })),
    putWith: vi.fn(async () => ({ lease_token: 'lease-1', expires_in_seconds: 60 })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });

  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: /Resume test/i }));
  const input = await screen.findByLabelText<HTMLInputElement>('Answer 1');
  await waitFor(() => expect(api.postWith).toHaveBeenCalledWith(
    expect.stringContaining('/write-lease'), {}, {}, { noRedirect: true, signal: expect.any(AbortSignal) },
  ));
  await waitFor(() => expect(api.getWith).toHaveBeenCalledWith(
    expect.stringContaining('/attempts/in-progress'), {}, { noRedirect: true, signal: expect.any(AbortSignal) },
  ));
  await waitFor(() => {
    fireEvent.change(input, { target: { value: 'station' } });
    expect(input.value).toBe('station');
  });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
  const scope = { surface: 'listening', ownerKey: 'learner-1', attemptKey: 'attempt-copy' };
  const expectedExpiresAt = serverStart + 24 * hour + AFTER_DEADLINE_MS + deviceSkewMs;
  await waitFor(() => expect(readLocalCopy(localStorage, scope)).toMatchObject({
    expiresAt: expectedExpiresAt,
    answers: { 1: { value: 'station' } },
  }));
});
