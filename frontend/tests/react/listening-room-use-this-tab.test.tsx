// Item 1230: one press of "Use this tab" is enough, and the room says what it is really waiting for.
// Two tabs of one browser are played with a shared lock and channel; the server keeps one lease and compares on save.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { readLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import { createTabGuard } from '@/lib/exam-room/tab-guard.mjs';
import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a', email: 'learner@example.test' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const paper = { id: 'paper-a', title: 'Room Listening', test_type: 'mini', audio_url: 'https://fixture.test/audio.wav',
  sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'exercise-a', exercise_type: 'dictation_gap_fill', payload: {
    questions: [{ q_num: 1, prompt: 'Prompt 1' }, { q_num: 2, prompt: 'Prompt 2' }],
    template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }, { q_num: 2, prefix: 'Item 2' }] }] },
  } }] }],
};
const OTHER_DEVICE = /open for editing in another tab or window/;
const NO_CONNECTION = 'Unable to switch to this tab. Check your connection and try again.';
const CLOSED = 'This test is no longer open for answers. Go back and open it again from your list.';
const UNSETTLED = 'Still confirming your saved answers. Keep this page open; try again in a moment.';
const WAIT = 'Loading your saved answers. You can answer in a moment.';
const CHOOSE = 'Choose which answer to keep for question 1 first.';

const failure = (status?: number, reason?: string, extra = {}) => Object.assign(new Error('x'), status ? { status, detail: { reason, ...extra } } : {});
let server: { answers: Map<number, string>; token: string; count: number; guarded: boolean; onLease: null | (() => Promise<void>); onSave: null | ((q: number) => Promise<void>) };
let api: Record<string, ReturnType<typeof vi.fn>>;
const takeLease = () => { server.count += 1; server.token = `tok-${server.count}`; return { lease_token: server.token, expires_in_seconds: 60 }; };
const leaseCalls = () => api.postWith.mock.calls.filter(([path]) => String(path).endsWith('/write-lease')).length;
const saves = () => api.patchWith.mock.calls.map(([, body]) => body);
const attempt = () => ({ attempt_id: 'attempt-a', started_at: new Date().toISOString(), renderer_affinity: 'next', attempt_purpose: 'practice', write_guarded: server.guarded,
  answers: [...server.answers].map(([q_num, user_answer]) => ({ q_num, user_answer })) });

/** One exclusive lock per name, as the browser gives it to the tabs of one profile. */
function fakeLocks() {
  const held = new Set<string>(); const waiting: Array<() => void> = [];
  const run = async (name: string, cb: (lock: unknown) => unknown) => { held.add(name); try { return await cb({ name }); } finally { held.delete(name); waiting.shift()?.(); } };
  return { request: (name: string, opts: any, cb: (lock: unknown) => unknown) => {
    if (!held.has(name)) return run(name, cb);
    if (opts.ifAvailable) return Promise.resolve(cb(null));
    return new Promise((resolve, reject) => {
      const go = () => resolve(run(name, cb)); waiting.push(go);
      opts.signal?.addEventListener('abort', () => { const at = waiting.indexOf(go); if (at >= 0) waiting.splice(at, 1); reject(new Error('AbortError')); });
    });
  } };
}
let locks: ReturnType<typeof fakeLocks>;
let ports: FakeChannel[];
class FakeChannel {
  onmessage: ((event: { data: any }) => void) | null = null;
  constructor(public name: string) { ports.push(this); }
  postMessage(data: any) { for (const port of [...ports]) if (port !== this && port.name === this.name) queueMicrotask(() => port.onmessage?.({ data })); }
  close() { ports = ports.filter((port) => port !== this); }
}
const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const field = (q = 1) => screen.getByLabelText(`Answer ${q}`) as HTMLInputElement;
const type = async (value: string, q = 1, wait = 1_500) => { fireEvent.change(field(q), { target: { value } }); await later(wait); };
const useThisTab = () => screen.queryAllByRole('button', { name: 'Use this tab' });
const press = async (wait = 200) => { fireEvent.click(useThisTab()[0]); await later(wait); };
const copy = () => readLocalCopy(window.localStorage, { surface: 'listening', ownerKey: 'learner-a', attemptKey: 'attempt-a' })?.answers ?? {};
const browserAsks = () => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; };
const openLeave = async () => { fireEvent.click(screen.getAllByRole('button', { name: /^(← )?(Leave|Exit|Back)/ })[0]); await later(300); };
const leaveSays = () => document.querySelector('dialog[open]')?.textContent ?? '';

/** The other tab: same lock, takes the server's lease too unless told not to. */
function otherTab() {
  const guard = createTabGuard({ surface: 'listening', attemptKey: 'attempt-a', flush: async () => ({ secured: true }), reloadFromServer: async () => {},
    locks: locks as any, channelFactory: (name) => new FakeChannel(name) as any, storage: null, tabId: 'tab-b' });
  guard.start();
  // The notice with "Use this tab" shows once the first check has asked three times (300 ms).
  return { guard, take: async ({ lease = true } = {}) => { if (guard.state === 'pending') await later(300); expect(guard.state).toMatch(/^(read-only|stuck)$/); await act(async () => { guard.requestTakeover(); await vi.advanceTimersByTimeAsync(100); }); if (lease && guard.state === 'writer') takeLease(); return guard.state; } };
}
async function open() {
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByLabelText('Answer 1');
  await later(600);
  expect(field().disabled).toBe(false);
}
/** Holds each lease request until `answer()`. */
function holdLease() {
  const settle: Array<(error?: Error) => void> = [];
  server.onLease = () => new Promise<void>((done, fail) => { settle.push((error) => (error ? fail(error) : done())); });
  return (error?: Error) => act(async () => { settle.shift()?.(error); await vi.advanceTimersByTimeAsync(100); });
}
/** Another device took the lease and this tab was told on its next renewal; the tab keeps its lock. */
async function otherDevice(change?: () => void) { takeLease(); change?.(); await later(61_000); expect(useThisTab()).toHaveLength(1); }

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear(); sessionStorage.clear(); ports = []; locks = fakeLocks();
  server = { answers: new Map(), token: '', count: 0, guarded: true, onLease: null, onSave: null };
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['listening'] };
  Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  api = {
    getWith: vi.fn(async (path: string) => path.includes('/in-progress') ? { attempt: attempt() }
      : path.endsWith('/review-flags') ? { attempt_id: 'attempt-a', protocol: 'question-cas-v1', review_flags: [] } : { attempt_id: 'attempt-a', status: 'in_progress' }),
    get: vi.fn(async (path: string) => path.includes('/in-progress') ? { attempt: attempt() } : paper),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string, body: any) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) { if (!server.guarded) throw failure(404); await server.onLease?.(); return takeLease(); }
      if (path.endsWith('/renew')) { if (body.lease_token !== server.token) throw failure(409, 'lease_lost'); return { expires_in_seconds: 60 }; }
      return {};
    }),
    patchWith: vi.fn(async (_path: string, body: any) => {
      await server.onSave?.(body.q_num);
      if (server.guarded) {
        if (body.lease_token !== server.token) throw failure(409, 'lease_lost');
        const stored = server.answers.get(body.q_num) ?? null;
        if (stored !== body.base_value) throw failure(409, 'answer_conflict', { stored_value: stored });
      }
      server.answers.set(body.q_num, body.user_answer);
      return { attempt_id: 'attempt-a' };
    }),
    putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete (navigator as any).locks; delete (window as any).__AVER_RUNTIME_CONFIG__; window.history.replaceState(null, '', '/'); });

it.each([['had not been told yet', 0], ['already knew', 61_000]])('(a) back on the first tab, which %s: one press, one request, and typing is saved with the new lease', async (_name, away) => {
  await open(); await type('cat');
  const other = otherTab();
  expect(await other.take()).toBe('writer');
  await later(away);
  expect(screen.queryByText(OTHER_DEVICE)).toBeNull();
  expect(useThisTab()).toHaveLength(1);
  const before = leaseCalls();
  await press();
  expect(leaseCalls()).toBe(before + 1);
  expect(useThisTab()).toHaveLength(0);
  expect(field()).toMatchObject({ disabled: false, value: 'cat' });
  await type('cats');
  expect(saves().at(-1)).toMatchObject({ user_answer: 'cats', base_value: 'cat', lease_token: server.token });
  expect(server.answers.get(1)).toBe('cats');
});

it('(a) while the request runs by itself: fields locked, no second line, the waiting line after a second, and no "select Use this tab" next to submit', async () => {
  await open(); await type('cat');
  await otherTab().take();
  const answer = holdLease();
  await press();
  await later(1_100);
  expect(field().disabled).toBe(true);
  expect(useThisTab()).toHaveLength(0);
  expect(screen.getByText(WAIT)).toBeTruthy();
  expect(screen.getByText(UNSETTLED)).toBeTruthy();
  expect(browserAsks()).toBe(true);
  await answer();
  expect(field().disabled).toBe(false);
  expect(screen.queryByText(WAIT)).toBeNull();
  expect(screen.queryByText(UNSETTLED)).toBeNull();
});

it.each([['sent', 'cat', false], ['offered as a choice', 'dog', true]])('(b) text the lost tab could not save is %s after the press', async (_name, stored, choice) => {
  await open(); await type('cat');
  takeLease(); server.answers.set(1, stored); // another device
  await type('cat house');
  expect(copy()).toMatchObject({ 1: { value: 'cat house', baseValue: 'cat' } });
  await press(1_500);
  expect(field().value).toBe('cat house');
  expect(Boolean(screen.queryByRole('button', { name: 'Keep mine' }))).toBe(choice);
  if (choice) { fireEvent.click(screen.getByRole('button', { name: 'Keep mine' })); await later(1_500); }
  expect(server.answers.get(1)).toBe('cat house');
});

it.each([[500], [undefined]])('(c) the request fails (%s): one line, the button works again, nothing is lost', async (status) => {
  await open(); await type('cat');
  await otherTab().take();
  server.onLease = async () => { throw failure(status); };
  await press();
  expect(screen.getByText(NO_CONNECTION)).toBeTruthy();
  expect(useThisTab()).toHaveLength(1);
  expect(field()).toMatchObject({ disabled: true, value: 'cat' });
  await openLeave();
  expect(leaveSays()).not.toMatch(/not been saved/);
  server.onLease = null;
  await press();
  expect(field().disabled).toBe(false);
  expect(screen.queryByText(NO_CONNECTION)).toBeNull();
});

it('(c) text kept only on this device is counted once in the leave box after a failed request', async () => {
  await open(); await type('cat');
  takeLease(); await type('cat house');
  server.onLease = async () => { throw failure(500); };
  await press();
  await openLeave();
  expect(leaveSays()).toMatch(/1 answer has not been saved yet/);
  expect(browserAsks()).toBe(true);
  expect(copy()).toMatchObject({ 1: { value: 'cat house', baseValue: 'cat' } });
});

it('(d) an open choice: the submit button says to choose, the top line says neither "Retrying" nor "Saved at"; a question really being saved still shows', async () => {
  await open(); await type('cat');
  takeLease(); server.answers.set(1, 'dog'); await type('cat house');
  await press(3_000);
  expect(screen.getByRole('button', { name: 'Keep mine' })).toBeTruthy();
  expect(screen.getByText(CHOOSE)).toBeTruthy();
  const room = document.body.textContent!;
  expect(room).not.toMatch(/Retrying|Saving your answers|Saved at/);
  await openLeave();
  expect(leaveSays()).toMatch(/1 answer has not been saved yet/);

  server.onSave = async (q) => { if (q === 2) throw failure(500); };
  await type('real', 2, 3_000);
  expect(document.body.textContent).toMatch(/Retrying/);
});

it('(e) lease lost to another device with everything saved: leaving does not warn, and another tab can take over', async () => {
  await open(); await type('cat');
  await otherDevice();
  expect(screen.getByText('Another tab is editing this test. Select “Use this tab” first.')).toBeTruthy();
  expect(browserAsks()).toBe(false);
  await openLeave();
  expect(leaveSays()).not.toMatch(/not been saved/);
  expect(await otherTab().take()).toBe('writer');
});

it('(f) another device takes the lease while this tab keeps its lock: nothing is asked for without a press', async () => {
  await open(); await type('cat');
  const before = leaseCalls();
  await otherDevice();
  await later(120_000);
  expect(leaseCalls()).toBe(before);
  expect(field().disabled).toBe(true);
  await press();
  expect(leaseCalls()).toBe(before + 1);
  expect(field().disabled).toBe(false);
});

/** No Web Locks: the other tab can take the browser's right at any moment, without a hand-over. */
function tokenTabs() {
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  const key = 'exam-room:writer:listening:attempt-a';
  return {
    taken: async () => { localStorage.setItem(key, JSON.stringify({ tabId: 'tab-b', at: Date.now() })); takeLease(); await later(1_100); expect(useThisTab()).toHaveLength(1); },
    gone: () => localStorage.removeItem(key),
  };
}

it('(g) the tab loses its lock again while asking; the answer comes before it is back: still locked, nothing sent, one new request on return', async () => {
  const other = tokenTabs();
  await open(); await type('cat');
  await other.taken(); other.gone();
  const answer = holdLease();
  await press();
  const asked = leaseCalls(); const sent = saves().length;
  await other.taken();
  await answer();
  expect(field().matches(':disabled, [inert] *')).toBe(true);
  fireEvent.change(field(), { target: { value: 'nope' } }); await later(1_500);
  expect(saves()).toHaveLength(sent);
  other.gone(); server.onLease = null;
  await press();
  expect(leaseCalls()).toBe(asked + 1);
  expect(field()).toMatchObject({ disabled: false, value: 'cat' });
  await type('cats');
  expect(saves().at(-1)).toMatchObject({ user_answer: 'cats', lease_token: server.token });
});

it('(g) the tab is back before the late answer: that answer opens nothing, and the request is made once more', async () => {
  const other = tokenTabs();
  await open(); await type('cat');
  await other.taken(); other.gone();
  const answer = holdLease();
  await press();
  const asked = leaseCalls();
  await other.taken(); other.gone();
  await press();
  expect(leaseCalls()).toBe(asked);
  await answer();
  expect(leaseCalls()).toBe(asked + 1);
  expect(field().disabled).toBe(true);
  await answer();
  expect(field()).toMatchObject({ disabled: false, value: 'cat' });
  await type('cats');
  expect(server.answers.get(1)).toBe('cats');
});

it.each([[410], [422]])('(i) the attempt was replaced (%s): the reason is said, no button, no more requests, leaving is quiet, the copy stays', async (status) => {
  await open(); await type('cat');
  takeLease(); await type('cat house'); // another device; kept here only
  server.onLease = async () => { throw failure(status); };
  await press();
  expect(screen.getAllByText(CLOSED).length).toBeGreaterThan(0);
  expect(useThisTab()).toHaveLength(0);
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  expect(field().disabled).toBe(true);
  expect(copy()).toMatchObject({ 1: { value: 'cat house' } });
  expect(browserAsks()).toBe(false);
  await openLeave();
  expect(leaveSays()).not.toMatch(/not been saved/);
  expect(document.body.textContent).not.toMatch(/Saved at/);
  const asked = leaseCalls();
  expect(await otherTab().take({ lease: false })).toBe('writer');
  await press();
  expect(leaseCalls()).toBe(asked);
  expect(field().disabled).toBe(true);
});

it('(i) also when the request ran by itself after the press', async () => {
  await open(); await type('cat');
  await otherTab().take();
  server.onLease = async () => { throw failure(422); };
  await press();
  expect(screen.getAllByText(CLOSED).length).toBeGreaterThan(0);
  expect(useThisTab()).toHaveLength(0);
  expect(screen.queryByText(NO_CONNECTION)).toBeNull();
});

it('(i) another final answer says why and can be asked again', async () => {
  await open(); await type('cat');
  await otherTab().take();
  server.onLease = async () => { throw failure(403); };
  await press();
  expect(screen.getByText(/We cannot reach this test with your account/)).toBeTruthy();
  server.onLease = null;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' })); await later(200);
  expect(field().disabled).toBe(false);
  expect(screen.queryByText(/We cannot reach this test/)).toBeNull();
});

it('condition 1: the copy of an open choice keeps the learner\'s text after the tab reloads from the server', async () => {
  const other = tokenTabs();
  await open(); await type('cat');
  takeLease(); server.answers.set(1, 'dog'); await type('cat house');
  await press();
  expect(screen.getByRole('button', { name: 'Keep mine' })).toBeTruthy();
  await other.taken(); other.gone();
  server.onLease = async () => { throw failure(500); };
  await press();
  expect(copy()).toMatchObject({ 1: { value: 'cat house', baseValue: 'cat' } });
  server.onLease = null;
  await press();
  expect(field().value).toBe('cat house');
  fireEvent.click(screen.getByRole('button', { name: 'Keep mine' })); await later(1_500);
  expect(server.answers.get(1)).toBe('cat house');
});

it('condition 2: the tab does not give its lock away while its own request is running', async () => {
  await open(); await type('cat');
  const other = otherTab();
  await other.take();
  const answer = holdLease();
  await press();
  expect(await other.take({ lease: false })).toBe('stuck');
  await answer();
  expect(field().disabled).toBe(false);
  server.onLease = null;
  expect(await other.take()).toBe('writer');
});

it('condition 3: an old row in the copy is not counted while this tab writes', async () => {
  await open(); await type('cat');
  takeLease(); await type('cat house');
  await press(1_500);
  // A row left behind from an earlier text, which no acknowledgement matches.
  const key = Object.keys(localStorage).find((k) => k.includes('local-copy')) ?? 'exam-room:local-copy:listening:learner-a:attempt-a';
  localStorage.setItem(key, JSON.stringify({ v: 1, surface: 'listening', ownerKey: 'learner-a', attemptKey: 'attempt-a', savedAt: Date.now(), expiresAt: Date.now() + 3600_000, answers: { 1: { value: 'old', baseValue: 'cat' } } }));
  await openLeave();
  expect(leaveSays()).not.toMatch(/not been saved/);
  expect(await otherTab().take()).toBe('writer');
});

it('condition 7: an attempt without the server lease never asks for one when the tab is taken back', async () => {
  server.guarded = false;
  await open(); await type('cat');
  const before = leaseCalls();
  await otherTab().take({ lease: false });
  await press();
  expect(leaseCalls()).toBe(before);
  expect(field().disabled).toBe(false);
  await type('cats');
  expect(server.answers.get(1)).toBe('cats');
});

it('a hand-over that was refused is not a return: no lease is asked for', async () => {
  await open(); await type('cat');
  server.onSave = async () => { throw failure(500); };
  await type('cat house');
  const before = leaseCalls();
  const other = otherTab();
  await other.take({ lease: false }); await later(6_000);
  expect(other.guard.state).toBe('stuck');
  expect(leaseCalls()).toBe(before);
  expect(field()).toMatchObject({ disabled: false, value: 'cat house' });
});

it('an open choice survives losing the tab even when this device cannot keep a copy', async () => {
  const other = tokenTabs();
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) { if (key.includes('local-copy')) throw new Error('full'); write.call(this, key, value); });
  await open(); await type('cat');
  takeLease(); server.answers.set(1, 'dog'); await type('cat house');
  await press();
  await other.taken(); other.gone();
  await press();
  expect(field().value).toBe('cat house');
  fireEvent.click(screen.getByRole('button', { name: 'Keep mine' })); await later(1_500);
  expect(server.answers.get(1)).toBe('cat house');
});

it.each(['request', 'read-back'])('a %s that never answers gives up after 15 seconds and the button works again', async (hung) => {
  await open(); await type('cat');
  await otherTab().take();
  const read = api.getWith.getMockImplementation()!;
  let reads = 0;
  if (hung === 'request') server.onLease = () => new Promise(() => {});
  // The first read belongs to the shell taking the tab back; the second follows the lease.
  else api.getWith.mockImplementation(async (path: string) => { if (path.includes('/in-progress') && (reads += 1) === 2) return new Promise(() => {}); return (read as any)(path); });
  await press();
  await later(14_000);
  expect(useThisTab()).toHaveLength(0);
  await later(1_500);
  expect(screen.getByText(NO_CONNECTION)).toBeTruthy();
  expect(useThisTab()).toHaveLength(1);
  server.onLease = null;
  await press();
  expect(field()).toMatchObject({ disabled: false, value: 'cat' });
  await type('cats');
  expect(server.answers.get(1)).toBe('cats');
});
