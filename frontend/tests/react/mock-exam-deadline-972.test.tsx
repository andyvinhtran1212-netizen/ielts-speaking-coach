import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HAND_IN_DEADLINE_MS,
  REQUEST_DEADLINE_MS,
  mockRunnerApi,
} from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';

describe('Mục 972 vòng 1 — mockRunnerApi deadlines (new room 30s vs legacy room 60s)', () => {
  const originalApi = (globalThis as { window?: { api?: unknown } }).window?.api;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (typeof window !== 'undefined') {
      (window as unknown as { api: unknown }).api = originalApi;
    }
  });

  it('new exam room (noRedirect=true) keeps 30s deadline even when caller passes 60_000', async () => {
    const postWith = vi.fn(() => new Promise(() => {}));
    (window as unknown as { api: unknown }).api = { postWith, post: vi.fn(), get: vi.fn(), getWith: vi.fn() };
    const api = mockRunnerApi(true);

    const postPromise = api.post('/api/mock-exams/code/sittings', {}, undefined, 60_000).catch((e) => e);
    const postWithPromise = api
      .postWith('/api/mock-exams/sittings/s-1/writing', { task1_text: 'a', task2_text: 'b' }, { timeoutMs: 60_000 })
      .catch((e) => e);

    // Neither call passes timeoutMs: 60_000 into window.api.postWith (new room stays 30s).
    for (const call of postWith.mock.calls) {
      expect((call[3] as { timeoutMs?: number })?.timeoutMs).toBeUndefined();
      expect((call[3] as { noRedirect?: boolean })?.noRedirect).toBe(true);
    }

    await vi.advanceTimersByTimeAsync(REQUEST_DEADLINE_MS - 1);
    let postSettled = false;
    let postWithSettled = false;
    void postPromise.then(() => { postSettled = true; });
    void postWithPromise.then(() => { postWithSettled = true; });
    await Promise.resolve();
    expect(postSettled).toBe(false);
    expect(postWithSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const [err1, err2] = await Promise.all([postPromise, postWithPromise]);
    expect(err1).toMatchObject({ timeout: true });
    expect(err2).toMatchObject({ timeout: true });
  });

  it('legacy room (noRedirect=false) passes 60_000 for handIn, domain submit, and writing autosave', async () => {
    const postWith = vi.fn().mockResolvedValue({ ok: true });
    const post = vi.fn().mockResolvedValue({ ok: true });
    (window as unknown as { api: unknown }).api = { postWith, post, get: vi.fn(), getWith: vi.fn() };
    const api = mockRunnerApi(false);

    // 1 & 2) handIn (Writing submit + ACK) must use postWith + timeoutMs: 60_000, never bare post (300s).
    await api.handIn('/api/mock-exams/sittings/s-1/writing/submit', { task1_text: 'a', task2_text: 'b' });
    await api.handIn('/api/mock-exams/sittings/s-1/sections/writing/submit', {});
    // 3) Reading/Listening domain submit with headers.
    await api.post('/api/reading/test/attempts/a-1/submit', { answers: [] }, { 'X-Request-Id': 'req-1' }, 60_000);
    // 4) Writing autosave with signal + keepalive.
    const ac = new AbortController();
    await api.postWith('/api/mock-exams/sittings/s-1/writing', { task1_text: 'x', task2_text: 'y' }, {
      keepalive: false,
      signal: ac.signal,
      timeoutMs: 60_000,
    });

    expect(post).not.toHaveBeenCalled();
    expect(postWith).toHaveBeenCalledTimes(4);
    for (const call of postWith.mock.calls) {
      expect((call[3] as { timeoutMs?: number })?.timeoutMs).toBe(60_000);
    }
    expect(postWith.mock.calls[2][2]).toEqual({ 'X-Request-Id': 'req-1' });
    expect((postWith.mock.calls[3][3] as { signal?: AbortSignal })?.signal).toBe(ac.signal);
  });

  it('legacy hung writing autosave times out at 60s and subsequent writing handIn still proceeds within 60s', async () => {
    const postWith = vi.fn((path: string, _b: unknown, _h: unknown, opts?: { timeoutMs?: number }) => {
      if (path.endsWith('/writing')) {
        return new Promise((_res, rej) => {
          setTimeout(() => rej(Object.assign(new Error('Request timed out.'), { timeout: true })), opts?.timeoutMs ?? 300_000);
        });
      }
      return Promise.resolve({ submitted: true });
    });
    (window as unknown as { api: unknown }).api = { postWith, post: vi.fn(), get: vi.fn(), getWith: vi.fn() };
    const api = mockRunnerApi(false);

    const autosave = api
      .postWith('/api/mock-exams/sittings/s-1/writing', { task1_text: 'draft', task2_text: '' }, { timeoutMs: 60_000 })
      .catch((e) => e);

    await vi.advanceTimersByTimeAsync(60_000);
    const saveErr = await autosave;
    expect(saveErr).toMatchObject({ timeout: true });

    const submitReply = await api.handIn('/api/mock-exams/sittings/s-1/sections/writing/submit', {});
    expect(submitReply).toEqual({ submitted: true });
    expect((postWith.mock.calls[1][3] as { timeoutMs?: number })?.timeoutMs).toBe(60_000);
  });

  it('new room handIn 4s deadline (758/875/964) fires before 30s/60s/300s general deadlines', async () => {
    const postWith = vi.fn(() => new Promise(() => {}));
    (window as unknown as { api: unknown }).api = { postWith, post: vi.fn(), get: vi.fn(), getWith: vi.fn() };
    const api = mockRunnerApi(true);

    const handInPromise = api.handIn('/api/mock-exams/sittings/s-1/sections/writing/submit', {}).catch((e) => e);
    await vi.advanceTimersByTimeAsync(HAND_IN_DEADLINE_MS);
    const err = await handInPromise;
    expect(err).toMatchObject({ timeout: true });
    expect(HAND_IN_DEADLINE_MS).toBeLessThan(REQUEST_DEADLINE_MS);
    expect(REQUEST_DEADLINE_MS).toBeLessThan(60_000);
  });
});
