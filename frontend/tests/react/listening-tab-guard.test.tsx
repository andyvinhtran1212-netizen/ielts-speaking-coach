import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { examRoomStrings } from '@/components/exam-room/strings';
import { EXAM_ROOM_STRINGS_EN } from '@/lib/exam-room/strings-en.mjs';
import { fakeBrowser } from '../fixtures/exam-room-fakes.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner1@aver.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

function makePaper(testType: 'practice' | 'full' = 'practice') {
  return {
    id: `lis-guard-${testType}`,
    title: testType === 'practice' ? 'Listening Practice Tab Guard' : 'Listening Full Test Tab Guard',
    test_type: testType,
    audio_url: 'https://fixture.test/listening-guard.mp3',
    audio_duration_seconds: 180,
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
}

type ServerState = {
  attemptId: string;
  startedAtMs: number;
  nowOffsetMs: number;
  writeGuarded: boolean;
  answers: Map<number, string>;
  patchCalls: Array<{ q_num: number; user_answer: string }>;
  submitCalls: number;
  failNextPatchStatus: number | null;
};

let server: ServerState;
let currentPaper: ReturnType<typeof makePaper>;
let api: Record<string, ReturnType<typeof vi.fn>>;
let playSpy: ReturnType<typeof vi.spyOn>;
let pauseSpy: ReturnType<typeof vi.spyOn>;
let browser: ReturnType<typeof fakeBrowser>;
let containers: HTMLDivElement[];

function buildAttemptPayload() {
  const serverNowIso = new Date(Date.now() + server.nowOffsetMs).toISOString();
  return {
    attempt_id: server.attemptId,
    started_at: new Date(server.startedAtMs).toISOString(),
    server_now: serverNowIso,
    answers: [...server.answers.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer })),
    renderer_affinity: 'next',
    attempt_purpose: 'practice',
    write_guarded: server.writeGuarded,
  };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  sessionStorage.clear();
  containers = [];

  browser = fakeBrowser();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: browser.locks,
  });

  class FakeBroadcastChannel {
    private inner: ReturnType<typeof browser.channelFactory>;
    onmessage: ((e: { data: unknown }) => void) | null = null;
    constructor() {
      this.inner = browser.channelFactory();
      this.inner.onmessage = (e: { data: unknown }) => {
        this.onmessage?.(e);
      };
    }
    postMessage(data: unknown) {
      this.inner.postMessage(data);
    }
    close() {
      this.inner.close();
    }
  }
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);

  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, 'paused', { configurable: true, value: true });
  });
  playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) {
    Object.defineProperty(this, 'paused', { configurable: true, value: false });
  });
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));

  currentPaper = makePaper('practice');
  server = {
    attemptId: 'att-guard-1',
    startedAtMs: Date.now(),
    nowOffsetMs: 0,
    writeGuarded: false,
    answers: new Map(),
    patchCalls: [],
    submitCalls: 0,
    failNextPatchStatus: null,
  };

  api = {
    base: 'https://api.aver.test',
    getWith: vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: server.attemptId, protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: buildAttemptPayload() };
      return { attempt_id: server.attemptId, status: 'in_progress' };
    }),
    get: vi.fn(async (path: string) => {
      if (path.includes('/in-progress')) return { attempt: buildAttemptPayload() };
      return currentPaper;
    }),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.includes('/write-lease')) {
        if (server.writeGuarded) return { lease_token: 'lease-tok-1', expires_in_seconds: 60 };
        throw Object.assign(new Error('Not found'), { status: 404 });
      }
      if (path.endsWith('/submit')) {
        server.submitCalls += 1;
        return {
          attempt_id: server.attemptId,
          score: server.answers.size,
          total: 2,
          band_estimate: 6.5,
          answers: [],
        };
      }
      return buildAttemptPayload();
    }),
    patchWith: vi.fn(async (_path: string, body: { q_num: number; user_answer: string }) => {
      server.patchCalls.push({ q_num: body.q_num, user_answer: body.user_answer });
      if (server.failNextPatchStatus != null) {
        const status = server.failNextPatchStatus;
        throw Object.assign(new Error(`HTTP ${status}`), { status });
      }
      if (body.user_answer) server.answers.set(body.q_num, body.user_answer);
      else server.answers.delete(body.q_num);
      return { attempt_id: server.attemptId, q_num: body.q_num, user_answer: body.user_answer };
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
  for (const div of containers) div.remove();
  containers = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (navigator as any).locks;
  delete (navigator as any).onLine;
  window.history.replaceState(null, '', '/');
});

async function flushMicrotasks(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
}

async function mountTab(examRoom = false, url = `/listening/test/session?id=${currentPaper.id}`) {
  (window as any).__AVER_RUNTIME_CONFIG__ = {
    environment: 'staging',
    examRoomSurfaces: examRoom ? ['listening'] : [],
  };
  window.history.replaceState(null, '', url);
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const rendered = render(<ListeningTestSession />, { container });
  const tab = within(container);
  fireEvent.click(await tab.findByRole('button', { name: 'Resume test' }));
  await tab.findByLabelText('Answer 1');
  await flushMicrotasks();
  // A second tab asks for the write right three times before it says "another tab".
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await flushMicrotasks();
  return { container, tab, unmount: rendered.unmount };
}

describe('LISTENING-TAB-GUARD-1 (D-282): single-writer tab guard outside ExamRoomShell', () => {
  it('reproduces Thanh tra case (A "alpha" -> B takes over & writes "beta" -> A tries "gamma"): A sends 0 PATCHes, server keeps "beta", A shows Notice, and takeover back reloads "beta"', async () => {
    const tabA = await mountTab(false);
    const inputA1 = tabA.tab.getByLabelText('Answer 1') as HTMLInputElement;
    expect(inputA1.disabled).toBe(false);
    expect(tabA.container.querySelector('[data-room-tab-notice]')).toBeNull();

    // 1. Tab A writes "alpha" and server acknowledges it.
    fireEvent.change(inputA1, { target: { value: 'alpha' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(server.answers.get(1)).toBe('alpha');
    expect(server.patchCalls).toEqual([{ q_num: 1, user_answer: 'alpha' }]);

    // 2. Tab B opens the same attempt: starts in read-only with Notice, locked inputs, no once-audio warning on practice.
    const tabB = await mountTab(false);
    const inputB1 = tabB.tab.getByLabelText('Answer 1') as HTMLInputElement;
    expect(inputB1.disabled).toBe(true);
    const noticeB = tabB.container.querySelector('[data-room-tab-notice="read-only"]');
    expect(noticeB).not.toBeNull();
    expect(noticeB?.textContent).toContain(EXAM_ROOM_STRINGS_EN.otherTab);
    expect(noticeB?.textContent).not.toContain(EXAM_ROOM_STRINGS_EN.otherTabOnceAudioWarning);

    // 3. Tab B selects "Use this tab", reloads "alpha", edits to "beta" -> server stores "beta"; Tab A turns read-only.
    fireEvent.click(tabB.tab.getByRole('button', { name: EXAM_ROOM_STRINGS_EN.useThisTab }));
    await flushMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    expect(tabA.container.querySelector('[data-room-tab-notice="read-only"]')).not.toBeNull();
    expect(inputA1.disabled).toBe(true);
    expect(inputB1.disabled).toBe(false);
    expect(inputB1.value).toBe('alpha');

    fireEvent.change(inputB1, { target: { value: 'beta' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(server.answers.get(1)).toBe('beta');

    // 4. Attempting to edit "gamma" on read-only Tab A sends ZERO PATCHes and server keeps "beta".
    const patchCountBeforeStaleEdit = server.patchCalls.length;
    fireEvent.change(inputA1, { target: { value: 'gamma' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(server.patchCalls.length).toBe(patchCountBeforeStaleEdit);
    expect(server.answers.get(1)).toBe('beta');

    // 5. Read-only Tab A cannot play audio and cannot submit.
    playSpy.mockClear();
    const playBtnA = tabA.tab.getByRole('button', { name: /Play/ });
    expect((playBtnA as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(playBtnA);
    await flushMicrotasks();
    expect(playSpy).not.toHaveBeenCalled();

    const submitBtnA = tabA.tab.getByRole('button', { name: 'Submit answers' }) as HTMLButtonElement;
    expect(submitBtnA.disabled).toBe(true);
    fireEvent.click(submitBtnA);
    await flushMicrotasks();
    expect(server.submitCalls).toBe(0);

    // 6. Tab A clicks "Use this tab": Tab B becomes read-only, Tab A reloads from server and shows "beta" before unlocking edits.
    fireEvent.click(tabA.tab.getByRole('button', { name: EXAM_ROOM_STRINGS_EN.useThisTab }));
    await flushMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    expect(tabB.container.querySelector('[data-room-tab-notice="read-only"]')).not.toBeNull();
    expect((tabB.tab.getByLabelText('Answer 1') as HTMLInputElement).disabled).toBe(true);
    expect(tabA.container.querySelector('[data-room-tab-notice]')).toBeNull();
    expect((tabA.tab.getByLabelText('Answer 1') as HTMLInputElement).disabled).toBe(false);
    expect((tabA.tab.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('beta');

    // 7. Writer Tab A can now submit cleanly.
    fireEvent.click(tabA.tab.getByRole('button', { name: 'Submit answers' }));
    const dialog = await tabA.tab.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers' }));
    await flushMicrotasks();
    expect(server.submitCalls).toBe(1);
  });

  it('refuses handover when writer has an unacknowledged failed save: writer keeps lock and requester enters stuck', async () => {
    const tabA = await mountTab(false);
    const tabB = await mountTab(false);

    // Next PATCH fails with a non-retriable 400 error so coordinator marks Q1 failed.
    server.failNextPatchStatus = 400;
    const inputA1 = tabA.tab.getByLabelText('Answer 1') as HTMLInputElement;
    fireEvent.change(inputA1, { target: { value: 'unsaved-draft' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });

    // Tab B requests takeover while Tab A's save is still failing.
    fireEvent.click(tabB.tab.getByRole('button', { name: EXAM_ROOM_STRINGS_EN.useThisTab }));
    await flushMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    // Tab A kept the write lock and informs the learner handover was refused.
    expect(inputA1.disabled).toBe(false);
    const writerNotice = tabA.container.querySelector('[data-room-tab-notice="writer"]');
    expect(writerNotice).not.toBeNull();
    expect(writerNotice?.textContent).toContain(examRoomStrings('test').shell.handoverRefused);

    // Tab B entered stuck (read-only, offers Reload).
    const stuckNotice = tabB.container.querySelector('[data-room-tab-notice="stuck"]');
    expect(stuckNotice).not.toBeNull();
    expect(stuckNotice?.textContent).toContain(EXAM_ROOM_STRINGS_EN.otherTabStuck);
    expect((tabB.tab.getByLabelText('Answer 1') as HTMLInputElement).disabled).toBe(true);
  });

  it('full-test once audio mode: warns read-only tab before takeover, blocks Play on read-only tab, pauses old writer, and syncs elapsed offset on new writer', async () => {
    currentPaper = makePaper('full');
    const tabA = await mountTab(false, '/listening/test/session?id=lis-guard-full');

    // Writer Tab A sees the full-test headphones dialog and starts once-only audio playback.
    const promptDialogA = tabA.tab.getByRole('dialog');
    fireEvent.click(within(promptDialogA).getByRole('button', { name: /Play/ }));
    await flushMicrotasks();
    expect(playSpy).toHaveBeenCalledTimes(1);

    // Tab B opens the same full-test attempt: immediately enters read-only without trapping behind the headphones dialog.
    const tabB = await mountTab(false, '/listening/test/session?id=lis-guard-full');
    expect(tabB.tab.queryByRole('dialog')).toBeNull();

    // Read-only Notice warns BEFORE clicking "Use this tab" about once-only elapsed audio jump.
    const noticeB = tabB.container.querySelector('[data-room-tab-notice="read-only"]');
    expect(noticeB).not.toBeNull();
    expect(noticeB?.textContent).toContain(EXAM_ROOM_STRINGS_EN.otherTab);
    expect(noticeB?.textContent).toContain(EXAM_ROOM_STRINGS_EN.otherTabOnceAudioWarning);

    // Clicking Play on read-only Tab B never plays audio.
    playSpy.mockClear();
    const playBtnB = tabB.tab.getByRole('button', { name: /Play/ }) as HTMLButtonElement;
    expect(playBtnB.disabled).toBe(true);
    fireEvent.click(playBtnB);
    await flushMicrotasks();
    expect(playSpy).not.toHaveBeenCalled();

    // Server clock advances +42s since attempt started; Tab B takes over.
    const audioB = tabB.container.querySelector('audio') as HTMLAudioElement;
    Object.defineProperty(audioB, 'duration', { configurable: true, value: 180 });
    server.nowOffsetMs = 42_000;
    pauseSpy.mockClear();

    fireEvent.click(tabB.tab.getByRole('button', { name: EXAM_ROOM_STRINGS_EN.useThisTab }));
    await flushMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    // Old writer Tab A paused its audio and turned read-only; new writer Tab B synced audio offset to 42s and unlocked inputs.
    expect(pauseSpy).toHaveBeenCalled();
    expect(tabA.container.querySelector('[data-room-tab-notice="read-only"]')).not.toBeNull();
    expect(tabB.container.querySelector('[data-room-tab-notice]')).toBeNull();
    expect((tabB.tab.getByLabelText('Answer 1') as HTMLInputElement).disabled).toBe(false);
    expect(Math.round(audioB.currentTime)).toBe(42);
  });

  it('transitions examRoom false -> true on the same tab without sticking and preserves examRoom behavior', async () => {
    // Start with examRoomSurfaces=[] (!examRoom) on prestart; starting a new attempt returns write_guarded=true,
    // flipping examRoom false -> true inside enterAttempt on the same tab.
    (window as any).__AVER_RUNTIME_CONFIG__ = {
      environment: 'staging',
      examRoomSurfaces: [],
    };
    window.history.replaceState(null, '', `/listening/test/session?id=${currentPaper.id}`);

    // Initial boot has no in-progress attempt (`writeGuarded = false`), then POST /attempts creates a guarded attempt.
    let created = false;
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('/in-progress')) {
        if (!created) return { attempt: null };
        return { attempt: buildAttemptPayload() };
      }
      return currentPaper;
    });
    api.postWith.mockImplementation(async (path: string) => {
      if (path.endsWith('/attempts')) {
        created = true;
        server.writeGuarded = true;
        return buildAttemptPayload();
      }
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.includes('/write-lease')) return { lease_token: 'lease-tok-1', expires_in_seconds: 60 };
      return buildAttemptPayload();
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    render(<ListeningTestSession />, { container });
    const tab = within(container);

    fireEvent.click(await tab.findByRole('button', { name: 'Start test' }));
    const input1 = (await tab.findByLabelText('Answer 1')) as HTMLInputElement;
    await flushMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    // Rendered inside ExamRoomShell (`[data-exam-room-listening]`) as writer, NOT stuck or read-only.
    expect(container.querySelector('[data-exam-room-listening]')).not.toBeNull();
    expect(container.textContent).not.toContain(EXAM_ROOM_STRINGS_EN.otherTab);
    expect(container.textContent).not.toContain(EXAM_ROOM_STRINGS_EN.otherTabStuck);
    expect(input1.disabled).toBe(false);
  });

  it('preserves examRoom=true behavior without mounting the non-room tab guard notice', async () => {
    const roomTabA = await mountTab(true);
    const roomTabB = await mountTab(true);

    // ExamRoomShell renders its own room surface (`[data-exam-room-listening]`), and non-room `.listening-next-tab-notice` is absent.
    expect(roomTabA.container.querySelector('[data-exam-room-listening]')).not.toBeNull();
    expect(roomTabA.container.querySelector('.listening-next-tab-notice')).toBeNull();
    expect(roomTabB.container.querySelector('[data-exam-room-listening]')).not.toBeNull();
    expect(roomTabB.container.querySelector('.listening-next-tab-notice')).toBeNull();
    expect(roomTabB.container.textContent).toContain(EXAM_ROOM_STRINGS_EN.otherTab);
  });

  it('flushes a pending debounced answer with keepalive on unmount before releasing the guard', async () => {
    const tabA = await mountTab(false);
    const inputA = tabA.tab.getByLabelText('Answer 1') as HTMLInputElement;
    fireEvent.change(inputA, { target: { value: 'departing-answer' } });
    // Unmount immediately before the debounce timer fires (simulating client-side navigation away).
    cleanup();
    await flushMicrotasks();

    // The pending answer must have been PATCHed to the server before the guard stopped.
    expect(server.answers.get(1)).toBe('departing-answer');
    const keepaliveCall = api.patchWith.mock.calls.find(
      (call: any[]) => call[1]?.q_num === 1 && call[1]?.user_answer === 'departing-answer' && call[3]?.keepalive === true,
    );
    expect(keepaliveCall).toBeDefined();
  });

  it('refuses handover while Tab A has an outstanding submit request so Tab B cannot become writer underneath it', async () => {
    const tabA = await mountTab(false);
    const tabB = await mountTab(false);

    let resolveSubmit!: (value: any) => void;
    const submitPromise = new Promise<any>((resolve) => { resolveSubmit = resolve; });
    const basePostWith = api.postWith.getMockImplementation();
    api.postWith.mockImplementation(async (path: string, body: any, headers: any) => {
      if (path.endsWith('/submit')) return submitPromise;
      return basePostWith ? basePostWith(path, body, headers) : {};
    });

    // Tab A opens submit confirmation and confirms submission (now awaiting delayed /submit POST).
    fireEvent.click(tabA.tab.getByRole('button', { name: 'Submit answers' }));
    const dialog = tabA.tab.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers' }));
    await flushMicrotasks();

    // While Tab A's submit is in flight, Tab B attempts to take over.
    fireEvent.click(tabB.tab.getByRole('button', { name: EXAM_ROOM_STRINGS_EN.useThisTab }));
    await flushMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    // Handover must be refused: Tab B stays read-only/stuck and cannot edit while Tab A submits.
    expect((tabB.tab.getByLabelText('Answer 1') as HTMLInputElement).disabled).toBe(true);
    expect(tabB.container.querySelector('[data-room-tab-notice="stuck"]')).not.toBeNull();

    // Finish Tab A submit cleanly.
    resolveSubmit({ attempt_id: server.attemptId, score: 1, total: 2, band_estimate: 6.5, answers: [] });
    await flushMicrotasks();
  });
});

describe('item 1255: Back, then Forward', () => {
  const LOCK = 'exam-room:listening:att-guard-1';
  const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const show = () => act(async () => { window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })); });
  const field = (room: { tab: ReturnType<typeof within> }) => room.tab.getByLabelText('Answer 1') as HTMLInputElement;

  it.each([['the current player', false], ['the new room', true]])('%s: a page kept by the browser comes back without its lock; it can be typed in again and unsaved text is kept', async (_name, room) => {
    const a = await mountTab(room as boolean);
    await later(300);
    fireEvent.change(field(a), { target: { value: 'alpha' } });
    await later(600);
    expect(server.answers.get(1)).toBe('alpha');
    server.failNextPatchStatus = 503;
    fireEvent.change(field(a), { target: { value: 'alpha beta' } });
    await later(600);
    const lateError = browser.locks.cancel(LOCK);
    server.failNextPatchStatus = null;
    let answer = () => {};
    const read = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation(async (path: string) => { if (path.includes('/in-progress')) await new Promise<void>((done) => { answer = done; }); return read(path); });
    await show();
    lateError();
    // A retry that comes due while the tab may not write must not count as saved.
    const sent = server.patchCalls.length;
    await later(4_000);
    expect(field(a).matches(':disabled')).toBe(true);
    expect(a.tab.queryByText(EXAM_ROOM_STRINGS_EN.otherTabStuck)).toBeNull();
    expect(server.patchCalls).toHaveLength(sent);
    await act(async () => { answer(); });
    await later(1_000);
    expect(field(a)).toMatchObject({ disabled: false, value: 'alpha beta' });
    expect(server.answers.get(1)).toBe('alpha beta');
    fireEvent.change(field(a), { target: { value: 'alpha beta c' } });
    await later(600);
    expect(server.answers.get(1)).toBe('alpha beta c');
  });

  it('an answer another tab changed meanwhile is not overwritten', async () => {
    const a = await mountTab(false);
    fireEvent.change(field(a), { target: { value: 'alpha' } });
    await later(600);
    server.failNextPatchStatus = 503;
    fireEvent.change(field(a), { target: { value: 'alpha beta' } });
    await later(600);
    server.failNextPatchStatus = null;
    const lateError = browser.locks.cancel(LOCK);
    server.answers.set(1, 'other');
    await show(); lateError();
    await later(5_000);
    expect(field(a)).toMatchObject({ disabled: false, value: 'other' });
    expect(server.answers.get(1)).toBe('other');
  });

  it('a browser without locks: the page that comes back reads the server before it can be typed in', async () => {
    delete (navigator as any).locks;
    const a = await mountTab(false);
    fireEvent.change(field(a), { target: { value: 'alpha' } });
    await later(600);
    server.answers.set(1, 'other');
    await show();
    await later(100);
    expect(field(a)).toMatchObject({ disabled: false, value: 'other' });
  });

  it('the answers cannot be read on return: says so, and Reload works once the network is back', async () => {
    const a = await mountTab(false);
    const read = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation(async () => { throw new TypeError('offline'); });
    const lateError = browser.locks.cancel(LOCK);
    await show(); lateError(); await later(100);
    expect(a.tab.getByText('Could not load your saved answers. Check your connection, then select Reload.')).toBeTruthy();
    expect(field(a).matches(':disabled')).toBe(true);
    api.getWith.mockImplementation(read);
    fireEvent.click(a.tab.getByRole('button', { name: 'Reload' }));
    await later(100);
    expect(field(a).matches(':disabled')).toBe(false);
  });

  it('left and entered again in the same page while the last save takes two seconds: waits, no notice, and shows that save', async () => {
    const a = await mountTab(false);
    fireEvent.change(field(a), { target: { value: 'alpha' } });
    await later(600);
    const save = api.patchWith.getMockImplementation()!;
    api.patchWith.mockImplementation(async (path: string, body: any) => { await new Promise((done) => { setTimeout(done, 2_000); }); return save(path, body); });
    fireEvent.change(field(a), { target: { value: 'alpha beta' } });
    a.unmount();
    const b = await mountTab(false);
    await later(500);
    expect(b.container.querySelector('[data-room-tab-notice]')).toBeNull();
    expect(field(b).matches(':disabled')).toBe(true);
    await later(2_500);
    expect(b.container.querySelector('[data-room-tab-notice]')).toBeNull();
    expect(field(b)).toMatchObject({ disabled: false, value: 'alpha beta' });
  });
});

describe('1122: answers the server could not take go up by themselves', () => {
  const type = (tab: ReturnType<typeof within>, q: number, value: string) => fireEvent.change(tab.getByLabelText(`Answer ${q}`), { target: { value } });
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const see = async (state: 'hidden' | 'visible') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(50); });
  };
  afterEach(() => { delete (document as any).visibilityState; });

  it.each([['room', true], ['old page', false]])('%s: the server is well again and nobody presses Retry', async (_name, examRoom) => {
    const { tab } = await mountTab(examRoom);
    server.failNextPatchStatus = 503;
    type(tab, 1, 'alpha'); type(tab, 2, 'beta');
    await pass(60_000);
    expect(server.answers.size).toBe(0);
    server.failNextPatchStatus = null;
    await pass(20_000);
    expect([...server.answers].sort()).toEqual([[1, 'alpha'], [2, 'beta']]);
  });

  it.each([['room', true], ['old page', false]])('%s: a hidden page sends the answer just typed at once, and only once', async (_name, examRoom) => {
    const { tab } = await mountTab(examRoom);
    type(tab, 1, 'alpha');
    await see('hidden');
    expect(server.patchCalls).toEqual([{ q_num: 1, user_answer: 'alpha' }]);
    expect(api.patchWith.mock.calls.at(-1)![3].keepalive).toBeFalsy();
    await see('visible');
    await pass(3000);
    expect(server.patchCalls).toHaveLength(1);
  });

  /** Another tab takes the right without asking (no Web Locks: a stale heartbeat). */
  const tokenKey = 'exam-room:writer:listening:att-guard-1';
  async function openWithToken(examRoom: boolean) {
    delete (navigator as any).locks;
    return mountTab(examRoom);
  }
  const otherTabWrites = () => { localStorage.setItem(tokenKey, JSON.stringify({ tabId: 'other', at: Date.now() })); };

  it('old page: a tab that lost the right sends nothing and does not call the answer saved; it goes up when the right is back', async () => {
    const { tab, container } = await openWithToken(false);
    server.failNextPatchStatus = 503;
    type(tab, 1, 'alpha');
    await pass(8000);
    otherTabWrites();
    server.failNextPatchStatus = null;
    server.patchCalls.length = 0;
    const beat = setInterval(otherTabWrites, 1000);
    await pass(40_000);
    await see('hidden'); await see('visible');
    expect(server.patchCalls).toEqual([]);
    expect(container.querySelector('.ft-unsaved-note')?.textContent).toMatch(/1/);
    clearInterval(beat);
    localStorage.removeItem(tokenKey);
    fireEvent.click(tab.getByRole('button', { name: EXAM_ROOM_STRINGS_EN.useThisTab }));
    await pass(1500);
    expect((tab.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('alpha');
    expect(server.answers.get(1)).toBe('alpha');
  });

  it('room: an unsaved answer waits while the right is away and goes up as soon as it is back', async () => {
    const { tab } = await openWithToken(true);
    server.failNextPatchStatus = 503;
    type(tab, 1, 'alpha');
    await pass(8000);
    otherTabWrites();
    const beat = setInterval(otherTabWrites, 500);
    await pass(3000);
    server.failNextPatchStatus = null;
    await pass(40_000);
    expect(server.answers.size).toBe(0);
    clearInterval(beat);
    localStorage.removeItem(tokenKey);
    fireEvent.click(tab.getByRole('button', { name: EXAM_ROOM_STRINGS_EN.useThisTab }));
    await pass(500); await pass(500);
    expect([...server.answers]).toEqual([[1, 'alpha']]);
  });

  it.each([['room', true], ['old page', false]])('%s: stops for every answer once one says the learner is signed out', async (_name, examRoom) => {
    const { tab } = await mountTab(examRoom);
    server.failNextPatchStatus = 503;
    type(tab, 1, 'alpha');
    await pass(8000);
    server.failNextPatchStatus = 401;
    type(tab, 2, 'beta');
    await pass(1000);
    server.patchCalls.length = 0;
    api.patchWith.mockClear();
    await pass(60_000);
    expect(api.patchWith).not.toHaveBeenCalled();
  });

  it('inside the mock test frame, which has no tab guard of its own: a hidden page sends nothing on the beat', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: [] };
    window.history.replaceState(null, '', `/listening/test/session?id=${currentPaper.id}&mock_embed=1`);
    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    render(<ListeningTestSession />, { container });
    const tab = within(container);
    const resume = tab.queryByRole('button', { name: 'Resume test' });
    if (resume) fireEvent.click(resume);
    await tab.findByLabelText('Answer 1');
    server.failNextPatchStatus = 503;
    type(tab, 1, 'alpha');
    await pass(8000);
    await see('hidden');
    await pass(8000);
    server.failNextPatchStatus = null;
    server.patchCalls.length = 0;
    await pass(60_000);
    expect(server.patchCalls).toEqual([]);
    await see('visible');
    expect(server.patchCalls).toEqual([{ q_num: 1, user_answer: 'alpha' }]);
  });

  it('old page: an answer the other tab changed meanwhile is not overwritten', async () => {
    const { tab, container } = await openWithToken(false);
    server.failNextPatchStatus = 503;
    type(tab, 1, 'alpha'); type(tab, 2, 'mine');
    await pass(8000);
    otherTabWrites();
    const beat = setInterval(otherTabWrites, 1000);
    await pass(3000);
    server.failNextPatchStatus = null;
    server.answers.set(1, 'theirs');
    clearInterval(beat);
    localStorage.removeItem(tokenKey);
    fireEvent.click(tab.getByRole('button', { name: EXAM_ROOM_STRINGS_EN.useThisTab }));
    await pass(1500);
    expect((tab.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('theirs');
    expect([...server.answers].sort()).toEqual([[1, 'theirs'], [2, 'mine']]);
    expect(container.querySelector('.ft-unsaved-note')).toBeNull();
  });
});
