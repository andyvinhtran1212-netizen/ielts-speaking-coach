import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { readLocalCopy, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import { EXAM_ROOM_STRINGS_EN as EN } from '@/lib/exam-room/strings-en.mjs';
import { LISTENING_ABANDONED_MESSAGE } from '@/lib/listening-test-controller.mjs';
import { fakeBrowser } from '../fixtures/exam-room-fakes.mjs';

// Item 1031, B2: a tab that stayed behind while its Listening test was handed in somewhere else.
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const SUBMITTED = 'This test was submitted in another tab or device.';
const paper = {
  id: 'paper-1', title: 'Listening Sample', test_type: 'practice', audio_url: 'https://fixture.test/audio.mp3', audio_duration_seconds: 180,
  sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'ex-1', exercise_type: 'dictation_gap_fill', payload: { questions: [
    { q_num: 1, prompt: 'First word ____' }, { q_num: 2, prompt: 'Second word ____' },
  ] } }] }],
};

type Truth = 'in_progress' | 'submitted' | 'abandoned' | number | Promise<unknown>;
let truth: Truth;
let open: boolean;
let resumeFails: boolean;
let guarded: boolean;
let leaseFails: number | null;
let answers: Array<{ q_num: number; user_answer: string }>;
let api: Record<string, ReturnType<typeof vi.fn>>;
let play: ReturnType<typeof vi.spyOn>;
let pause: ReturnType<typeof vi.spyOn>;
let containers: HTMLDivElement[];

const refuse = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const attempt = () => ({
  attempt_id: 'att-1', started_at: new Date().toISOString(), server_now: new Date().toISOString(), answers,
  renderer_affinity: 'next', attempt_purpose: 'practice', write_guarded: guarded,
});

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear(); sessionStorage.clear();
  containers = []; truth = 'in_progress'; open = true; resumeFails = false; guarded = false; leaseFails = null; answers = [];
  const browser = fakeBrowser();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: browser.locks });
  vi.stubGlobal('BroadcastChannel', class {
    inner = browser.channelFactory();
    onmessage: ((e: { data: unknown }) => void) | null = null;
    constructor() { this.inner.onmessage = (e: { data: unknown }) => { this.onmessage?.(e); }; }
    postMessage(data: unknown) { this.inner.postMessage(data); }
    close() { this.inner.close(); }
  });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
  const read = async (path: string) => {
    if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
    if (path.includes('/in-progress')) {
      if (resumeFails) throw new TypeError('Failed to fetch');
      return { attempt: open ? attempt() : null };
    }
    if (path === '/api/listening/tests/attempts/att-1') {
      if (typeof truth === 'number') throw refuse(truth);
      return typeof truth === 'string' ? { attempt_id: 'att-1', status: truth } : truth;
    }
    return paper;
  };
  api = {
    getWith: vi.fn(read), get: vi.fn(read),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.includes('/write-lease')) {
        if (leaseFails) throw refuse(leaseFails);
        if (!guarded) throw refuse(404);
        return { lease_token: 'tok-1', expires_in_seconds: 60 };
      }
      return { renderer_affinity: 'next' };
    }),
    patchWith: vi.fn(async (_path: string, body: { q_num: number; user_answer: string }) => {
      if (!open) throw refuse(422);
      return { attempt_id: 'att-1', ...body };
    }),
    putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: { base: 'https://api.aver.test', ...api } });
  Object.defineProperty(window, 'MockHook', { configurable: true, value: { attach: vi.fn(async () => {}), sectionElapsedSeconds: () => 0 } });
});

afterEach(() => {
  cleanup();
  for (const div of containers) div.remove();
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (navigator as any).locks; delete (navigator as any).onLine;
  window.history.replaceState(null, '', '/');
});

async function wait(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  for (let i = 0; i < 10; i += 1) await act(async () => { await Promise.resolve(); });
}

async function openTab(room: boolean, query = '') {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: room ? ['listening'] : [] };
  window.history.replaceState(null, '', `/listening/test/session?id=paper-1${query}`);
  const container = document.createElement('div');
  document.body.appendChild(container); containers.push(container);
  const { unmount } = render(<ListeningTestSession />, { container });
  const tab = within(container);
  fireEvent.click(await tab.findByRole('button', { name: 'Resume test' }));
  await tab.findByLabelText('Answer 1');
  await wait(700);
  return { container, tab, unmount };
}
type Tab = Awaited<ReturnType<typeof openTab>>;

const press = async ({ tab }: Tab, name: string) => { fireEvent.click(tab.getByRole('button', { name })); await wait(100); };
const field = ({ tab }: Tab) => tab.getByLabelText('Answer 1') as HTMLInputElement;
const calls = () => ({
  saves: api.patchWith.mock.calls.length,
  submits: api.postWith.mock.calls.filter(([path]) => String(path).endsWith('/submit')).length,
  leases: api.postWith.mock.calls.filter(([path]) => String(path).includes('/write-lease')).length,
  plays: play.mock.calls.length,
});

/** Everything a learner or the browser can still do on a closed page, then a long wait. */
async function pokeEverything({ container, ...rest }: Tab) {
  fireEvent.change(field({ container, ...rest }), { target: { value: 'late' } });
  container.querySelectorAll('button').forEach((button) => { if (/play|resume|submit/i.test(`${button.textContent} ${button.getAttribute('aria-label')}`)) fireEvent.click(button); });
  window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('pagehide'));
  document.dispatchEvent(new Event('visibilitychange'));
  await wait(200_000);
  window.dispatchEvent(new Event('online'));
  await wait(5_000);
}

describe.each([
  ['new room', true, false],
  ['new room with a write lease', true, true],
  ['current player', false, false],
])('taking the test over: %s', (_name, room, lease) => {
  async function behind() {
    guarded = lease;
    const first = await openTab(room);
    const second = await openTab(room);
    expect(second.tab.getByRole('button', { name: EN.useThisTab })).toBeTruthy();
    return { first, second };
  }

  it('says at once that the test was submitted, and sends or plays nothing afterwards', async () => {
    const { first, second } = await behind();
    open = false; truth = 'submitted'; pause.mockClear();
    await press(second, EN.useThisTab);
    expect(second.container.textContent).toContain(SUBMITTED);
    expect(second.tab.getByRole('link', { name: 'View results' }).getAttribute('href')).toContain('att-1');
    expect(second.tab.queryByRole('button', { name: EN.useThisTab })).toBeNull();
    expect(second.tab.queryByRole('button', { name: EN.reload })).toBeNull();
    expect(field(second).disabled).toBe(true);
    expect(pause).toHaveBeenCalled();
    first.unmount(); // its own lease would go on being renewed
    await wait(100);
    const before = calls();
    await pokeEverything(second);
    expect(calls()).toEqual(before);
    expect(second.container.textContent).toContain(SUBMITTED);
  });

  it('says that the test was abandoned, without results', async () => {
    const { second } = await behind();
    open = false; truth = 'abandoned';
    await press(second, EN.useThisTab);
    expect(second.container.textContent).toContain(LISTENING_ABANDONED_MESSAGE);
    expect(second.tab.queryByRole('link', { name: 'View results' })).toBeNull();
    expect(field(second).disabled).toBe(true);
  });

  it('a status it cannot read keeps "Reload", and the next read closes the page', async () => {
    const { second } = await behind();
    open = false; truth = 503;
    await press(second, EN.useThisTab);
    expect(second.container.textContent).not.toContain(SUBMITTED);
    expect(field(second).disabled).toBe(true);
    truth = 'submitted';
    await press(second, EN.reload);
    expect(second.container.textContent).toContain(SUBMITTED);
  });

  it('the other tab submitted and was closed: "Use this tab" says so, and so does "Reload" after a failed read', async () => {
    const { first, second } = await behind();
    open = false; truth = 'submitted';
    first.unmount();
    await wait(100);
    resumeFails = true;
    await press(second, EN.useThisTab);
    expect(second.container.textContent).not.toContain(SUBMITTED);
    expect(field(second).disabled).toBe(true);
    resumeFails = false;
    await press(second, EN.reload);
    expect(second.container.textContent).toContain(SUBMITTED);
    expect(second.tab.getByRole('link', { name: 'View results' }).getAttribute('href')).toContain('att-1');
    expect(second.tab.queryByRole('button', { name: EN.reload })).toBeNull();
  });

  it('a lost connection keeps "Reload", which then opens the test', async () => {
    const { second } = await behind();
    resumeFails = true;
    await press(second, EN.useThisTab);
    expect(second.container.textContent).not.toContain(SUBMITTED);
    expect(field(second).disabled).toBe(true);
    resumeFails = false; answers = [{ q_num: 1, user_answer: 'kept' }];
    await press(second, EN.reload);
    await wait(700);
    expect(field(second).disabled).toBe(false);
    expect(field(second).value).toBe('kept');
  });

  it('a test that is still open is taken over as before, without asking for its status', async () => {
    const { second } = await behind();
    answers = [{ q_num: 1, user_answer: 'from the first tab' }];
    await press(second, EN.useThisTab);
    await wait(700);
    expect(field(second).disabled).toBe(false);
    expect(field(second).value).toBe('from the first tab');
    expect(api.getWith.mock.calls.some(([path]) => path === '/api/listening/tests/attempts/att-1')).toBe(false);
  });
});

it.each([['without a lease', false], ['with a write lease', true]])('new room %s: leaving the page while the status is read closes nothing', async (_name, lease) => {
  guarded = lease;
  const first = await openTab(true);
  const second = await openTab(true);
  first.unmount();
  let answer: (value: unknown) => void = () => {};
  open = false; truth = new Promise((resolve) => { answer = resolve; });
  await press(second, EN.useThisTab);
  second.unmount();
  // Closing the page as "submitted" would delete what this device still holds.
  const scope = { surface: 'listening', ownerKey: 'learner-1', attemptKey: 'att-1' };
  writeLocalCopy(localStorage, { ...scope, answers: { 1: { value: 'kept' } }, expiresAt: Date.now() + 3_600_000 });
  expect(readLocalCopy(localStorage, scope)?.answers?.['1']?.value).toBe('kept');
  answer({ attempt_id: 'att-1', status: 'submitted' });
  await wait(100);
  expect(readLocalCopy(localStorage, scope)?.answers?.['1']?.value).toBe('kept');
});

describe('submitted on another device while this tab holds the write lease', () => {
  const closeOnServer = () => { open = false; truth = 'submitted'; leaseFails = 422; };

  it('the next renewal says so, and nothing more is sent', async () => {
    guarded = true;
    const only = await openTab(true);
    closeOnServer();
    await wait(40_000);
    expect(only.container.textContent).toContain(SUBMITTED);
    expect(only.container.querySelector('[data-lease-lost]')).toBeNull();
    const before = calls();
    await pokeEverything(only);
    expect(calls()).toEqual(before);
  });

  it('a renewal whose status cannot be read keeps the old notice, and "Use this tab" then says so', async () => {
    guarded = true;
    const only = await openTab(true);
    closeOnServer(); truth = 503;
    await wait(40_000);
    expect(only.container.querySelector('[data-lease-lost]')).not.toBeNull();
    expect(only.container.textContent).not.toContain(SUBMITTED);
    truth = 'submitted';
    await press(only, EN.useThisTab);
    expect(only.container.textContent).toContain(SUBMITTED);
    expect(only.container.querySelector('[data-lease-lost]')).toBeNull();
  });

  it('a submit press finds out before it sends anything', async () => {
    guarded = true;
    const only = await openTab(true);
    closeOnServer();
    const dialog = () => [...only.container.querySelectorAll('dialog')].find((item) => item.hasAttribute('open'));
    fireEvent.click(only.tab.getAllByRole('button', { name: 'Submit answers' }).at(-1)!);
    await wait(100);
    fireEvent.click(within(dialog()!).getByRole('button', { name: /^Submit answers/ }));
    await wait(200);
    expect(only.container.textContent).toContain(SUBMITTED);
    expect(calls().submits).toBe(0);
  });

  it('a status that arrives after this tab started its own submit is not "submitted elsewhere"', async () => {
    guarded = true;
    const only = await openTab(true);
    let answer: (value: unknown) => void = () => {};
    truth = new Promise((resolve) => { answer = resolve; }); leaseFails = 422;
    await wait(20_500);
    leaseFails = null;
    let accept: (value: unknown) => void = () => {};
    const post = api.postWith.getMockImplementation()!;
    api.postWith.mockImplementation((path: string, ...rest: unknown[]) => (path.endsWith('/submit') ? new Promise((resolve) => { accept = resolve; }) : post(path, ...rest)));
    fireEvent.click(only.tab.getAllByRole('button', { name: 'Submit answers' }).at(-1)!);
    await wait(100);
    fireEvent.click(within([...only.container.querySelectorAll('dialog')].find((item) => item.hasAttribute('open'))!).getByRole('button', { name: /^Submit answers/ }));
    await wait(100);
    expect(calls().submits).toBe(1);
    answer({ attempt_id: 'att-1', status: 'submitted' });
    await wait(100);
    expect(only.container.textContent).not.toContain(SUBMITTED);
    accept({ attempt_id: 'att-1', score: 1, total: 2, band_estimate: 6, answers: [] });
    await wait(100);
    expect(only.tab.queryByLabelText('Answer 1')).toBeNull();
  });

  it('a first lease request answered "closed" says so and is not tried again', async () => {
    guarded = true; leaseFails = 503;
    const only = await openTab(true);
    expect(field(only).disabled).toBe(true);
    open = false; truth = 'submitted'; leaseFails = 422;
    await wait(4_000);
    expect(only.container.textContent).toContain(SUBMITTED);
    const before = calls();
    await wait(120_000); window.dispatchEvent(new Event('online')); await wait(5_000);
    expect(calls()).toEqual(before);
    expect(only.container.textContent).toContain(SUBMITTED);
  });

  it('in a mock sitting there is no link to the results', async () => {
    guarded = true;
    const only = await openTab(true, '&sitting_id=sit-1');
    closeOnServer();
    await wait(40_000);
    expect(only.container.textContent).toContain(SUBMITTED);
    expect(only.tab.queryByRole('link', { name: 'View results' })).toBeNull();
  });
});
