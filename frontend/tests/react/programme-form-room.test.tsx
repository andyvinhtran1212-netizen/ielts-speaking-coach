// EXAMLISTENP-0069 T002: the exam-room branch of the Listening practice runner.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';
import { createProgrammeLocalCopyStore } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-room-store';
import { localCopyKey, planLocalCopyReplay, readLocalCopy, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import { writerTokenKey } from '@/lib/exam-room/tab-guard.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font' }));

const questions = [
  { q_num: 1, source_item_id: 'item-1', prompt: 'Mai rủ ai?', response_type: 'single_choice', options: { A: 'Cả hai', B: 'Ben' } },
  { q_num: 2, source_item_id: 'item-2', prompt: 'Mai rủ luyện gì?', response_type: 'single_choice', options: { A: 'Viết tên', B: 'Tiếng Anh' } },
];
const guidedItem = { q_num: 1, first_answer: 'A', state: 'checked', correct: true, expected: ['A'], rationale: 'Đúng.', reference_answers: [], required_facts: [], optional_facts: [], self_review_rationale: '', core_info: '', answer_sentence: '' };
const programmeTest = (replay = 'allowed') => ({ scoring_policy: 'report_only', title: 'Bài luyện 1', programme_id: 'general-listening-practice', listening_lesson_id: 'lesson-1', replay_policy: replay, audio_url: '/audio.wav', sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions } }] }] });
const copyScope = { surface: 'listening-practice', ownerKey: 'learner-1', attemptKey: 'attempt-1' };

type Api = { postWith: ReturnType<typeof vi.fn>; getWith: ReturnType<typeof vi.fn>; patchWith: ReturnType<typeof vi.fn> };
let api: Api;
let assign: ReturnType<typeof vi.fn>;

let server: { answers: Array<{ q_num: number; user_answer: string }> };

function setup({ answers = [] as Array<{ q_num: number; user_answer: string }>, replay = 'allowed', flag = true } = {}) {
  server = { answers };
  Object.assign(window, { __AVER_RUNTIME_CONFIG__: flag ? { environment: 'production', examRoomSurfaces: ['listening-practice'] } : { environment: 'production', examRoomSurfaces: [] } });
  api = {
    postWith: vi.fn(async (url: string) => {
      if (url.endsWith('/reveal')) return { attempt_id: 'attempt-1', items: [guidedItem] };
      if (url.endsWith('/submit')) return {};
      if (url.endsWith('/playback-started')) return { accepted: true };
      return { attempt_id: 'attempt-1', answers };
    }),
    getWith: vi.fn(async (url: string) => {
      if (url.endsWith('/guided-state')) return { attempt_id: 'attempt-1', items: [] };
      // FR-012: the read under the write lock; `server` is what the database holds now.
      if (url === '/api/listening/tests/attempts/attempt-1') return { attempt_id: 'attempt-1', status: 'in_progress', answers: server.answers };
      return programmeTest(replay);
    }),
    patchWith: vi.fn(async () => ({})),
  };
  Object.assign(window, { api });
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  localStorage.clear();
  vi.stubGlobal('crypto', { randomUUID: () => 'playback-claim' });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
  assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, assign, replace: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__;
});

/** The tab lock is taken right after the room mounts; answers wait for it. */
async function ready() {
  // Initial question render can pass RTL's 1s default on a busy machine (1336).
  await screen.findByText(questions[0].prompt, undefined, { timeout: 5_000 });
  await waitFor(() => expect(screen.getByRole('radio', { name: /Cả hai/ }).matches(':disabled')).toBe(false));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
}

const calls = (fn: ReturnType<typeof vi.fn>, suffix: string) => fn.mock.calls.filter(([url]) => String(url).endsWith(suffix));

describe('failed answers go again by themselves (545)', () => {
  const pick = (name: RegExp) => fireEvent.click(screen.getByRole('radio', { name }));
  const sent = () => api.patchWith.mock.calls.map(([, body]) => (body as { q_num: number }).q_num);
  const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const goOnline = () => act(async () => { window.dispatchEvent(new Event('online')); });
  let onLine: boolean;
  const drop = () => { onLine = false; api.patchWith.mockRejectedValue(new TypeError('Failed to fetch')); act(() => { window.dispatchEvent(new Event('offline')); }); };
  const back = () => { onLine = true; api.patchWith.mockResolvedValue({}); };

  async function open(flag = true) {
    setup({ flag });
    onLine = true;
    vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => onLine);
    const view = render(<ProgrammeFormRunner testId="t1" />);
    if (flag) await ready(); else await screen.findByText(questions[0].prompt, undefined, { timeout: 5_000 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    return view;
  }
  afterEach(() => { vi.useRealTimers(); });

  it('offline: waits without sending; the network returning sends each unsaved answer exactly once', async () => {
    await open();
    drop();
    pick(/Cả hai/);
    pick(/Tiếng Anh/);
    await settle();
    expect(sent()).toEqual([1, 2]);
    await settle(600000);
    expect(sent()).toEqual([1, 2]);
    back();
    await goOnline();
    await settle();
    expect(sent()).toEqual([1, 2, 1, 2]);
    expect(screen.getByText(/Đã lưu lúc/)).toBeTruthy();
    await goOnline();
    await settle(600000);
    expect(sent()).toHaveLength(4);
  });

  it('a flapping network does not stack sends while one is in flight', async () => {
    await open();
    drop();
    pick(/Cả hai/);
    await settle();
    let finish!: () => void;
    onLine = true;
    api.patchWith.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({}); }));
    await goOnline();
    await goOnline();
    await goOnline();
    expect(sent()).toEqual([1, 1]);
    await act(async () => { finish(); });
    await settle(600000);
    expect(sent()).toEqual([1, 1]);
    expect(screen.getByText(/Đã lưu lúc/)).toBeTruthy();
  });

  it('online but failing: re-saves between growing waits and stops asking once one gets through', async () => {
    await open();
    api.patchWith.mockRejectedValue(Object.assign(new Error('busy'), { status: 503 }));
    pick(/Cả hai/);
    await settle();
    await settle(2000);
    expect(sent()).toHaveLength(2);
    await settle(4999);
    expect(sent()).toHaveLength(2);
    api.patchWith.mockResolvedValue({});
    await settle(1);
    expect(sent()).toHaveLength(3);
    await settle(600000);
    expect(sent()).toHaveLength(3);
    expect(screen.getByText(/Đã lưu lúc/)).toBeTruthy();
  });

  it('out of tries: five re-saves, then only the button sends, and it starts a new round', async () => {
    await open();
    api.patchWith.mockRejectedValue(Object.assign(new Error('busy'), { status: 503 }));
    pick(/Cả hai/);
    await settle();
    expect(screen.getByText('Chưa lưu được, đang thử lại')).toBeTruthy();
    for (const wait of [2000, 5000, 15000, 30000, 60000]) await settle(wait);
    expect(sent()).toHaveLength(6);
    await settle(3600000);
    expect(sent()).toHaveLength(6);
    expect(screen.queryByText('Chưa lưu được, đang thử lại')).toBeNull();
    expect(screen.getByText('Chưa lưu được.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lưu lại' }));
    await settle();
    expect(sent()).toHaveLength(7);
    api.patchWith.mockResolvedValue({});
    await settle(2000);
    expect(sent()).toHaveLength(8);
    expect(screen.getByText(/Đã lưu lúc/)).toBeTruthy();
  });

  it('pressing the button while a re-save is waiting sends once and drops the waiting one', async () => {
    await open();
    api.patchWith.mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 503 }));
    pick(/Cả hai/);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lưu lại' }));
    await settle(600000);
    expect(sent()).toHaveLength(2);
    expect(screen.getByText(/Đã lưu lúc/)).toBeTruthy();
  });

  it('a refused answer (422) is not re-sent on a timer', async () => {
    await open();
    api.patchWith.mockRejectedValue(Object.assign(new Error('bad'), { status: 422 }));
    pick(/Cả hai/);
    await settle(600000);
    expect(sent()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Thử lưu lại' })).toBeTruthy();
  });

  it.each([409, 422, 401])('a busy server that then refuses for good (%i) stops the text from promising a re-save', async (status) => {
    await open();
    api.patchWith.mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 503 }));
    api.patchWith.mockRejectedValue(Object.assign(new Error('refused'), { status }));
    pick(/Cả hai/);
    await settle();
    expect(screen.getByText('Chưa lưu được, đang thử lại')).toBeTruthy();
    await settle(2000);
    expect(sent()).toHaveLength(2);
    expect(screen.queryByText('Chưa lưu được, đang thử lại')).toBeNull();
    expect(screen.getByText('Chưa lưu được.')).toBeTruthy();
    await settle(600000);
    expect(sent()).toHaveLength(2);
  });

  it('one answer refused for good, one failed for now: only the second goes again; the button sends the refused one', async () => {
    await open();
    let busy = true;
    api.patchWith.mockImplementation(async (_url: string, body: { q_num: number }) => {
      if (body.q_num === 1) throw Object.assign(new Error('bad'), { status: 422 });
      if (busy) throw Object.assign(new Error('busy'), { status: 503 });
      return {};
    });
    pick(/Cả hai/);
    pick(/Tiếng Anh/);
    await settle();
    expect(sent()).toEqual([1, 2]);
    await settle(2000);
    expect(sent()).toEqual([1, 2, 2]);
    busy = false;
    await settle(600000);
    expect(sent()).toEqual([1, 2, 2, 2]);
    expect(screen.queryByText('Chưa lưu được, đang thử lại')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lưu lại' }));
    await settle(600000);
    expect(sent()).toEqual([1, 2, 2, 2, 1]);
  });

  it.each([true, false])('the network returning does not re-send a refused answer, a changed one still goes (room: %s)', async (room) => {
    await open(room);
    api.patchWith.mockRejectedValue(Object.assign(new Error('bad'), { status: 422 }));
    pick(/Cả hai/);
    await settle();
    await goOnline();
    await settle(600000);
    expect(sent()).toEqual([1]);
    api.patchWith.mockRejectedValue(new TypeError('Failed to fetch'));
    pick(/Ben/);
    await settle();
    expect(sent()).toEqual([1, 1]);
    api.patchWith.mockResolvedValue({});
    await goOnline();
    await settle();
    expect(sent()).toEqual([1, 1, 1]);
  });

  it('signed out: neither the timer nor the network returning sends', async () => {
    await open();
    api.patchWith.mockRejectedValue(Object.assign(new Error('401'), { status: 401 }));
    pick(/Cả hai/);
    await settle(600000);
    await goOnline();
    await settle(600000);
    expect(sent()).toHaveLength(1);
  });

  it('leaving the page removes the listener and the waiting re-save', async () => {
    const view = await open();
    api.patchWith.mockRejectedValue(Object.assign(new Error('busy'), { status: 503 }));
    pick(/Cả hai/);
    await settle();
    view.unmount();
    await goOnline();
    await settle(600000);
    expect(sent()).toHaveLength(1);
  });

  it('page without the room: the network returning re-saves once; no timer, same words', async () => {
    await open(false);
    drop();
    pick(/Cả hai/);
    await settle();
    expect(screen.getByText('Có câu chưa lưu được — hãy thử lại')).toBeTruthy();
    back();
    await settle(600000);
    expect(sent()).toHaveLength(1);
    await goOnline();
    await goOnline();
    await settle();
    expect(sent()).toEqual([1, 1]);
    expect(screen.getByText('Đã lưu')).toBeTruthy();
  });

  it('page without the room: after a submit stopped by a lost connection, the return saves the unsaved answer and says so', async () => {
    await open(false);
    pick(/Cả hai/);
    await settle();
    drop();
    pick(/Tiếng Anh/);
    await settle();
    fireEvent.click(document.querySelector('footer.programme-submit button') as HTMLButtonElement);
    await settle();
    expect(calls(api.postWith, '/submit')).toHaveLength(0);
    back();
    await goOnline();
    await settle();
    expect(screen.getByText('Đã lưu')).toBeTruthy();
    // Answer 1 was confirmed before the connection dropped, so only answer 2 goes (654).
    expect(sent()).toEqual([1, 2, 2, 2]);
    expect(calls(api.postWith, '/submit')).toHaveLength(0);
  });

  it('while a submit is running the network returning sends nothing', async () => {
    await open(false);
    drop();
    pick(/Cả hai/);
    await settle();
    let finish!: () => void;
    onLine = true;
    api.patchWith.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({}); }));
    fireEvent.click(document.querySelector('footer.programme-submit button') as HTMLButtonElement);
    await settle();
    await goOnline();
    expect(sent()).toEqual([1, 1]);
    await act(async () => { finish(); });
    await settle();
    expect(calls(api.postWith, '/submit')).toHaveLength(1);
    await goOnline();
    await settle(600000);
    expect(sent()).toEqual([1, 1]);
  });
});

describe('page without the room: a submit sends only what the server has not confirmed (654)', () => {
  type Patch = { q_num: number; user_answer: string };
  const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const goOnline = () => act(async () => { window.dispatchEvent(new Event('online')); });
  const sentFrom = (view: { api: Api }) => view.api.patchWith.mock.calls.map(([, body]) => [(body as Patch).q_num, (body as Patch).user_answer]);
  const written = [1, 2, 3].map((q_num) => ({ q_num, source_item_id: `item-${q_num}`, prompt: `Câu hỏi ${q_num}`, response_type: 'short_answer', options: {} }));

  /** What the database holds; every open tab reads and writes the same one. */
  let db: Map<number, string>;
  const land = ({ q_num, user_answer }: Patch) => { db.set(q_num, user_answer); return {}; };

  async function openTab() {
    setup({ flag: false, answers: [...db].map(([q_num, user_answer]) => ({ q_num, user_answer })) });
    const own = api;
    own.getWith.mockImplementation(async (url: string) => (url.endsWith('/guided-state') ? { attempt_id: 'attempt-1', items: [] }
      : url === '/api/listening/tests/attempts/attempt-1' ? { attempt_id: 'attempt-1', status: 'in_progress', answers: [] }
        : { ...programmeTest(), sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions: written } }] }] }));
    own.patchWith.mockImplementation(async (_url: string, body: Patch) => land(body));
    const { container } = render(<ProgrammeFormRunner testId="t1" />);
    await within(container).findByText('Câu hỏi 1');
    const boxes = () => within(container).getAllByRole('textbox') as HTMLInputElement[];
    return {
      api: own,
      use: () => { Object.assign(window, { api: own }); },
      box: (qNum: number) => boxes()[qNum - 1],
      type: (qNum: number, value: string) => fireEvent.change(boxes()[qNum - 1], { target: { value } }),
      submit: () => fireEvent.click(container.querySelector('footer.programme-submit button') as HTMLButtonElement),
      submitted: () => calls(own.postWith, '/submit').length,
    };
  }
  const fake = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  beforeEach(() => { db = new Map([[1, 'nine'], [2, 'Monday']]); });
  afterEach(() => { vi.useRealTimers(); });

  it('a tab opened earlier keeps the newer answer saved from another tab', async () => {
    const older = await openTab();
    const newer = await openTab();
    fake();
    newer.type(2, 'Tuesday');
    await settle(700);
    expect(db.get(2)).toBe('Tuesday');
    older.use();
    older.type(3, 'library');
    older.submit();
    await settle();
    expect(older.submitted()).toBe(1);
    expect(Object.fromEntries(db)).toEqual({ 1: 'nine', 2: 'Tuesday', 3: 'library' });
    expect(sentFrom(older)).toEqual([[3, 'library']]);
  });

  it('everything confirmed: no answer goes again and the submit still does', async () => {
    const tab = await openTab();
    fake();
    tab.type(3, 'library');
    await settle(700);
    tab.submit();
    await settle();
    expect(sentFrom(tab)).toEqual([[3, 'library']]);
    expect(tab.submitted()).toBe(1);
  });

  it('a cleared answer is sent as empty', async () => {
    const tab = await openTab();
    fake();
    tab.type(1, '');
    tab.submit();
    await settle();
    expect(sentFrom(tab)).toEqual([[1, '']]);
    expect(db.get(1)).toBe('');
  });

  it('changed and changed back while the first change is still on its way: the last one wins', async () => {
    const tab = await openTab();
    fake();
    let arrive!: () => void;
    tab.api.patchWith.mockImplementationOnce((_url: string, body: Patch) => new Promise((resolve) => { arrive = () => resolve(land(body)); }));
    tab.type(2, 'Tuesday');
    await settle(700);
    tab.type(2, 'Monday');
    tab.submit();
    await settle();
    expect(tab.submitted()).toBe(0);
    await act(async () => { arrive(); });
    await settle();
    expect(db.get(2)).toBe('Monday');
    expect(tab.submitted()).toBe(1);
  });

  it('one save on its way and the next already waiting when the submit is pressed: the last one wins', async () => {
    const tab = await openTab();
    fake();
    let arrive!: () => void;
    tab.api.patchWith.mockImplementationOnce((_url: string, body: Patch) => new Promise((resolve) => { arrive = () => resolve(land(body)); }));
    tab.type(2, 'Tuesday');
    await settle(700);
    tab.type(2, 'Monday');
    await settle(700);
    tab.submit();
    await act(async () => { arrive(); });
    await settle();
    expect(db.get(2)).toBe('Monday');
    expect(tab.submitted()).toBe(1);
  });

  it('a save that landed but lost its reply does not outlive the answer changed back', async () => {
    const tab = await openTab();
    fake();
    tab.api.patchWith.mockImplementationOnce(async (_url: string, body: Patch) => { land(body); throw new TypeError('Failed to fetch'); });
    tab.type(2, 'Tuesday');
    await settle(700);
    expect(db.get(2)).toBe('Tuesday');
    tab.type(2, 'Monday');
    tab.submit();
    await settle();
    expect(db.get(2)).toBe('Monday');
  });

  it('a save without a reply that lands after the next one is still covered by the submit', async () => {
    const tab = await openTab();
    fake();
    let late!: Patch;
    tab.api.patchWith.mockImplementationOnce(async (_url: string, body: Patch) => { late = body; throw new TypeError('Failed to fetch'); });
    tab.type(2, 'Tuesday');
    await settle(700);
    tab.type(2, 'Monday');
    await settle(700);
    land(late);
    expect(db.get(2)).toBe('Tuesday');
    tab.submit();
    await settle();
    expect(db.get(2)).toBe('Monday');
  });

  it('a failed answer goes again with the submit', async () => {
    const tab = await openTab();
    fake();
    tab.api.patchWith.mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 503 }));
    tab.type(3, 'library');
    await settle(700);
    expect(db.has(3)).toBe(false);
    tab.submit();
    await settle();
    expect(db.get(3)).toBe('library');
    expect(tab.submitted()).toBe(1);
  });

  it('a submit stopped by a lost connection: the return sends the unsaved answer and leaves the untouched ones', async () => {
    const older = await openTab();
    const newer = await openTab();
    fake();
    newer.type(2, 'Tuesday');
    await settle(700);
    older.use();
    older.type(3, 'library');
    older.api.patchWith.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    older.submit();
    await settle();
    expect(older.submitted()).toBe(0);
    await goOnline();
    await settle();
    expect(sentFrom(older)).toEqual([[3, 'library'], [3, 'library']]);
    expect(Object.fromEntries(db)).toEqual({ 1: 'nine', 2: 'Tuesday', 3: 'library' });
  });

  it('"Đối chiếu" saving a failed answer does not leave the page saying it is unsaved', async () => {
    const tab = await openTab();
    fake();
    tab.api.patchWith.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    tab.type(1, 'ten');
    await settle(700);
    expect(screen.getByText('Có câu chưa lưu được — hãy thử lại')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /[Đđ]ối chiếu/ })[0]);
    await settle();
    await goOnline();
    await settle();
    expect(db.get(1)).toBe('ten');
    expect(screen.getByText(/^Đã lưu/)).toBeTruthy();
  });
});

describe('flag off (FR-001)', () => {
  it('keeps the current runner: native audio controls, own footer, no exam room', async () => {
    setup({ flag: false });
    const { container } = render(<ProgrammeFormRunner testId="t1" />);
    await screen.findByText(questions[0].prompt);
    expect(container.querySelector('[data-exam-room]')).toBeNull();
    expect(container.querySelector('audio[controls]')).toBeTruthy();
    expect(container.querySelector('footer.programme-submit')).toBeTruthy();
    // 1126: writes on this page reject a 401 instead of resolving to null.
    expect(api.postWith.mock.calls[0][3]).toEqual({ signal: expect.any(AbortSignal), rejectUnauthorized: true });
  });
});

describe('flag on', () => {
  it('renders the exam room with the same requests, and every call passes noRedirect (FR-001, FR-010, FR-014)', async () => {
    setup();
    const { container } = render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    const room = container.querySelector('[data-exam-room]');
    expect(room?.getAttribute('data-surface')).toBe('listening-practice');
    expect(container.querySelector('audio[controls]')).toBeNull();
    expect(container.querySelector('footer.programme-submit')).toBeNull();
    expect(api.postWith.mock.calls[0][0]).toBe('/api/listening/tests/t1/attempts?standalone=true');
    // FR-001: taking the lock right after opening sends no second resume request.
    expect(calls(api.postWith, '/attempts?standalone=true')).toHaveLength(1);
    for (const [, , , opts] of [...api.postWith.mock.calls, ...api.getWith.mock.calls.map(([u, h, o]) => [u, undefined, h, o])]) {
      expect(opts).toMatchObject({ noRedirect: true });
    }
    fireEvent.click(screen.getByRole('radio', { name: /Cả hai/ }));
    await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
    expect(api.patchWith.mock.calls[0][3]).toMatchObject({ noRedirect: true });
  });

  it('submit box lists blank questions; Esc sends nothing; confirm runs the existing submit once (FR-002, FR-004)', async () => {
    setup();
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Cả hai/ }));
    await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Hoàn thành và xem lại' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn thành và xem lại' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Nộp bài khi còn 1 câu chưa trả lời?')).toBeTruthy();
    expect(within(dialog).getByText(/Câu 2/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Quay lại làm tiếp' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(calls(api.postWith, '/submit')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn thành và xem lại' }));
    const again = await screen.findByRole('alertdialog');
    const confirm = within(again).getByRole('button', { name: 'Hoàn thành và xem lại' });
    await act(async () => { fireEvent.click(confirm); });
    await waitFor(() => expect(calls(api.postWith, '/submit')).toHaveLength(1));
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it('FR-002: Esc closes the box without submitting and focus returns to the submit button', async () => {
    setup({ answers: [{ q_num: 1, user_answer: 'A' }, { q_num: 2, user_answer: 'B' }] });
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    const open = screen.getByRole('button', { name: 'Hoàn thành và xem lại' });
    open.focus();
    fireEvent.click(open);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Nộp bài?')).toBeTruthy();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(calls(api.postWith, '/submit')).toHaveLength(0);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Hoàn thành và xem lại' })));
  });

  it('a failed submit keeps the box open and does not navigate (FR-004)', async () => {
    setup({ answers: [{ q_num: 1, user_answer: 'A' }, { q_num: 2, user_answer: 'B' }] });
    api.postWith.mockImplementation(async (url: string) => {
      if (url.endsWith('/submit')) throw Object.assign(new Error('boom'), { status: 500 });
      return { attempt_id: 'attempt-1', answers: [{ q_num: 1, user_answer: 'A' }, { q_num: 2, user_answer: 'B' }] };
    });
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn thành và xem lại' }));
    const dialog = await screen.findByRole('alertdialog');
    // FR-002: with nothing blank, the shell's plain title and stay button.
    expect(within(dialog).getByText('Nộp bài?')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Quay lại làm tiếp' })).toBeTruthy();
    const confirm = within(dialog).getByRole('button', { name: 'Hoàn thành và xem lại' });
    await act(async () => { fireEvent.click(confirm); });
    await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('alert')).toBeTruthy());
    expect(assign).not.toHaveBeenCalled();
  });

  it('a confirm during a check waits for it instead of being swallowed (FR-003)', async () => {
    setup({ answers: [{ q_num: 1, user_answer: 'A' }, { q_num: 2, user_answer: 'B' }] });
    let finishReveal!: () => void;
    api.getWith.mockImplementation(async (url: string) => (url.endsWith('/guided-state') ? { attempt_id: 'attempt-1', items: [] } : programmeTest()));
    api.postWith.mockImplementation(async (url: string) => {
      if (url.endsWith('/reveal')) { await new Promise<void>((resolve) => { finishReveal = resolve; }); return { attempt_id: 'attempt-1', items: [guidedItem] }; }
      if (url.endsWith('/submit')) return {};
      return { attempt_id: 'attempt-1', answers: [{ q_num: 1, user_answer: 'A' }, { q_num: 2, user_answer: 'B' }] };
    });
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    fireEvent.click(screen.getAllByRole('button', { name: 'Đối chiếu câu này' })[0]);
    await waitFor(() => expect(calls(api.postWith, '/reveal')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn thành và xem lại' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/Đang đối chiếu, chờ một chút/)).toBeTruthy();
    const confirm = within(dialog).getByRole('button', { name: 'Hoàn thành và xem lại' });
    await act(async () => { fireEvent.click(confirm); });
    expect(calls(api.postWith, '/submit')).toHaveLength(0);
    await act(async () => { finishReveal(); });
    await waitFor(() => expect(calls(api.postWith, '/submit')).toHaveLength(1));
  });

  it('Scenario 7: a legacy answer that differs is asked about, with no PATCH before the choice (FR-009)', async () => {
    setup({ answers: [{ q_num: 1, user_answer: 'A' }] });
    localStorage.setItem('listening-programme-draft:attempt-1', JSON.stringify({ 1: 'B', 2: '' }));
    render(<ProgrammeFormRunner testId="t1" />);
    await screen.findByText(/Câu 1: trên máy này là “B”, đã lưu là “A”/);
    await ready();
    expect(api.patchWith).not.toHaveBeenCalled();
    expect(localStorage.getItem('listening-programme-draft:attempt-1')).toBeNull();
    const copy = readLocalCopy(localStorage, copyScope);
    expect(Object.prototype.hasOwnProperty.call(copy?.answers['1'] ?? {}, 'baseValue')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Dùng câu trên máy này' }));
    await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
    expect(api.patchWith.mock.calls[0].slice(0, 2)).toEqual(['/api/listening/tests/attempts/attempt-1/answers', { q_num: 1, user_answer: 'B' }]);
    await waitFor(() => expect(readLocalCopy(localStorage, copyScope)).toBeNull());
  });

  it('"Keep saved" drops the device value and sends nothing (FR-009)', async () => {
    setup({ answers: [{ q_num: 1, user_answer: 'A' }] });
    localStorage.setItem('listening-programme-draft:attempt-1', JSON.stringify({ 1: 'B' }));
    render(<ProgrammeFormRunner testId="t1" />);
    await screen.findByText(/Câu 1: trên máy này là “B”/);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Giữ câu đã lưu' }));
    expect(screen.queryByText(/trên máy này là/)).toBeNull();
    expect(api.patchWith).not.toHaveBeenCalled();
    expect(readLocalCopy(localStorage, copyScope)).toBeNull();
    expect((screen.getByRole('radio', { name: /Cả hai/ }) as HTMLInputElement).checked).toBe(true);
  });

  it('room switched off while an answer was unsent: the old page shows it, sends it and submits it', async () => {
    setup({ flag: false, answers: [] });
    writeLocalCopy(localStorage, { ...copyScope, expiresAt: Date.now() + 60_000, answers: { 1: { value: 'A', baseValue: null } } });
    render(<ProgrammeFormRunner testId="t1" />);
    await waitFor(() => expect((screen.getAllByRole('radio')[0] as HTMLInputElement).checked).toBe(true));
    await waitFor(() => expect(api.patchWith.mock.calls.map(([, body]) => body)).toEqual([{ q_num: 1, user_answer: 'A' }]));
    await waitFor(() => expect(readLocalCopy(localStorage, copyScope)).toBeNull());
  });

  it('room switched off: an answer changed elsewhere since is not overwritten, and one typed on the old page wins', async () => {
    setup({ flag: false, answers: [{ q_num: 2, user_answer: 'B' }] });
    writeLocalCopy(localStorage, { ...copyScope, expiresAt: Date.now() + 60_000, answers: { 1: { value: 'A', baseValue: null }, 2: { value: 'A', baseValue: null } } });
    localStorage.setItem('listening-programme-draft:attempt-1', JSON.stringify({ 1: 'B' }));
    render(<ProgrammeFormRunner testId="t1" />);
    await waitFor(() => expect(api.patchWith.mock.calls.map(([, body]) => body)).toEqual([{ q_num: 1, user_answer: 'B' }]));
  });

  it('switched on, back, and on again with both saves lost: the room copy is sent, the other answer is asked about, neither is dropped (FR-009)', async () => {
    const LEGACY = 'listening-programme-draft:attempt-1';
    setup({ answers: [] });
    writeLocalCopy(localStorage, { ...copyScope, expiresAt: Date.now() + 60_000, answers: { 1: { value: 'A', baseValue: null } } });
    localStorage.setItem(LEGACY, JSON.stringify({ 1: 'B' }));
    render(<ProgrammeFormRunner testId="t1" />);
    await screen.findByText(/Câu 1: trên máy này là “B”, đã lưu là “A”/);
    await ready();
    await waitFor(() => expect(api.patchWith.mock.calls.map(([, body]) => body)).toEqual([{ q_num: 1, user_answer: 'A' }]));
    expect(localStorage.getItem(LEGACY)).toBe(JSON.stringify({ 1: 'B' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dùng câu trên máy này' }));
    await waitFor(() => expect(api.patchWith.mock.calls.at(-1)?.[1]).toEqual({ q_num: 1, user_answer: 'B' }));
    expect(localStorage.getItem(LEGACY)).toBeNull();
    await waitFor(() => expect(readLocalCopy(localStorage, copyScope)).toBeNull());
  });

  it('the old page went back to the saved answer while the room copy waited: that answer is offered, not dropped (FR-009)', async () => {
    const LEGACY = 'listening-programme-draft:attempt-1';
    setup({ answers: [{ q_num: 1, user_answer: 'A' }] });
    writeLocalCopy(localStorage, { ...copyScope, expiresAt: Date.now() + 60_000, answers: { 1: { value: 'B', baseValue: 'A' } } });
    localStorage.setItem(LEGACY, JSON.stringify({ 1: 'A' }));
    render(<ProgrammeFormRunner testId="t1" />);
    await screen.findByText(/Câu 1: trên máy này là “A”, đã lưu là “B”/);
    await ready();
    expect(localStorage.getItem(LEGACY)).toBe(JSON.stringify({ 1: 'A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dùng câu trên máy này' }));
    await waitFor(() => expect(api.patchWith.mock.calls.at(-1)?.[1]).toEqual({ q_num: 1, user_answer: 'A' }));
    expect(localStorage.getItem(LEGACY)).toBeNull();
    await waitFor(() => expect(readLocalCopy(localStorage, copyScope)).toBeNull());
  });

  it('three different answers: the server one stays, both device answers are offered, and the submit sends none of them unasked (FR-009)', async () => {
    const LEGACY = 'listening-programme-draft:attempt-1';
    setup({ answers: [{ q_num: 1, user_answer: 'C' }] });
    // No base: a copy made by an earlier move of the old draft.
    localStorage.setItem(localCopyKey(copyScope), JSON.stringify({ v: 1, ...copyScope, savedAt: Date.now(), expiresAt: Date.now() + 60_000, answers: { 1: { value: 'A' } } }));
    localStorage.setItem(LEGACY, JSON.stringify({ 1: 'B' }));
    render(<ProgrammeFormRunner testId="t1" />);
    await screen.findByText(/Câu 1: trên máy này là “A”, đã lưu là “C”/);
    await screen.findByText(/Câu 1: trên máy này là “B”, đã lưu là “C”/);
    await ready();
    // Refusing one answer leaves the other on offer.
    fireEvent.click(within(screen.getByText(/trên máy này là “A”/)).getByRole('button', { name: 'Giữ câu đã lưu' }));
    expect(screen.queryByText(/trên máy này là “A”/)).toBeNull();
    expect(screen.getByText(/trên máy này là “B”, đã lưu là “C”/)).toBeTruthy();
    expect(localStorage.getItem(LEGACY)).toBe(JSON.stringify({ 1: 'B' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn thành và xem lại' }));
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Hoàn thành và xem lại' })); });
    await waitFor(() => expect(calls(api.postWith, '/submit')).toHaveLength(1));
    expect(api.patchWith.mock.calls.map(([, body]) => body.user_answer).filter((value: string) => value !== 'C')).toEqual([]);
  });

  it.each([
    ['was already there when the page opened', true],
    ['arrives between the two reads', false],
  ])('a newer server answer that %s is not overwritten, and the old page answer is offered against it (FR-009)', async (_name, atLoad) => {
    const LEGACY = 'listening-programme-draft:attempt-1';
    const server = [{ q_num: 1, user_answer: 'C' }];
    setup({ answers: atLoad ? server : [{ q_num: 1, user_answer: 'D' }] });
    const get = api.getWith.getMockImplementation()!;
    api.getWith.mockImplementation(async (url: string, ...rest: unknown[]) => (
      url.endsWith('/attempts/attempt-1') ? { attempt_id: 'attempt-1', answers: server } : get(url, ...rest)));
    writeLocalCopy(localStorage, { ...copyScope, expiresAt: Date.now() + 60_000, answers: { 1: { value: 'A', baseValue: 'D' } } });
    localStorage.setItem(LEGACY, JSON.stringify({ 1: 'B' }));
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    await screen.findByText(/Câu 1: trên máy này là “B”, đã lưu là “C”/);
    expect(api.patchWith).not.toHaveBeenCalled();
    expect(localStorage.getItem(LEGACY)).toBe(JSON.stringify({ 1: 'B' }));
  });

  it('a newer answer chosen in the room retires the old page answer: switching the room off does not bring it back (Codex P2 #3746)', async () => {
    const LEGACY = 'listening-programme-draft:attempt-1';
    setup({ answers: [{ q_num: 1, user_answer: 'C' }] });
    localStorage.setItem(localCopyKey(copyScope), JSON.stringify({ v: 1, ...copyScope, savedAt: Date.now(), expiresAt: Date.now() + 60_000, answers: { 1: { value: 'C', baseValue: 'C' } } }));
    localStorage.setItem(LEGACY, JSON.stringify({ 1: 'B' }));
    const room = render(<ProgrammeFormRunner testId="t1" />);
    await screen.findByText(/Câu 1: trên máy này là “B”, đã lưu là “C”/);
    await ready();
    expect(localStorage.getItem(LEGACY)).toBe(JSON.stringify({ 1: 'B' }));
    fireEvent.click(screen.getAllByRole('radio')[0]);
    await waitFor(() => expect(api.patchWith.mock.calls.at(-1)?.[1]).toEqual({ q_num: 1, user_answer: 'A' }));
    expect(localStorage.getItem(LEGACY)).toBeNull();
    await waitFor(() => expect(screen.queryByText(/trên máy này là/)).toBeNull());
    room.unmount();
    setup({ flag: false, answers: [{ q_num: 1, user_answer: 'A' }] });
    api.patchWith.mockClear();
    render(<ProgrammeFormRunner testId="t1" />);
    await waitFor(() => expect((screen.getAllByRole('radio')[0] as HTMLInputElement).checked).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(api.patchWith).not.toHaveBeenCalled();
  });

  it('old page still open in another tab: its save does not drop an answer the room added meanwhile (Codex P2 #3746)', async () => {
    let finish = () => {};
    setup({ flag: false, answers: [] });
    api.patchWith.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({}); }));
    const roomCopy = (value: string) => writeLocalCopy(localStorage, { ...copyScope, expiresAt: Date.now() + 60_000, answers: { 1: { value, baseValue: null } } });
    roomCopy('A');
    render(<ProgrammeFormRunner testId="t1" />);
    await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
    roomCopy('B');
    await act(async () => { finish(); });
    expect(readLocalCopy(localStorage, copyScope)?.answers['1']).toMatchObject({ value: 'B', baseValue: 'A' });
    // The room tab closed before saving B: reopening with A on the server still sends B.
    cleanup();
    setup({ flag: false, answers: [{ q_num: 1, user_answer: 'A' }] });
    render(<ProgrammeFormRunner testId="t1" />);
    await waitFor(() => expect(api.patchWith.mock.calls.at(-1)?.[1]).toEqual({ q_num: 1, user_answer: 'B' }));
  });

  it('old page: a retried save does not take away an answer the room added after the first try', async () => {
    setup({ flag: false, answers: [] });
    api.patchWith.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<ProgrammeFormRunner testId="t1" />);
    fireEvent.click((await screen.findAllByRole('radio'))[0]);
    await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
    writeLocalCopy(localStorage, { ...copyScope, expiresAt: Date.now() + 60_000, answers: { 1: { value: 'B', baseValue: null } } });
    api.patchWith.mockResolvedValue({});
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(readLocalCopy(localStorage, copyScope)?.answers['1']).toMatchObject({ value: 'B', baseValue: 'A' });
  });

  it('room: its save does not drop an answer an old page tab added meanwhile', async () => {
    const LEGACY = 'listening-programme-draft:attempt-1';
    let finish = () => {};
    setup({ answers: [] });
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    api.patchWith.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({}); }));
    fireEvent.click(screen.getAllByRole('radio')[0]);
    await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
    localStorage.setItem(LEGACY, JSON.stringify({ 1: 'B' }));
    await act(async () => { finish(); });
    expect(localStorage.getItem(LEGACY)).toBe(JSON.stringify({ 1: 'B' }));
  });

  it('room switched off: an answer the learner moved back to on the old page is not replaced by the room copy on reload', async () => {
    let refuse = true;
    setup({ flag: false, answers: [{ q_num: 1, user_answer: 'B' }] });
    api.patchWith.mockImplementation(async (_url: string, body: { user_answer: string }) => {
      if (refuse && body.user_answer === 'A') throw new Error('offline');
      return {};
    });
    writeLocalCopy(localStorage, { ...copyScope, expiresAt: Date.now() + 60_000, answers: { 1: { value: 'A', baseValue: 'B' } } });
    const first = render(<ProgrammeFormRunner testId="t1" />);
    await waitFor(() => expect((screen.getAllByRole('radio')[0] as HTMLInputElement).checked).toBe(true));
    await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
    fireEvent.click(screen.getAllByRole('radio')[1]);
    await waitFor(() => expect(api.patchWith.mock.calls.at(-1)?.[1]).toEqual({ q_num: 1, user_answer: 'B' }), { timeout: 4000 });
    await waitFor(() => expect(localStorage.getItem('listening-programme-draft:attempt-1')).toBeNull());
    first.unmount();
    refuse = false;
    api.patchWith.mockClear();
    render(<ProgrammeFormRunner testId="t1" />);
    await waitFor(() => expect(screen.getAllByRole('radio').length).toBeGreaterThan(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect((screen.getAllByRole('radio')[1] as HTMLInputElement).checked).toBe(true);
    expect(api.patchWith).not.toHaveBeenCalled();
  });

  it('replay re-sends a copy only while the server still holds its base, and keeps a newer server value (FR-009)', async () => {
    setup({ answers: [{ q_num: 1, user_answer: 'A' }, { q_num: 2, user_answer: 'B' }] });
    writeLocalCopy(localStorage, { ...copyScope, expiresAt: Date.now() + 60_000, answers: { 1: { value: 'B', baseValue: 'A' }, 2: { value: 'A', baseValue: null } } });
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
    expect(api.patchWith.mock.calls[0][1]).toEqual({ q_num: 1, user_answer: 'B' });
    await waitFor(() => expect(readLocalCopy(localStorage, copyScope)).toBeNull());
  });

  it('a read-only tab sends no PATCH for its copy while another tab writes (FR-012)', async () => {
    setup({ answers: [{ q_num: 1, user_answer: 'A' }] });
    localStorage.setItem(writerTokenKey('listening-practice', 'attempt-1'), JSON.stringify({ tabId: 'other-tab', at: Date.now() }));
    writeLocalCopy(localStorage, { ...copyScope, expiresAt: Date.now() + 60_000, answers: { 1: { value: 'B', baseValue: 'A' } } });
    render(<ProgrammeFormRunner testId="t1" />);
    await screen.findByText('Bài này đang mở ở tab khác.');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(api.patchWith).not.toHaveBeenCalled();
    expect(readLocalCopy(localStorage, copyScope)).not.toBeNull();
  });

  it('taking the write right over re-reads the server and re-sends what the other tab kept only on this device (FR-012)', async () => {
    setup({ answers: [{ q_num: 1, user_answer: 'A' }] });
    const token = writerTokenKey('listening-practice', 'attempt-1');
    localStorage.setItem(token, JSON.stringify({ tabId: 'other-tab', at: Date.now() }));
    render(<ProgrammeFormRunner testId="t1" />);
    await screen.findByText('Bài này đang mở ở tab khác.');
    const opens = calls(api.postWith, '/attempts?standalone=true').length;
    // The writing tab secured "B" for question 1 in the local copy (its PATCH failed), then let go.
    writeLocalCopy(localStorage, { ...copyScope, expiresAt: Date.now() + 60_000, answers: { 1: { value: 'B', baseValue: 'A' } } });
    localStorage.removeItem(token);
    fireEvent.click(screen.getByRole('button', { name: 'Dùng tab này' }));
    await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
    expect(api.patchWith.mock.calls[0][1]).toEqual({ q_num: 1, user_answer: 'B' });
    // The re-read is a plain read: the page still admits exactly once (FR-001).
    expect(calls(api.postWith, '/attempts?standalone=true').length).toBe(opens);
    expect(calls(api.getWith, '/api/listening/tests/attempts/attempt-1').length).toBeGreaterThan(0);
    await waitFor(() => expect((screen.getByRole('radio', { name: /Ben/ }) as HTMLInputElement).checked).toBe(true));
  });

  it('the first grant after opening reads the server again: an answer saved by a tab that closed after this page loaded is shown, not overwritten (CR #2558)', async () => {
    // This page's own open read nothing for question 1; before it took the lock the
    // other tab saved "B" and closed.
    setup({ answers: [] });
    server.answers = [{ q_num: 1, user_answer: 'B' }];
    render(<ProgrammeFormRunner testId="t1" />);
    await waitFor(() => expect((screen.getByRole('radio', { name: /Ben/ }) as HTMLInputElement).checked).toBe(true));
    expect(calls(api.getWith, '/api/listening/tests/attempts/attempt-1')).toHaveLength(1);
    expect(calls(api.postWith, '/attempts?standalone=true')).toHaveLength(1);
    await waitFor(() => expect((screen.getByRole('button', { name: 'Hoàn thành và xem lại' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn thành và xem lại' }));
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Hoàn thành và xem lại' })); });
    await waitFor(() => expect(calls(api.postWith, '/submit')).toHaveLength(1));
    // Nothing stale was written over the other tab's saved answer: the final flush
    // sends what the server now holds.
    for (const [, body] of api.patchWith.mock.calls) expect(body).toEqual({ q_num: 1, user_answer: 'B' });
  });

  it('another account signing in removes the previous copies without reading them (FR-009)', async () => {
    setup();
    const other = { ...copyScope, ownerKey: 'someone-else' };
    writeLocalCopy(localStorage, { ...other, expiresAt: Date.now() + 60_000, answers: { 1: { value: 'X', baseValue: null } } });
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    expect(localStorage.getItem(localCopyKey(other))).toBeNull();
  });

  it('a 401 on save never redirects and opens the sign-in-again dialog (FR-010)', async () => {
    setup();
    api.patchWith.mockRejectedValue(Object.assign(new Error('401'), { status: 401 }));
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Cả hai/ }));
    await screen.findByText('Phiên đăng nhập đã hết hạn');
    expect((window.location.replace as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(readLocalCopy(localStorage, copyScope)?.answers['1']?.value).toBe('A');
  });

  it('save status shows the time of the last confirmed save (FR-005)', async () => {
    setup();
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: /Cả hai/ }));
    await screen.findByText(/Đã lưu lúc \d{2}:\d{2}/);
  });

  it('a question cell switches to guided mode on that group (FR-006)', async () => {
    setup();
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    const nav = screen.getByRole('navigation', { name: 'Danh sách câu' });
    fireEvent.click(within(nav).getByRole('button', { name: /^Câu 2/ }));
    await waitFor(() => expect(screen.queryByText(questions[0].prompt)).toBeNull());
    expect(screen.getByText(questions[1].prompt)).toBeTruthy();
  });

  it('questions without a source block share one row of cells instead of one part each (FR-006)', async () => {
    setup();
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    const nav = screen.getByRole('navigation', { name: 'Danh sách câu' });
    expect(within(nav).getAllByRole('button').map((button) => button.textContent)).toEqual(['1', '2']);
    expect(within(nav).getAllByRole('group')).toHaveLength(1);
  });

  it('keeps the page title and says this is no band test; the 80-day page keeps its own title', async () => {
    setup();
    const { unmount } = render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    expect(screen.getAllByRole('heading', { level: 1 }).map((node) => node.textContent)).toEqual(['Bài luyện 1']);
    expect(screen.getByText(/Đây không phải bài tính band IELTS/)).toBeTruthy();
    unmount();
    render(<ProgrammeFormRunner testId="t1" embedded />);
    await ready();
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(screen.getByText(/Đây không phải bài tính band IELTS/)).toBeTruthy();
  });

  it('names the questions already compared, and says the attempt had help, only after the first check', async () => {
    setup({ answers: [{ q_num: 1, user_answer: 'A' }] });
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    expect(screen.getByText('1/2 câu đã thử')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Đối chiếu câu này' })[0]);
    expect(await screen.findByText('1/2 câu đã thử · Đã đối chiếu: câu 1 · Lượt học có hỗ trợ')).toBeTruthy();
  });

  it('shows the length of a recording whose metadata arrived before the room listened', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4);
    vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockReturnValue(125);
    setup();
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    expect(screen.getByRole('slider', { name: 'Vị trí trong bài nghe' }).getAttribute('aria-valuetext')).toContain('2:05');
  });

  it.each([['practice', 'allowed'], ['once-only', 'once']])('a %s recording refused before the room listened says so, and a reload that works clears it', async (_name, replay) => {
    let failed: MediaError | null = { code: 4 } as MediaError;
    setup({ replay });
    // jsdom has no `error` on media elements.
    Object.defineProperty(HTMLMediaElement.prototype, 'error', { configurable: true, get: () => failed });
    onTestFinished(() => { Reflect.deleteProperty(HTMLMediaElement.prototype, 'error'); });
    const { container } = render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    expect(screen.getByRole('alert').textContent).toContain('Chưa tải được bài nghe');
    failed = null;
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Tải lại bài nghe' }));
    fireEvent(container.querySelector('audio')!, new Event('loadedmetadata'));
    expect(screen.queryByText('Chưa tải được bài nghe')).toBeNull();
  });

  it('keeps the height of a player lying above the questions clear when the window scrolls to one', async () => {
    let measure = () => {};
    vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { measure = callback; } observe() {} unobserve() {} disconnect() {} });
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(358);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(170);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(358);
    setup();
    const { unmount } = render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    const padding = () => document.documentElement.style.getPropertyValue('scroll-padding-top');
    act(() => measure());
    expect(padding()).toBe('170px');
    // Side by side the player covers nothing.
    width.mockReturnValue(300);
    act(() => measure());
    expect(padding()).toBe('');
    width.mockReturnValue(358);
    act(() => measure());
    unmount();
    expect(padding()).toBe('');
  });

  it('a once track has no pause control and reports its start (FR-008)', async () => {
    setup({ replay: 'once' });
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    expect(screen.queryByRole('button', { name: /Tạm dừng/ })).toBeNull();
    const play = screen.getAllByRole('button').find((b) => /Bắt đầu nghe|Nghe/.test(b.getAttribute('aria-label') || b.textContent || ''));
    expect(play).toBeTruthy();
    await act(async () => { fireEvent.click(play!); });
    await waitFor(() => expect(calls(api.postWith, '/playback-started')).toHaveLength(1));
    expect(screen.queryByRole('button', { name: /Tạm dừng|Pause/ })).toBeNull();
  });

  it('a start that was not recorded asks again without playing twice', async () => {
    setup({ replay: 'once' });
    const answer = api.postWith.getMockImplementation() as (url: string) => Promise<unknown>;
    let online = false;
    api.postWith.mockImplementation(async (url: string) => {
      if (url.endsWith('/playback-started') && !online) throw new Error('offline');
      return answer(url);
    });
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu nghe' }));
    const confirm = await screen.findByRole('button', { name: 'Xác nhận lượt nghe' });
    expect(screen.getByText(/chưa xác nhận được lượt nghe/)).toBeTruthy();
    online = true;
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Xác nhận lượt nghe' })).toBeNull());
    expect(calls(api.postWith, '/playback-started')).toHaveLength(2);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });

  it.each([[true, 'the keyboard brings the whole choice into view'], [false, 'a tap does not move the page']])('focus from the keyboard: %s, %s', async (keyboard) => {
    setup();
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    const moved: Element[] = [];
    const before = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    Element.prototype.scrollIntoView = function scrollIntoView() { moved.push(this); };
    onTestFinished(() => {
      if (before) Object.defineProperty(Element.prototype, 'scrollIntoView', before);
      else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    });
    const radio = screen.getByRole('radio', { name: /Ben/ });
    const matches = radio.matches.bind(radio);
    radio.matches = (selector: string) => (selector === ':focus-visible' ? keyboard : matches(selector));
    act(() => radio.focus());
    expect(moved).toEqual(keyboard ? [radio.closest('label')] : []);
  });

  it('retrying a once track after an error resumes where it stopped, not from 0 (Codex P2 #2592)', async () => {
    setup({ replay: 'once' });
    const { container } = render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    const media = container.querySelector('audio') as HTMLAudioElement;
    let position = 0;
    Object.defineProperty(media, 'currentTime', { configurable: true, get: () => position, set: (v: number) => { position = v; } });
    vi.mocked(HTMLMediaElement.prototype.load).mockImplementation(() => { position = 0; });
    const play = screen.getAllByRole('button').find((b) => /Bắt đầu nghe|Nghe/.test(b.getAttribute('aria-label') || b.textContent || ''));
    await act(async () => { fireEvent.click(play!); });
    await waitFor(() => expect(calls(api.postWith, '/playback-started')).toHaveLength(1));
    position = 42;
    await act(async () => { fireEvent(media, new Event('timeupdate')); fireEvent(media, new Event('error')); });
    const retry = await screen.findByRole('button', { name: 'Tải lại bài nghe' });
    await act(async () => { fireEvent.click(retry); });
    expect(position).toBe(0);
    await act(async () => { fireEvent(media, new Event('loadedmetadata')); });
    expect(position).toBe(42);
  });

  it('leaving sends no PATCH for answers the server already acked', async () => {
    setup({ answers: [{ q_num: 1, user_answer: 'A' }] });
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: /Thoát/ }));
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(api.patchWith).not.toHaveBeenCalled();
  });

  it('leaving waits for the PATCHes in flight before deciding what is unacked: a value changed back is still sent (CR #2558)', async () => {
    const written = { q_num: 3, source_item_id: 'item-3', prompt: 'Mai viết gì?', response_type: 'short_answer', options: {} };
    setup({ answers: [{ q_num: 3, user_answer: 'A' }] });
    api.getWith.mockImplementation(async (url: string) => {
      if (url.endsWith('/guided-state')) return { attempt_id: 'attempt-1', items: [] };
      if (url === '/api/listening/tests/attempts/attempt-1') return { attempt_id: 'attempt-1', status: 'in_progress', answers: server.answers };
      return { ...programmeTest(), sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions: [...questions, written] } }] }] };
    });
    let landB: () => void = () => {};
    api.patchWith.mockImplementation(async (_url: string, body: { user_answer: string }) => {
      if (body.user_answer === 'B') await new Promise<void>((resolve) => { landB = resolve; });
      return {};
    });
    render(<ProgrammeFormRunner testId="t1" />);
    await ready();
    const box = screen.getByPlaceholderText('Nhập câu trả lời của bạn');
    fireEvent.change(box, { target: { value: 'B' } });
    fireEvent.blur(box, { target: { value: 'B' } });
    await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
    // Changed back to the saved value while "B" is still on its way (its debounce is pending).
    fireEvent.change(box, { target: { value: 'A' } });
    fireEvent.click(screen.getByRole('button', { name: /Thoát/ }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    await act(async () => { landB(); });
    await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(2));
    expect(api.patchWith.mock.calls[1][1]).toEqual({ q_num: 3, user_answer: 'A' });
  });

  it('80-day page: switching to another Part and back reads the server again before writing (CR #2518 P1)', async () => {
    setup({ answers: [{ q_num: 1, user_answer: 'A' }] });
    const { rerender } = render(<ProgrammeFormRunner testId="t1" embedded active />);
    await ready();
    await waitFor(() => expect(calls(api.getWith, '/api/listening/tests/attempts/attempt-1')).toHaveLength(1));
    rerender(<ProgrammeFormRunner testId="t1" embedded active={false} />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    // Another tab opened this Part meanwhile, saved "B" and closed.
    server.answers = [{ q_num: 1, user_answer: 'B' }];
    rerender(<ProgrammeFormRunner testId="t1" embedded active />);
    await waitFor(() => expect(calls(api.getWith, '/api/listening/tests/attempts/attempt-1')).toHaveLength(2));
    await waitFor(() => expect((screen.getByRole('radio', { name: /Ben/ }) as HTMLInputElement).checked).toBe(true));
    expect(calls(api.postWith, '/attempts?standalone=true')).toHaveLength(1);
    expect(api.patchWith).not.toHaveBeenCalled();
  });

  it('an inactive runner offers no submit (FR-011)', async () => {
    setup();
    render(<ProgrammeFormRunner testId="t1" active={false} />);
    await screen.findByText(questions[0].prompt);
    expect(screen.queryByRole('button', { name: 'Hoàn thành và xem lại' })).toBeNull();
  });

  it('the 80-day lesson page (embedded) uses the room without a second top bar (FR-011)', async () => {
    setup();
    const { container } = render(<ProgrammeFormRunner testId="t1" embedded />);
    await ready();
    expect(container.querySelector('[data-exam-room]')).toBeTruthy();
    expect(container.querySelector('[data-exam-room-bare]')).toBeTruthy();
    expect(container.querySelector('footer.programme-submit')).toBeNull();
    expect(screen.queryByRole('button', { name: /Thoát/ })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /Cả hai/ }));
    await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Hoàn thành và xem lại' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn thành và xem lại' }));
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
  });

  it('on the 80-day page only the active part offers submit (FR-011)', async () => {
    setup();
    render(<><ProgrammeFormRunner testId="t1" embedded /><ProgrammeFormRunner testId="t2" embedded active={false} /></>);
    await waitFor(() => expect(screen.getAllByText(questions[0].prompt)).toHaveLength(2));
    expect(screen.getAllByRole('button', { name: 'Hoàn thành và xem lại' })).toHaveLength(1);
  });

  it('flag off: the 80-day page keeps the current runner', async () => {
    setup({ flag: false });
    const { container } = render(<ProgrammeFormRunner testId="t1" embedded />);
    await screen.findByText(questions[0].prompt);
    expect(container.querySelector('[data-exam-room]')).toBeNull();
    expect(container.querySelector('footer.programme-submit')).toBeTruthy();
  });
});

describe('createProgrammeLocalCopyStore', () => {
  it('writes each answer with the acked base, and clears only the acked value', () => {
    const base: Record<number, string | null> = { 1: 'A' };
    const store = createProgrammeLocalCopyStore(localStorage, { ownerKey: 'learner-1', attemptId: 'attempt-1', baseFor: (q) => (q in base ? base[q] : null) });
    store.remember(1, 'B');
    store.remember(2, 'C');
    expect(readLocalCopy(localStorage, copyScope)?.answers).toMatchObject({ 1: { value: 'B', baseValue: 'A' }, 2: { value: 'C', baseValue: null } });
    store.clearIfCurrent(1, 'old');
    expect(store.load()).toEqual({ 1: 'B', 2: 'C' });
    store.clearIfCurrent(1, 'B');
    expect(store.load()).toEqual({ 2: 'C' });
    expect(store.secure({ 2: 'C', 3: 'D' })).toBe(true);
    store.clear();
    expect(store.load()).toEqual({});
  });

  it('an ack of an earlier save moves the base of the newer answer still waiting, so a replay re-sends it (Codex P1 #2592)', () => {
    const base: Record<number, string | null> = { 1: 'X' };
    const store = createProgrammeLocalCopyStore(localStorage, { ownerKey: 'learner-1', attemptId: 'attempt-1', baseFor: (q) => (q in base ? base[q] : null) });
    store.remember(1, 'A');   // PATCH "A" goes out
    store.remember(1, 'B');   // typed again while "A" is in flight
    store.clearIfCurrent(1, 'A');   // "A" acked; "B" (its PATCH then fails) stays
    expect(readLocalCopy(localStorage, copyScope)?.answers[1]).toMatchObject({ value: 'B', baseValue: 'A' });
    const plan = planLocalCopyReplay(readLocalCopy(localStorage, copyScope), { open: true, answers: { 1: { value: 'A' } } });
    expect(plan.resend).toEqual([{ q: '1', value: 'B' }]);
  });
});
