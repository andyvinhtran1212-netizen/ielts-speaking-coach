import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { readLocalCopy, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import { LISTENING_ABANDONED_MESSAGE } from '@/lib/listening-test-controller.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner1@aver.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const paper = {
  id: 'lis-stale-1',
  title: 'Listening Stale Tab Test',
  test_type: 'practice',
  audio_url: 'https://fixture.test/audio.mp3',
  sections: [{
    section_num: 1,
    title: 'Part 1',
    exercises: [{
      id: 'ex-1',
      exercise_type: 'dictation_gap_fill',
      payload: {
        questions: [
          { q_num: 1, prompt: 'First word ____' },
          { q_num: 2, prompt: 'Second word ____' },
        ],
      },
    }],
  }],
};

function makeAttempt(overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: 'att-1',
    started_at: new Date().toISOString(),
    answers: [],
    renderer_affinity: 'next',
    attempt_purpose: 'practice',
    ...overrides,
  };
}

let api: Record<string, ReturnType<typeof vi.fn>>;
let currentAttempt: Record<string, unknown>;
let pauseSpy: ReturnType<typeof vi.spyOn>;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  sessionStorage.clear();
  currentAttempt = makeAttempt();
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));

  api = {
    base: 'https://api.aver.test',
    getWith: vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: currentAttempt };
      return { attempt_id: 'att-1', status: 'submitted' };
    }),
    get: vi.fn(async (path: string) => {
      if (path.includes('/in-progress')) return { attempt: currentAttempt };
      return paper;
    }),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      return currentAttempt;
    }),
    patchWith: vi.fn(async () => {
      throw Object.assign(new Error('Attempt đã submit hoặc abandoned'), {
        status: 422,
        detail: 'Attempt đã submit hoặc abandoned',
      });
    }),
    putWith: vi.fn(async () => ({ ok: true })),
  };

  Object.defineProperty(window, 'api', { configurable: true, value: api });
  Object.defineProperty(window, 'MockHook', {
    configurable: true,
    value: {
      attach: vi.fn(async () => {}),
      sectionElapsedSeconds: vi.fn(() => 0),
    },
  });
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

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
}

async function openAndResume(examRoom: boolean, url = '/listening/test/session?id=lis-stale-1') {
  (window as any).__AVER_RUNTIME_CONFIG__ = {
    environment: 'staging',
    examRoomSurfaces: examRoom ? ['listening'] : [],
  };
  window.history.replaceState(null, '', url);
  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  const input1 = (await screen.findByLabelText('Answer 1')) as HTMLInputElement;
  await flushMicrotasks();
  return input1;
}

async function triggerDebouncedSave() {
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  await flushMicrotasks();
}

function rereadCalls() {
  return api.getWith.mock.calls.filter(([path]) => path === '/api/listening/tests/attempts/att-1');
}

describe.each([
  ['exam room', true],
  ['normal surface', false],
])('LISTENING-STALE-TAB-SUBMITTED-1 (%s)', (_label, examRoom) => {
  it('(a) transitions to closedElsewhere on 422 + submitted reread with View results href, locks inputs, pauses audio, hides Retry, and disposes coordinator', async () => {
    const input1 = await openAndResume(
      examRoom,
      '/listening/test/session?id=lis-stale-1&from=my-class&class_item=ci-42',
    );
    const input2 = screen.getByLabelText('Answer 2') as HTMLInputElement;

    pauseSpy.mockClear();
    fireEvent.change(input1, { target: { value: 'library' } });
    await triggerDebouncedSave();

    expect(api.patchWith).toHaveBeenCalledTimes(1);
    expect(rereadCalls()).toHaveLength(1);
    expect(await screen.findByText('This test was submitted in another tab or device.')).toBeTruthy();

    const viewResults = screen.getByRole('link', { name: 'View results' });
    expect(viewResults.getAttribute('href')).toBe(
      '/listening/review?attempt_id=att-1&from=my-class&class_item=ci-42',
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit answers' })).toBeNull();
    expect(document.querySelector('.ft-unsaved-note')).toBeNull();
    expect(input1.disabled).toBe(true);
    expect(input2.disabled).toBe(true);
    expect(pauseSpy).toHaveBeenCalled();

    // Coordinator is disposed: further input attempts, online events, pagehide, and 60s timers send 0 new PATCHes.
    fireEvent.change(input2, { target: { value: 'station' } });
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('pagehide'));
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    await flushMicrotasks();
    expect(api.patchWith).toHaveBeenCalledTimes(1);
    expect(document.getElementById('ft-nothing-saved')).toBeNull();
  });

  it('(a with sittingId) omits View results button when submitted attempt belongs to a mock sitting', async () => {
    currentAttempt = makeAttempt({ attempt_purpose: 'mock_delivery', mock_sitting_id: 'sit-1' });
    const input1 = await openAndResume(
      examRoom,
      '/listening/test/session?id=lis-stale-1&sitting_id=sit-1',
    );

    fireEvent.change(input1, { target: { value: 'library' } });
    await triggerDebouncedSave();

    expect(await screen.findByText('This test was submitted in another tab or device.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /view results/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(input1.disabled).toBe(true);
  });

  it('(b) preserves existing save-error behavior when reread status is still in_progress', async () => {
    api.getWith.mockImplementation(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: currentAttempt };
      return { attempt_id: 'att-1', status: 'in_progress' };
    });

    const input1 = await openAndResume(examRoom);
    fireEvent.change(input1, { target: { value: 'museum' } });
    await triggerDebouncedSave();

    expect(rereadCalls()).toHaveLength(1);
    expect(screen.queryByText(/in another tab or device/i)).toBeNull();
    expect(screen.queryByText(LISTENING_ABANDONED_MESSAGE)).toBeNull();
    expect(input1.disabled).toBe(false);
    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0);
  });

  it('(c) preserves existing save-error behavior when reread request fails', async () => {
    api.getWith.mockImplementation(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: currentAttempt };
      throw Object.assign(new Error('Gateway timeout'), { status: 503 });
    });

    const input1 = await openAndResume(examRoom);
    fireEvent.change(input1, { target: { value: 'harbour' } });
    await triggerDebouncedSave();

    expect(rereadCalls()).toHaveLength(1);
    expect(screen.queryByText(/in another tab or device/i)).toBeNull();
    expect(input1.disabled).toBe(false);
    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0);
  });

  it('(d) enters closedElsewhere without View results when sittingId is set, reread returns 403, and 422 detail is a string', async () => {
    currentAttempt = makeAttempt({ attempt_purpose: 'mock_delivery', mock_sitting_id: 'sit-sealed' });
    api.getWith.mockImplementation(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: currentAttempt };
      throw Object.assign(new Error('Sealed'), { status: 403, detail: 'Results are sealed' });
    });

    const input1 = await openAndResume(
      examRoom,
      '/listening/test/session?id=lis-stale-1&sitting_id=sit-sealed',
    );
    fireEvent.change(input1, { target: { value: 'cinema' } });
    await triggerDebouncedSave();

    expect(rereadCalls()).toHaveLength(1);
    expect(await screen.findByText('This test was closed in another tab or device.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /view results/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(input1.disabled).toBe(true);
  });

  it('(d2) preserves existing save-error behavior when reread returns 403 with sittingId but 422 detail is a FastAPI validation array', async () => {
    currentAttempt = makeAttempt({ attempt_purpose: 'mock_delivery', mock_sitting_id: 'sit-sealed' });
    api.patchWith.mockImplementation(async () => {
      throw Object.assign(new Error('Unprocessable Entity'), {
        status: 422,
        detail: [{ loc: ['body', 'user_answer'], msg: 'Input should be a valid string', type: 'string_type' }],
      });
    });
    api.getWith.mockImplementation(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: currentAttempt };
      throw Object.assign(new Error('Sealed'), { status: 403 });
    });

    const input1 = await openAndResume(
      examRoom,
      '/listening/test/session?id=lis-stale-1&sitting_id=sit-sealed',
    );
    fireEvent.change(input1, { target: { value: 'cinema' } });
    await triggerDebouncedSave();

    expect(rereadCalls()).toHaveLength(1);
    expect(screen.queryByText('This test was closed in another tab or device.')).toBeNull();
    expect(input1.disabled).toBe(false);
    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0);
  });

  it('(e) shows LISTENING_ABANDONED_MESSAGE without View results when reread status is abandoned', async () => {
    api.getWith.mockImplementation(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: currentAttempt };
      return { attempt_id: 'att-1', status: 'abandoned' };
    });

    const input1 = await openAndResume(examRoom);
    fireEvent.change(input1, { target: { value: 'gallery' } });
    await triggerDebouncedSave();

    expect(rereadCalls()).toHaveLength(1);
    expect(await screen.findByText(LISTENING_ABANDONED_MESSAGE)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /view results/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(input1.disabled).toBe(true);
  });

  it('(f) deduplicates reread to at most 1 GET /attempts/{id} call across multiple 422 save failures on the same attempt', async () => {
    let releaseReread!: (val: unknown) => void;
    api.getWith.mockImplementation(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: currentAttempt };
      return await new Promise((resolve) => { releaseReread = resolve; });
    });

    const input1 = await openAndResume(examRoom);
    const input2 = screen.getByLabelText('Answer 2') as HTMLInputElement;

    // Trigger two answer edits before the first reread resolves, then flush via visibilitychange hidden.
    fireEvent.change(input1, { target: { value: 'alpha' } });
    fireEvent.change(input2, { target: { value: 'beta' } });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await triggerDebouncedSave();

    expect(rereadCalls()).toHaveLength(1);

    // Resolve reread as in_progress so the attempt remains editable, then trigger another 422 on Q2.
    await act(async () => {
      releaseReread({ attempt_id: 'att-1', status: 'in_progress' });
    });
    await flushMicrotasks();

    fireEvent.change(input2, { target: { value: 'gamma' } });
    await triggerDebouncedSave();

    expect(api.patchWith.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(rereadCalls()).toHaveLength(1);
  });
});

describe('LISTENING-STALE-TAB-SUBMITTED-1 (g) exam room local copy cleanup', () => {
  it('deletes the on-device local copy when entering closedElsewhere in the exam room', async () => {
    const scope = { surface: 'listening', ownerKey: 'learner-1', attemptKey: 'att-1' };
    const input1 = await openAndResume(true);

    // Seed an unacknowledged local copy for this attempt while in progress.
    writeLocalCopy(window.localStorage, {
      ...scope,
      answers: { '1': { value: 'pending-local' } },
      expiresAt: Date.now() + 60_000,
    });
    expect(readLocalCopy(window.localStorage, scope)).not.toBeNull();

    fireEvent.change(input1, { target: { value: 'submitted-tab' } });
    await triggerDebouncedSave();

    expect(await screen.findByText('This test was submitted in another tab or device.')).toBeTruthy();
    expect(readLocalCopy(window.localStorage, scope)).toBeNull();
  });
});
