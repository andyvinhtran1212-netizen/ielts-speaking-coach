// Item 633: the server may take a Listening submit whose reply never arrives.
// The normal player reads the attempt once before it says the submit failed.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { fakeBrowser } from '../fixtures/exam-room-fakes.mjs';

const auth = vi.hoisted(() => ({ current: { status: 'signed-in', user: { id: 'learner-1', email: 'learner1@aver.test' } } as any }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.current }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const FAILED = 'Không thể nộp bài Listening. Kiểm tra kết nối và thử lại.';
const paper = {
  id: 'lis-lost-1',
  title: 'Listening Lost Reply',
  test_type: 'practice',
  audio_url: 'https://fixture.test/audio.mp3',
  sections: [{
    section_num: 1,
    title: 'Part 1',
    exercises: [{ id: 'ex-1', exercise_type: 'dictation_gap_fill', payload: { questions: [{ q_num: 1, prompt: 'First word ____' }] } }],
  }],
};
const receipt = { received: true, sealed: true, sitting_id: 'sit-1' };
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const lost = () => new TypeError('Failed to fetch');

/** Each submit takes the next step: an error is thrown, anything else is the reply. */
let submits: Array<Error | Record<string, unknown>>;
let submitCalls: number;
let reread: () => Promise<unknown>;
let rereads: number;
let open: boolean;
let sittingId: string | null;
let replace: ReturnType<typeof vi.fn>;
let pauseSpy: ReturnType<typeof vi.spyOn>;
let showSealedAndReturn: ReturnType<typeof vi.fn>;

const attempt = () => ({
  attempt_id: 'att-1', started_at: new Date().toISOString(), server_now: new Date().toISOString(),
  answers: [{ q_num: 1, user_answer: 'alpha' }], renderer_affinity: 'next',
  attempt_purpose: sittingId ? 'mock_delivery' : 'practice', mock_sitting_id: sittingId,
});

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear(); sessionStorage.clear();
  auth.current = { status: 'signed-in', user: { id: 'learner-1', email: 'learner1@aver.test' } };
  submits = []; submitCalls = 0; rereads = 0; open = true; sittingId = null;
  reread = async () => ({ attempt_id: 'att-1', status: 'in_progress' });
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  const read = async (path: string) => {
    if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
    if (path.includes('/in-progress')) return { attempt: open ? attempt() : null };
    if (path === '/api/listening/tests/attempts/att-1') { rereads += 1; return reread(); }
    return paper;
  };
  Object.defineProperty(window, 'api', { configurable: true, value: {
    base: 'https://api.aver.test',
    get: vi.fn(read),
    getWith: vi.fn(read),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) throw httpError(404);
      if (path.endsWith('/submit')) {
        const step = submits[submitCalls];
        submitCalls += 1;
        if (step instanceof Error) throw step;
        return step;
      }
      return attempt();
    }),
    patchWith: vi.fn(async () => ({ ok: true })),
    putWith: vi.fn(async () => ({ ok: true })),
  } });
  showSealedAndReturn = vi.fn();
  Object.defineProperty(window, 'MockHook', { configurable: true, value: {
    attach: vi.fn(async () => {}),
    sectionElapsedSeconds: vi.fn(() => 0),
    isSealedResponse: (reply: any) => reply?.sealed === true,
    showSealedAndReturn,
  } });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (navigator as any).onLine;
  delete (navigator as any).locks;
  window.history.replaceState(null, '', '/');
});

async function settle(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) await act(async () => { await Promise.resolve(); });
}

async function openTest(query = '') {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: [] };
  window.history.replaceState(null, '', `/listening/test/session?id=lis-lost-1${query}`);
  const view = render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByLabelText('Answer 1');
  await settle();
  replace = vi.fn();
  vi.stubGlobal('location', { ...window.location, origin: window.location.origin, search: window.location.search, pathname: window.location.pathname, replace });
  return view;
}

async function submit() {
  fireEvent.click(screen.getAllByRole('button', { name: /^Submit/ })[0]);
  const dialog = await screen.findByRole('dialog', { name: 'Submit answers?' });
  pauseSpy.mockClear();
  fireEvent.click(within(dialog).getByRole('button', { name: /^Submit/ }));
  await settle();
}

const openMock = () => { sittingId = 'sit-1'; return openTest('&from=mock&sitting_id=sit-1'); };

describe('Listening submit whose reply is lost (normal player)', () => {
  it.each([
    ['no reply', lost],
    ['a 502', () => httpError(502)],
    ['a 422 for an attempt already submitted', () => httpError(422)],
  ])('%s + the server has it: opens the review page, one submit, no error', async (_name, fail) => {
    submits = [fail()];
    reread = async () => ({ attempt_id: 'att-1', status: 'submitted' });
    await openTest('&from=my-class&class_item=item-9');
    await submit();
    expect(replace.mock.calls).toEqual([['/listening/review?attempt_id=att-1&from=my-class&class_item=item-9']]);
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(pauseSpy).toHaveBeenCalled();
    expect([submitCalls, rereads]).toEqual([1, 1]);
  });

  it('still in progress: the error as before, and "Thử lại" offers "Resume test"', async () => {
    submits = [lost()];
    await openTest();
    await submit();
    expect(screen.getByText(FAILED)).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
    expect([submitCalls, rereads]).toEqual([1, 1]);
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('button', { name: 'Resume test' })).toBeTruthy();
  });

  it.each([
    ['the read fails too', lost],
    ['a 403 outside a mock', () => httpError(403)],
  ])('%s: the error as before, nothing is sent again', async (_name, fail) => {
    submits = [lost()];
    reread = async () => { throw fail(); };
    await openTest();
    await submit();
    expect(screen.getByText(FAILED)).toBeTruthy();
    expect([submitCalls, rereads]).toEqual([1, 1]);
  });

  it('a submit that goes through reads nothing more', async () => {
    submits = [{ attempt_id: 'att-1', score: 1, total: 1, band_estimate: 6, answers: [] }];
    await openTest();
    await submit();
    expect(await screen.findByText('BƯỚC TIẾP THEO')).toBeTruthy();
    expect([submitCalls, rereads]).toEqual([1, 0]);
  });

  it('leaving during the read: the late answer moves nothing', async () => {
    submits = [lost()];
    let answer: (value: unknown) => void = () => {};
    reread = () => new Promise((resolve) => { answer = resolve; });
    const view = await openTest();
    await submit();
    expect(rereads).toBe(1);
    view.unmount();
    answer({ attempt_id: 'att-1', status: 'submitted' });
    await settle();
    expect(replace).not.toHaveBeenCalled();
  });

  it('another account signs in during the read: the late answer moves nothing', async () => {
    submits = [lost()];
    let answer: (value: unknown) => void = () => {};
    reread = () => new Promise((resolve) => { answer = resolve; });
    const view = await openTest();
    await submit();
    auth.current = { status: 'signed-in', user: { id: 'learner-2', email: 'learner2@aver.test' } };
    view.rerender(<ListeningTestSession />);
    answer({ attempt_id: 'att-1', status: 'submitted' });
    await settle();
    expect(replace).not.toHaveBeenCalled();
  });
});

describe('Listening submit whose reply is lost in a sealed mock', () => {
  beforeEach(() => { reread = async () => { throw httpError(403); }; });

  it.each([
    ['no reply', lost], ['a 408', () => httpError(408)], ['a 429', () => httpError(429)], ['a 503', () => httpError(503)],
  ])('%s: sends the same submit once more and shows the receipt without a score', async (_name, fail) => {
    submits = [fail(), receipt];
    await openMock();
    await submit();
    expect(submitCalls).toBe(2);
    expect(showSealedAndReturn.mock.calls).toEqual([['listening']]);
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(screen.queryByText('BƯỚC TIẾP THEO')).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });

  it('the second submit fails too: the error as before, no third one', async () => {
    submits = [lost(), lost(), receipt];
    await openMock();
    await submit();
    expect(screen.getByText(FAILED)).toBeTruthy();
    expect([submitCalls, rereads]).toEqual([2, 1]);
  });

  it.each([409, 410, 422])('a clear refusal (%i) is never sent again', async (status) => {
    submits = [httpError(status), receipt];
    await openMock();
    await submit();
    expect(screen.getByText(FAILED)).toBeTruthy();
    expect(submitCalls).toBe(1);
  });

  it('another tab took the test during the read: nothing is sent again', async () => {
    const browser = fakeBrowser();
    Object.defineProperty(navigator, 'locks', { configurable: true, value: null });
    vi.stubGlobal('BroadcastChannel', class {
      inner = browser.channelFactory();
      onmessage: ((e: { data: unknown }) => void) | null = null;
      constructor() { this.inner.onmessage = (e: { data: unknown }) => this.onmessage?.(e); }
      postMessage(data: unknown) { this.inner.postMessage(data); }
      close() { this.inner.close(); }
    });
    submits = [lost(), receipt];
    reread = async () => {
      // No Web Locks: the writer token in localStorage says which tab owns the test.
      const key = Object.keys(localStorage).find((name) => name.includes('att-1') && !name.includes('copy'));
      expect(key).toBeTruthy();
      localStorage.setItem(key!, JSON.stringify({ id: 'other-tab', at: Date.now() }));
      throw httpError(403);
    };
    await openMock();
    await submit();
    expect([submitCalls, rereads]).toEqual([1, 1]);
    expect(showSealedAndReturn).not.toHaveBeenCalled();
  });
});
