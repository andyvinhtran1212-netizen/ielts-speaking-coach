// Mục 978: a request the network swallows (no reply, no error) must not leave the Listening
// submit on "Submitting…" forever. Every wait on the way out has a deadline.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

const playback = vi.hoisted(() => ({ flush: { current: async () => {} } as { current: () => Promise<void> } }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner1@aver.test' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/listening-drill-playback', () => ({ useListeningDrillPlayback: () => playback.flush }));

const FAILED = 'Không thể nộp bài Listening. Kiểm tra kết nối và thử lại.';
const OTHER_TAB = /Another tab is editing this test/;
const REVIEW = '/listening/review?attempt_id=att-1&from=full';
const result = { attempt_id: 'att-1', score: 1, total: 1, band_estimate: 6, answers: [] };
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

type Options = { signal?: AbortSignal; noRedirect?: boolean };
/** Never answers; only a cancelled request ends, as `fetch` does. */
const hang = (options?: Options) => new Promise<never>((_resolve, reject) => {
  options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
});
const after = <T,>(ms: number, value: T) => new Promise<T>((resolve) => { setTimeout(() => resolve(value), ms); });

let onSubmit: (options?: Options) => Promise<unknown>;
let onRenew: (options?: Options) => Promise<unknown>;
let onRead: (options?: Options) => Promise<unknown>;
let submitOptions: Array<Options | undefined>;
let reads: number;
let sittingId: string | null;
let guarded: boolean;
let drill: boolean;
let goTo: ReturnType<typeof vi.fn>;
let showSealedAndReturn: ReturnType<typeof vi.fn>;

const paper = () => ({
  id: 'lis-1', title: 'Synthetic paper', test_type: 'practice', audio_url: 'https://fixture.test/audio.mp3',
  ...(drill ? { skill_drill_homework: { dictation_required: false, sections: [1] } } : {}),
  sections: [{ section_num: 1, title: 'Part 1', exercises: [{
    id: 'ex-1', exercise_type: 'dictation_gap_fill', payload: { questions: [{ q_num: 1, prompt: 'First word ____' }] },
  }] }],
});
const attempt = () => ({
  attempt_id: 'att-1', started_at: new Date().toISOString(), server_now: new Date().toISOString(),
  answers: [{ q_num: 1, user_answer: 'alpha' }], renderer_affinity: 'next',
  attempt_purpose: sittingId ? 'mock_delivery' : 'practice', mock_sitting_id: sittingId, ...(guarded ? { write_guarded: true } : {}),
});

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear(); sessionStorage.clear();
  sittingId = null; guarded = false; drill = false; submitOptions = []; reads = 0;
  playback.flush.current = async () => {};
  onSubmit = hang; onRead = async () => ({ attempt_id: 'att-1', status: 'in_progress' });
  onRenew = async () => ({ expires_in_seconds: 60 });
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  const read = async (path: string, _headers?: unknown, options?: Options) => {
    if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
    if (path.includes('/in-progress')) return { attempt: attempt() };
    if (path === '/api/listening/tests/attempts/att-1') { reads += 1; return onRead(options); }
    return paper();
  };
  Object.defineProperty(window, 'api', { configurable: true, value: {
    base: 'https://api.aver.test', get: vi.fn(read), getWith: vi.fn(read),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string, _body: unknown, _headers?: unknown, options?: Options) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) { if (guarded) return { lease_token: 'tok-1', expires_in_seconds: 3600 }; throw httpError(404); }
      if (path.endsWith('/write-lease/renew')) return onRenew(options);
      if (path.endsWith('/submit')) { submitOptions.push(options); return onSubmit(options); }
      return attempt();
    }),
    patchWith: vi.fn(async () => ({ attempt_id: 'att-1' })), putWith: vi.fn(async () => ({ ok: true })),
  } });
  showSealedAndReturn = vi.fn();
  Object.defineProperty(window, 'MockHook', { configurable: true, value: {
    attach: vi.fn(async () => {}), sectionElapsedSeconds: vi.fn(() => 0),
    isSealedResponse: (reply: any) => reply?.sealed === true, showSealedAndReturn,
  } });
});

afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__; delete (navigator as any).onLine;
  window.history.replaceState(null, '', '/');
});

/** One second at a time: effects (and the timers they start) only run between two `act` calls. */
async function wait(seconds: number) {
  for (let i = 0; i < seconds; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
}

async function open({ room = false, query = '' } = {}) {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: room ? ['listening'] : [] };
  window.history.replaceState(null, '', `/listening/test/session?id=lis-1${query}`);
  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByLabelText('Answer 1');
  await wait(1);
  goTo = vi.fn();
  vi.stubGlobal('location', { ...window.location, origin: window.location.origin, search: window.location.search, pathname: window.location.pathname, replace: goTo, assign: goTo });
}

async function submit(room = false) {
  fireEvent.click(screen.getAllByRole('button', { name: room ? 'Submit answers' : /^Submit/ })[0]);
  const dialog = await screen.findByRole(room ? 'alertdialog' : 'dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: room ? 'Submit answers' : /^Submit/ }));
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
}

describe('Listening submit that gets no reply (normal player)', () => {
  it('the server has it: the result opens after the deadline, one submit, the hung request cancelled', async () => {
    onRead = async () => ({ attempt_id: 'att-1', status: 'submitted' });
    await open();
    await submit();
    await wait(29);
    expect(goTo).not.toHaveBeenCalled();
    expect(submitOptions[0]?.signal?.aborted).toBe(false);
    await wait(2);
    expect(goTo.mock.calls).toEqual([[REVIEW]]);
    expect(submitOptions).toHaveLength(1);
    expect(submitOptions[0]?.signal?.aborted).toBe(true);
  });

  it('the server does not have it: the message and "Thử lại"', async () => {
    await open();
    await submit();
    await wait(31);
    expect(screen.getByText(FAILED)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect([submitOptions.length, reads]).toEqual([1, 1]);
  });

  it('a reply after 20 seconds is still the result, with nothing sent twice', async () => {
    onSubmit = () => after(20_000, result);
    await open();
    await submit();
    await wait(21);
    expect(screen.getByText('BƯỚC TIẾP THEO')).toBeTruthy();
    await wait(30);
    expect([submitOptions.length, reads]).toEqual([1, 0]);
  });

  it('the read-back hangs too: the message after 15 more seconds', async () => {
    onRead = hang;
    await open();
    await submit();
    await wait(31);
    expect(screen.queryByText(FAILED)).toBeNull();
    await wait(15);
    expect(screen.getByText(FAILED)).toBeTruthy();
  });

  it('a longer deadline in the transport (300 s, 60 s for a read) does not win over this one', async () => {
    const lateFailure = (ms: number) => () => after(ms, null).then(() => { throw httpError(408); });
    onSubmit = lateFailure(300_000); onRead = lateFailure(60_000);
    await open();
    await submit();
    await wait(46);
    expect(screen.getByText(FAILED)).toBeTruthy();
  });

  it('a sealed mock: sends the same submit once more and shows the receipt', async () => {
    sittingId = 'sit-1';
    onRead = async () => { throw httpError(403); };
    onSubmit = (options) => (submitOptions.length === 1 ? hang(options) : Promise.resolve({ received: true, sealed: true, sitting_id: 'sit-1' }));
    await open({ query: '&from=mock&sitting_id=sit-1' });
    // A paper of a mock exam plays its audio once, whatever its type: the headphone check comes first.
    fireEvent.click(screen.getByRole('button', { name: '▶ Play' }));
    await submit();
    await wait(31);
    expect(submitOptions).toHaveLength(2);
    expect(showSealedAndReturn.mock.calls).toEqual([['listening']]);
  });

  it('a playback log that hangs holds the submit back 5 seconds at most', async () => {
    drill = true;
    onSubmit = async () => result;
    await open();
    playback.flush.current = () => hang();
    await submit();
    await wait(4);
    expect(submitOptions).toHaveLength(0);
    await wait(2);
    expect(submitOptions).toHaveLength(1);
    expect(screen.getByText('BƯỚC TIẾP THEO')).toBeTruthy();
  });
});

describe('Listening submit that gets no reply (exam room)', () => {
  it('the server has it: the room reads the attempt back and opens the result, one submit', async () => {
    onRead = async () => ({ attempt_id: 'att-1', status: 'submitted' });
    await open({ room: true });
    await submit(true);
    await wait(29);
    expect(goTo).not.toHaveBeenCalled();
    await wait(5);
    expect(goTo.mock.calls).toEqual([[REVIEW]]);
    expect(submitOptions).toHaveLength(1);
    expect(submitOptions[0]?.signal?.aborted).toBe(true);
  });

  it('the server does not have it: after its own retries the room offers "Try again"', async () => {
    await open({ room: true });
    await submit(true);
    await wait(180);
    const sent = submitOptions.length;
    const again = screen.getByRole('button', { name: 'Try again' });
    onSubmit = async () => result;
    fireEvent.click(again);
    await wait(1);
    expect(submitOptions).toHaveLength(sent + 1);
    expect(screen.getByText('BƯỚC TIẾP THEO')).toBeTruthy();
  });

  it('a playback log that hangs holds the submit back 5 seconds at most', async () => {
    drill = true;
    onSubmit = async () => result;
    await open({ room: true });
    playback.flush.current = () => hang();
    await submit(true);
    await wait(4);
    expect(submitOptions).toHaveLength(0);
    await wait(2);
    expect(submitOptions).toHaveLength(1);
  });

  it('a lease renewal that hangs: submits after 5 seconds, and its late "closed" is not "another tab"', async () => {
    guarded = true;
    let answerRenewal: (error: unknown) => void = () => {};
    let renewal: Options | undefined;
    await open({ room: true });
    // The transport ignores the cancel, the worst case: the answer still arrives.
    onRenew = (options) => { renewal = options; return new Promise((_resolve, reject) => { answerRenewal = reject; }); };
    await submit(true);
    await wait(4);
    expect(submitOptions).toHaveLength(0);
    await wait(2);
    expect(submitOptions).toHaveLength(1);
    expect(renewal?.signal?.aborted).toBe(true);
    await act(async () => { answerRenewal(httpError(422)); await vi.advanceTimersByTimeAsync(100); });
    // Still waiting for the submit: the late answer must not end it as "another tab took the test".
    expect(screen.queryByText(OTHER_TAB)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use this tab' })).toBeNull();
  });
});
