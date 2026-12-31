// Mục 977: the device clock is changed while a mock section is open, and the end of a section asks the server first.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('sitting=sit-1') }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';

type Skill = 'writing' | 'reading' | 'listening';
type Mode = 'sequential' | 'retake' | 'self-paced';
const ROOT = '/api/mock-exams/sittings/sit-1';
const T = '2026-12-22T10:00:00Z';
const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** The server's time runs on the monotonic clock: a change of the device clock never reaches it. */
function fakeServer(mode: Mode, sections: Skill[], secondsLeft: number) {
  let opened = performance.now();
  const server = {
    network: true,
    current: 0,
    collected: false,
    /** Seconds the sections had left when handed in. */
    handed: [] as { section: Skill; left: number; body: any }[],
    attempts: 0,
    drafts: [] as string[],
    order: [] as string[],
    reads: 0,
    fixedLeft: null as number | null,
    left: () => secondsLeft - Math.floor((performance.now() - opened) / SECOND),
    section: () => sections[server.current] as Skill | undefined,
  };
  const submitted = (section: Skill) => server.handed.some((item) => item.section === section);
  const wire = () => { if (!server.network) throw new TypeError('Failed to fetch'); };
  const get = async () => {
    server.reads += 1;
    wire();
    const now = server.section();
    const own = mode !== 'sequential';
    const kept = server.handed.find((item) => item.section === 'writing')?.body;
    return structuredClone({
      sitting: {
        id: 'sit-1', user_id: 'learner-1', status: 'lrw_in_progress', reading_attempt_id: 'ra', listening_attempt_id: 'la',
        ...Object.fromEntries(sections.map((section) => [`${section}_submitted_at`, submitted(section) ? T : null])),
        writing_submission: { task1: { text: kept?.task1_text ?? '' }, task2: { text: kept?.task2_text ?? '' } },
      },
      exam: { reading_title: 'Mock Exam 01', reading_test_code: 'rt', listening_test_id: 'lt', writing_minutes: 60, review_sla_days: 3 },
      exam_mode: own ? 'retake' : 'sequential', assigned_skills: own ? sections : null,
      active_section: now ?? 'not_started', collected_section: server.collected ? now : null,
      section_time_left_seconds: !now || server.collected ? null : server.fixedLeft ?? Math.max(0, server.left()),
      section_duration_seconds: 3600,
      self_paced: mode === 'self-paced' ? {
        state: now ? 'in_progress' : 'submitted', started_at: T, expected_end_at: T, current_section: now ?? null,
        starts_in_seconds: 0, gap_seconds: 0, open_until: null, total_seconds: 3600,
        sections: sections.map((section) => ({ section, status: submitted(section) ? 'submitted' : section === now ? 'in_progress' : 'upcoming', started_at: T, ends_at: T })),
      } : null,
    });
  };
  const post = async (path: string, body: any) => {
    wire();
    if (path === `${ROOT}/writing`) { server.drafts.push(body.task1_text); return {}; }
    if (/\/attempts\/(ra|la)\/submit$/.test(path)) { server.attempts += 1; server.order.push('attempt'); return { received: true, sealed: true }; }
    const section = path.match(/\/sections\/(\w+)\/submit$/)?.[1] as Skill | undefined;
    if (section) {
      server.order.push('submit');
      // The real server refuses a class section with more than five seconds left.
      if (mode === 'sequential' && !server.collected && server.left() > 5) throw Object.assign(new Error('early'), { status: 409 });
      if (!submitted(section)) { server.handed.push({ section, left: server.left(), body }); server.current += 1; opened = performance.now(); }
      return { id: 'sit-1', writing_submission: { task1: { text: body.task1_text }, task2: { text: body.task2_text } } };
    }
    if (path.endsWith('/flush-ack')) server.order.push('ack');
    return {};
  };
  (window as any).api = { get, getWith: get, post, postWith: post };
  return server;
}

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const realTimeout = globalThis.setTimeout;
const jump = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE);
const fire = (type: 'online' | 'offline') => act(async () => { window.dispatchEvent(new Event(type)); await vi.advanceTimersByTimeAsync(0); });
const seconds = () => { const [m, s] = screen.getByRole('timer').textContent!.match(/(\d+):(\d+)/)!.slice(1).map(Number); return m * 60 + s; };
const spoken = () => [...document.querySelectorAll('[aria-live="assertive"]')].map((node) => node.textContent).join('|');
const box = () => screen.getByLabelText('Answer for Task 1') as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });

let flushes: number;
/** The embedded player: answers each flush with "nothing unsaved". */
function answerFlushes() {
  const frame = document.querySelector('iframe') as HTMLIFrameElement;
  frame.contentWindow!.postMessage = ((data: any) => {
    if (data?.type !== 'mock-flush') return;
    flushes += 1;
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mock-flushed', section: /listening/.test(frame.src) ? 'listening' : 'reading', unsaved: 0 },
      origin: window.location.origin, source: frame.contentWindow,
    }));
  }) as typeof window.postMessage;
}
async function open(section: Skill, room = true) {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: room ? ['mock'] : [] };
  render(<MockExamRunner />);
  await pass(50);
  await act(async () => { await vi.dynamicImportSettled(); await new Promise((done) => { realTimeout(done, 5); }); });
  await pass(50);
  if (section !== 'writing') answerFlushes();
}
const correct = (server: ReturnType<typeof fakeServer>) => expect(Math.abs(seconds() - server.left())).toBeLessThanOrEqual(1);

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  vi.useFakeTimers();
  flushes = 0;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (window as any).api;
});

describe.each<[Skill, Mode, boolean]>([
  ['writing', 'sequential', true], ['reading', 'sequential', true], ['listening', 'sequential', true],
  ['reading', 'retake', true], ['writing', 'self-paced', true], ['reading', 'self-paced', true],
  ['writing', 'sequential', false], ['reading', 'retake', false],
])('%s, %s, new room %s: the clock moves seven minutes on with five left', (section, mode, room) => {
  it('sends and locks nothing, shows the right time again, and hands in once at the real end', async () => {
    const server = fakeServer(mode, [section], 300);
    await open(section, room);
    if (section === 'writing') type('before');
    await pass(2 * SECOND);
    jump(7);
    await pass(1500);
    correct(server);
    expect(server.order).toEqual([]);
    expect(flushes).toBe(0);
    if (section === 'writing') { expect(box().readOnly).toBe(false); type('before and after'); }
    await pass(280 * SECOND);
    expect(server.order).toEqual([]);
    correct(server);
    await pass(30 * SECOND);
    expect(server.handed).toHaveLength(1);
    expect(server.handed[0].left).toBeLessThanOrEqual(5);
    expect(server.handed[0].left).toBeGreaterThanOrEqual(-3);
    expect(server.attempts).toBe(section === 'writing' ? 0 : 1);
    if (section === 'writing') expect(server.handed[0].body.task1_text).toBe('before and after');
  });
});

it.each([7, -7])('the clock moves %d minutes in the middle: the right time is back at once, not at the next poll', async (minutes) => {
  const server = fakeServer('sequential', ['writing'], 2400);
  await open('writing');
  await pass(8_300);
  jump(minutes);
  await pass(1000);
  correct(server);
});

it('takes the time from every read, also when the number is the one it already had', async () => {
  const server = fakeServer('sequential', ['writing'], 2400);
  server.fixedLeft = 100;
  await open('writing');
  await pass(7_000);
  expect(seconds()).toBeLessThanOrEqual(94);
  await pass(1_700);
  expect(seconds()).toBeGreaterThanOrEqual(99);
});

it.each<Skill>(['writing', 'reading'])('%s: offline when a jumped clock says the time is up: nothing is locked for good, and the paper opens when the server answers', async (section) => {
  const server = fakeServer('retake', [section], 300);
  await open(section);
  if (section === 'writing') type('typed while online');
  await pass(500);
  server.network = false;
  await fire('offline');
  if (section === 'writing') type('typed while offline');
  jump(7);
  await pass(45 * SECOND);
  expect(server.order).toEqual([]);
  expect(flushes).toBe(0);
  server.network = true;
  await fire('online');
  await pass(12 * SECOND);
  expect(server.order).toEqual([]);
  correct(server);
  expect(screen.queryByText(/have not been submitted yet/)).toBeNull();
  if (section === 'writing') {
    expect(box().readOnly).toBe(false);
    expect(box().value).toBe('typed while offline');
    expect(server.drafts.at(-1)).toBe('typed while offline');
  }
  await pass(5 * MINUTE);
  expect(server.handed).toHaveLength(1);
});

it('the connection is back for one state read only: that read is enough to open the paper', async () => {
  const server = fakeServer('self-paced', ['writing'], 300);
  await open('writing');
  type('mine');
  await pass(500);
  const api = (window as any).api;
  const { get } = api;
  let answers = 0;
  const read = async (...args: any[]) => {
    if (answers <= 0) throw new TypeError('Failed to fetch');
    answers -= 1;
    return get(...args);
  };
  Object.assign(api, { get: read, getWith: read });
  jump(7);
  await pass(40 * SECOND);
  expect(box().readOnly).toBe(true);
  answers = 1;
  await pass(12 * SECOND);
  expect(answers).toBe(0);
  expect(box().readOnly).toBe(false);
  expect(box().value).toBe('mine');
  await pass(30 * SECOND);
  expect(server.order).toEqual([]);
  expect(box().readOnly).toBe(false);
  correct(server);
});

it('an invigilator collection while the question is out is not held up by it', async () => {
  const server = fakeServer('sequential', ['writing'], 300);
  await open('writing');
  type('mine');
  await pass(500);
  const api = (window as any).api;
  const { get } = api;
  let release: () => void = () => {};
  // The question hangs; the polls after it work and bring the collection.
  let hang = true;
  const read = async (...args: any[]) => {
    if (hang) { hang = false; await new Promise<void>((done) => { release = done; }); }
    return get(...args);
  };
  Object.assign(api, { get: read, getWith: read });
  jump(7);
  await pass(600);
  server.collected = true;
  await pass(12 * SECOND);
  expect(server.order).toEqual(['submit', 'ack']);
  expect(server.handed[0].body.task1_text).toBe('mine');
  await act(async () => { release(); });
  await pass(30 * SECOND);
  expect(server.order).toEqual(['submit', 'ack']);
});

it.each<Mode>(['sequential', 'self-paced'])('%s: the time running out hands in once', async (mode) => {
  const server = fakeServer(mode, ['reading'], 20);
  await open('reading');
  await pass(60 * SECOND);
  expect(server.handed).toHaveLength(1);
  expect(server.attempts).toBe(1);
});

it('never says "Time is up" on the way in, nor when the next section opens', async () => {
  const server = fakeServer('sequential', ['reading', 'writing'], 2940);
  const heard: string[] = [];
  const watch = new MutationObserver(() => { heard.push(spoken()); });
  watch.observe(document.body, { subtree: true, childList: true, characterData: true });
  await open('reading');
  await pass(3 * SECOND);
  expect(heard.join('|')).not.toMatch(/time is up/i);
  await pass(2940 * SECOND);
  expect(server.section()).toBe('writing');
  heard.length = 0;
  await pass(20 * SECOND);
  expect(screen.getByLabelText('Answer for Task 1')).toBeTruthy();
  expect(heard.join('|')).not.toMatch(/time is up/i);
  expect(spoken()).not.toMatch(/time is up/i);
  watch.disconnect();
});

it('a tab that lost the write right when the time seemed up does not hand in early once it has it back', async () => {
  const token = 'exam-room:writer:mock:sit-1';
  vi.stubGlobal('BroadcastChannel', class {
    onmessage: ((event: unknown) => void) | null = null;
    postMessage() {}
    close() {}
  });
  const server = fakeServer('self-paced', ['writing'], 300);
  await open('writing');
  type('mine');
  await pass(500);
  localStorage.setItem(token, JSON.stringify({ tabId: 'other-tab', at: Date.now() + 60 * MINUTE }));
  await pass(1_100);
  expect(screen.getByRole('button', { name: /Use this tab/ })).toBeTruthy();
  // Offline, so the submit that was held back is still waiting when the right returns.
  server.network = false;
  jump(7);
  await pass(5 * SECOND);
  // Taking the right reads the server again, so it needs the connection.
  localStorage.removeItem(token);
  server.network = true;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Use this tab/ })); });
  await pass(30 * SECOND);
  expect(server.order).toEqual([]);
  expect(box().readOnly).toBe(false);
  correct(server);
  vi.unstubAllGlobals();
});

it('self-paced: "Submit section" with time left hands in at once, as before', async () => {
  const server = fakeServer('self-paced', ['writing'], 300);
  await open('writing');
  type('mine');
  await pass(16 * SECOND); // the draft is saved, so the section can be submitted
  fireEvent.click(screen.getByRole('button', { name: 'Submit section' }));
  const confirm = [...screen.getByRole('alertdialog').querySelectorAll('button')].find((b) => /^Submit/.test(b.textContent || ''))!;
  await act(async () => { fireEvent.click(confirm); });
  await pass(500);
  expect(server.handed).toHaveLength(1);
  expect(server.handed[0].left).toBeGreaterThan(200);
  expect(server.handed[0].body.task1_text).toBe('mine');
});

function slowReads(delay: number) {
  const api = (window as any).api;
  const { get } = api;
  const slow = async (...args: any[]) => {
    const answer = await get(...args);
    await new Promise<void>((done) => { setTimeout(done, delay); });
    return answer;
  };
  Object.assign(api, { get: slow, getWith: slow });
}

it.each([5_500, 6_500])('every state read takes %d ms: the right time is back after one or two of them', async (delay) => {
  const server = fakeServer('sequential', ['writing'], 2400);
  await open('writing');
  slowReads(delay);
  await pass(500);
  jump(7);
  await pass(20 * SECOND);
  // An answer this slow is itself some seconds old.
  expect(Math.abs(seconds() - server.left())).toBeLessThanOrEqual(8);
});

it('every state read takes six seconds after the clock jumped: a collection and the next section still arrive', async () => {
  const server = fakeServer('sequential', ['writing', 'reading'], 2400);
  await open('writing');
  type('mine');
  slowReads(6_000);
  await pass(500);
  jump(7);
  await pass(3 * SECOND);
  server.collected = true;
  // Second by second, so that every answer reaches the page as it comes.
  for (let i = 0; i < 20 && !server.handed.length; i += 1) await pass(SECOND);
  expect(server.handed.map((item) => item.body.task1_text)).toEqual(['mine']);
  server.collected = false; // the invigilator opens the next section
  for (let i = 0; i < 25; i += 1) await pass(SECOND);
  expect(document.querySelector('iframe')?.src).toMatch(/reading/);
});

/** Every state read hangs from now on, except the ones let through. */
function holdReads(pick: (index: number) => boolean) {
  const api = (window as any).api;
  const { get } = api;
  let index = 0;
  const read = async (...args: any[]) => {
    index += 1;
    if (pick(index)) await new Promise(() => {});
    return get(...args);
  };
  Object.assign(api, { get: read, getWith: read });
}

it.each([['old room', false], ['new room', true]])('%s: a state read that never comes back does not keep the clock wrong', async (_name, room) => {
  const server = fakeServer('sequential', ['writing'], 2400);
  await open('writing', room as boolean);
  holdReads((index) => index === 1); // the poll at 8 s
  await pass(9 * SECOND);
  jump(-7);
  await pass(40 * SECOND);
  correct(server);
});

describe.each([['old room', false], ['new room', true]])('%s: the question about the time gets no answer', (_name, room) => {
  it('the clock had jumped and the real end comes meanwhile: the poll answers instead, and it is handed in once', async () => {
    const server = fakeServer('sequential', ['writing'], 12);
    await open('writing', room);
    type('every word');
    await pass(500);
    jump(7);
    holdReads((index) => index <= 2); // the read after the jump and the question
    await pass(40 * SECOND);
    expect(server.handed).toHaveLength(1);
    expect(server.handed[0].left).toBeLessThanOrEqual(5);
    expect(server.handed[0].body.task1_text).toBe('every word');
    await pass(60 * SECOND);
    expect(server.handed).toHaveLength(1);
  });

  it('it is given up after five seconds and asked again, not held for good', async () => {
    const server = fakeServer('self-paced', ['writing'], 7);
    await open('writing', room);
    type('every word');
    holdReads((index) => index <= 2); // the question at 7 s and the poll at 8 s
    await pass(20 * SECOND);
    expect(server.handed).toHaveLength(1);
    expect(server.handed[0].body.task1_text).toBe('every word');
  });
});

it('the last read already said the time is up: it is handed in without asking again', async () => {
  const server = fakeServer('sequential', ['writing'], 12);
  await open('writing', false);
  type('every word');
  await pass(8_500); // the poll at 8 s says four seconds
  holdReads(() => true);
  await pass(4 * SECOND);
  expect(server.order).toEqual(['submit']);
});
