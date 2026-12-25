// Item 569 (D-674), exam room only: a submit that ran out of retries while the
// connection was lost goes out once more when it returns, and the Writing boxes
// stay locked until the server has the text. The real runner, a fake server.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('sitting=sit-1') }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';

type Skill = 'writing' | 'reading' | 'listening';
type Mode = 'sequential' | 'retake' | 'self-paced';

const ROOT = '/api/mock-exams/sittings/sit-1';
const T = '2026-12-22T10:00:00Z';
const BOX = 'Answer for Task 1';
const WAITING = 'Connection lost. Your answers are still on this page. Keep this tab open: they will be submitted when the connection returns.';
const NOT_SUBMITTED = /Your answers have not been submitted yet/;
const CLOSED = /This section was closed by our server/;
const SAYS_SUBMITTED = /Your test has been submitted|Section submitted|Test submitted/;

function fakeServer(section: Skill, mode: Mode, timeLeft: number) {
  const opened = Date.now();
  const server = {
    network: true,
    /** Reads work but every submit is answered with this status. */
    submitStatus: null as number | null,
    collected: false,
    submittedAt: null as string | null,
    kept: { task1: 'Server draft', task2: '' },
    /** Requests that reached the wire or tried to, in seconds since the page opened. */
    sends: [] as { at: number; body: any }[],
    drafts: [] as any[],
    order: [] as string[],
    submit: (_body: any) => {},
  };
  const seconds = () => Math.round((Date.now() - opened) / 100) / 10;
  const wire = () => { if (!server.network) throw new TypeError('Failed to fetch'); };
  const get = async () => {
    wire();
    const left = Math.max(0, timeLeft - Math.floor((Date.now() - opened) / 1000));
    const own = mode === 'retake' || mode === 'self-paced';
    return structuredClone({
      sitting: {
        id: 'sit-1', user_id: 'learner-1', status: 'lrw_in_progress',
        reading_attempt_id: 'ra', listening_attempt_id: 'la',
        [`${section}_submitted_at`]: server.submittedAt,
        writing_submission: {
          task1: { text: server.kept.task1, submitted_at: server.submittedAt },
          task2: { text: server.kept.task2, submitted_at: server.submittedAt },
        },
      },
      exam: { reading_title: 'Mock Exam 01', reading_test_code: 'rt', listening_test_id: 'lt', writing_minutes: 60, review_sla_days: 3 },
      exam_mode: own ? 'retake' : 'sequential', assigned_skills: own ? [section] : null,
      active_section: own && server.submittedAt ? 'not_started' : section,
      collected_section: server.collected ? section : null,
      section_time_left_seconds: server.collected || server.submittedAt ? null : left,
      section_duration_seconds: 3600,
      self_paced: mode === 'self-paced' ? {
        state: server.submittedAt ? 'submitted' : 'in_progress', started_at: T, expected_end_at: T,
        current_section: server.submittedAt ? null : section, starts_in_seconds: 0, gap_seconds: 0, open_until: null, total_seconds: 3600,
        sections: [{ section, status: server.submittedAt ? 'submitted' : 'in_progress', started_at: T, ends_at: T }],
      } : null,
    });
  };
  const post = async (path: string, body: any) => {
    if (path === `${ROOT}/writing`) {
      server.drafts.push(body);
      wire();
      if (server.collected || server.submittedAt) throw Object.assign(new Error('collected'), { status: 409 });
      server.kept = { task1: body.task1_text, task2: body.task2_text };
      return {};
    }
    const domain = /\/attempts\/(ra|la)\/submit$/.test(path);
    if (domain || path === `${ROOT}/sections/writing/submit`) server.sends.push({ at: seconds(), body });
    wire();
    if (domain) {
      if (server.submitStatus) throw Object.assign(new Error('refused'), { status: server.submitStatus });
      return { received: true, sealed: true };
    }
    if (path === `${ROOT}/sections/${section}/submit`) {
      if (server.submitStatus) throw Object.assign(new Error('refused'), { status: server.submitStatus });
      if (!server.submittedAt) {
        server.submittedAt = T;
        if (section === 'writing') server.kept = { task1: body.task1_text, task2: body.task2_text };
      }
      server.order.push('submit');
      return {
        id: 'sit-1',
        writing_submission: { task1: { text: server.kept.task1 }, task2: { text: server.kept.task2 } },
      };
    }
    if (path.endsWith('/flush-ack')) server.order.push('ack');
    return {};
  };
  (window as any).api = { get, getWith: get, post, postWith: post };
  return server;
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const fire = (type: 'online' | 'offline') => act(async () => {
  window.dispatchEvent(new Event(type));
  await vi.advanceTimersByTimeAsync(0);
});

async function open(section: Skill) {
  render(<MockExamRunner />);
  await advance(50);
  await act(async () => { await vi.dynamicImportSettled(); });
  await advance(50);
  if (section === 'writing') return;
  // The embedded player: answers every flush with "nothing unsaved".
  const frame = document.querySelector('iframe') as HTMLIFrameElement;
  frame.contentWindow!.postMessage = ((data: any) => {
    if (data?.type !== 'mock-flush') return;
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mock-flushed', section, unsaved: 0 }, origin: window.location.origin, source: frame.contentWindow,
    }));
  }) as typeof window.postMessage;
}
const box = () => screen.getByLabelText(BOX) as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const text = () => document.body.textContent || '';

/** Without Web Locks the tab guard keeps the write right as a token both tabs can see. */
const TOKEN = 'exam-room:writer:mock:sit-1';
function tokenGuard() {
  vi.stubGlobal('BroadcastChannel', class {
    onmessage: ((event: unknown) => void) | null = null;
    postMessage() {}
    close() {}
  });
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, addEventListener() {}, removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  localStorage.clear();
  sessionStorage.clear();
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['mock'] };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (window as any).api;
});

/** The time runs out at 10 s, inside a 36-second outage from 4 s to 40 s. */
async function outageAcrossTheEnd(server: ReturnType<typeof fakeServer>) {
  await advance(3_900);
  server.network = false;
  await fire('offline');
  await advance(35_800);
}

describe.each<[Skill, Mode]>([
  ['writing', 'sequential'], ['reading', 'sequential'], ['listening', 'sequential'],
])('(a) %s, %s: the connection is lost for 36 seconds around the end', (section, mode) => {
  it('sends exactly once more when it returns, with every word', async () => {
    const server = fakeServer(section, mode, 10);
    await open(section);
    if (section === 'writing') type('Every last word');
    await outageAcrossTheEnd(server);
    const before = server.sends.length;
    // The end of the time asks the server first; with no answer nothing is sent or locked for good.
    expect(before).toBe(0);
    expect(text()).toContain(WAITING);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();

    server.network = true;
    await fire('online');
    await advance(20_000);
    expect(server.sends).toHaveLength(before + 1);
    expect(server.order).toEqual(['submit']);
    expect(server.submittedAt).toBe(T);
    if (section === 'writing') expect(server.kept.task1).toBe('Every last word');
    expect(text()).not.toContain('Connection lost');
  });
});

describe.each<Mode>(['self-paced', 'retake'])('(a) %s: the server closed the section during the outage', (mode) => {
  it('says it was closed, never that it was submitted, and sends nothing', async () => {
    const server = fakeServer('writing', mode, 10);
    await open('writing');
    type('Every last word');
    await outageAcrossTheEnd(server);
    const before = server.sends.length;
    server.submittedAt = T;
    server.network = true;
    await fire('online');
    await advance(20_000);
    expect(server.sends).toHaveLength(before);
    expect(text()).toMatch(CLOSED);
    expect(text()).not.toMatch(SAYS_SUBMITTED);
    expect(text()).not.toContain('Connection lost');
  });
});

it('(b) "online" before the server can be reached: a later state read still sends', async () => {
  const server = fakeServer('writing', 'sequential', 10);
  await open('writing');
  type('Every last word');
  await outageAcrossTheEnd(server);
  await fire('online');
  await advance(3_000);
  expect(server.sends).toHaveLength(0);
  expect(text()).toContain(WAITING);

  server.network = true;
  await advance(8_100);
  expect(server.sends).toHaveLength(1);
  expect(server.kept.task1).toBe('Every last word');
});

it('(c) back while the retries still run: nothing sent twice, and one more send after they run out', async () => {
  const server = fakeServer('writing', 'sequential', 4);
  await open('writing');
  type('Every last word');
  await advance(2_000);
  server.network = false;
  await fire('offline');
  await advance(4_000); // time up at 4 s; the retries are due at 6, 11 and 21 s
  server.network = true;
  server.submitStatus = 503;
  await fire('online');
  await advance(14_000);
  expect(server.sends.map((s) => Math.floor(s.at))).toEqual([11]); // the first two tries only asked for the time, offline

  await advance(1_500);
  expect(server.sends).toHaveLength(2);
  await advance(9_000);
  expect(server.sends).toHaveLength(3);
  await advance(60_000);
  expect(server.sends).toHaveLength(3);
  expect(text()).toMatch(NOT_SUBMITTED);
});

it('(d) the submit keeps failing with 500 while reads work: no send past the limit', async () => {
  const server = fakeServer('writing', 'sequential', 4);
  server.submitStatus = 500;
  await open('writing');
  type('Every last word');
  await advance(120_000);
  expect(server.sends).toHaveLength(4);
  expect(text()).toMatch(NOT_SUBMITTED);
  expect(text()).not.toContain(WAITING);
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

it('(e) collected after the submit ran out of retries: the same text is submitted before the acknowledgement, with no draft', async () => {
  const server = fakeServer('writing', 'sequential', 4);
  server.submitStatus = 500;
  await open('writing');
  type('Every last word');
  await advance(30_000);
  const drafts = server.drafts.length;
  server.submitStatus = null;
  server.collected = true;
  await advance(10_000);
  expect(server.sends).toHaveLength(5);
  expect(server.order).toEqual(['submit', 'ack']);
  expect(server.drafts).toHaveLength(drafts);
  expect(server.kept.task1).toBe('Every last word');
});

it('(f) a tab that lost the write right sends nothing when the connection returns', async () => {
  tokenGuard();
  const server = fakeServer('writing', 'sequential', 10);
  await open('writing');
  type('Every last word');
  await outageAcrossTheEnd(server);
  const before = server.sends.length;
  expect(localStorage.getItem(TOKEN)).toBeTruthy();
  localStorage.setItem(TOKEN, JSON.stringify({ tabId: 'other-tab', at: Date.now() + 3_600_000 }));
  await advance(1_100);
  expect(screen.getByRole('button', { name: /Use this tab/ })).toBeTruthy();

  server.network = true;
  await fire('online');
  await advance(30_000);
  expect(server.sends).toHaveLength(before);
  expect(text()).toContain(WAITING);

  // The other tab is gone: this one takes the right back, and its submit goes out once.
  localStorage.removeItem(TOKEN);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Use this tab/ })); });
  await advance(30_000);
  expect(server.sends).toHaveLength(before + 1);
  expect(server.kept.task1).toBe('Every last word');
});

it('(h) back online but the submit still fails: one send, then the learner decides', async () => {
  const server = fakeServer('writing', 'sequential', 10);
  await open('writing');
  type('Every last word');
  await outageAcrossTheEnd(server);
  server.network = true;
  server.submitStatus = 503;
  await fire('online');
  await advance(60_000);
  expect(server.sends).toHaveLength(1);
  expect(text()).toMatch(NOT_SUBMITTED);
  expect(text()).not.toContain(WAITING);

  server.submitStatus = null;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  await advance(100);
  expect(server.kept.task1).toBe('Every last word');
});

it('(i) the connection flaps five times in ten seconds: at most two sends in that time, and they stop', async () => {
  const server = fakeServer('writing', 'sequential', 10);
  await open('writing');
  type('Every last word');
  await outageAcrossTheEnd(server);
  const before = server.sends.length;
  server.submitStatus = 503;
  for (let i = 0; i < 5; i += 1) {
    server.network = true;
    await fire('online');
    await advance(1_000);
    server.network = false;
    await fire('offline');
    await advance(1_000);
  }
  expect(server.sends.length - before).toBe(2);

  // The last flap came after the second send, so it earns one more, then no more.
  server.network = true;
  await fire('online');
  await advance(120_000);
  expect(server.sends.length - before).toBe(3);
});

it('(k) self-paced: a failed "Submit section" keeps the box locked, and the text sent last is the text shown', async () => {
  const server = fakeServer('writing', 'self-paced', 1_500);
  await open('writing');
  type('OLD');
  await advance(16_000); // the draft is saved, so the section can be submitted
  server.submitStatus = 503;
  expect(box().readOnly).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Submit section' }));
  const dialog = screen.getByRole('alertdialog');
  const confirm = [...dialog.querySelectorAll('button')].find((b) => /^Submit/.test(b.textContent || ''))!;
  await act(async () => { fireEvent.click(confirm); });
  await advance(500);
  expect(box().readOnly).toBe(true);
  await advance(20_000);
  expect(box().readOnly).toBe(true);
  type('OLD plus NEW');
  expect(box().value).toBe('OLD');

  server.submitStatus = null;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  await advance(100);
  expect(server.sends.at(-1)!.body.task1_text).toBe('OLD');
  expect(server.kept.task1).toBe('OLD');
});

it('an outage only the state reads notice, with no browser event: each one earns one send', async () => {
  const server = fakeServer('writing', 'sequential', 10);
  await open('writing');
  type('Every last word');
  await advance(9_000);
  server.network = false;
  await advance(40_000);
  expect(server.sends).toHaveLength(0);
  expect(text()).toContain(WAITING);

  server.network = true;
  server.submitStatus = 503;
  await advance(30_000);
  expect(server.sends).toHaveLength(1);
  expect(text()).toMatch(NOT_SUBMITTED);

  server.network = false;
  await advance(20_000);
  expect(text()).toContain(WAITING);
  server.network = true;
  server.submitStatus = null;
  await advance(20_000);
  expect(server.sends).toHaveLength(2);
  expect(server.kept.task1).toBe('Every last word');
});

it('connection lost in the middle of the section: today\'s notice, and it goes when the connection is back', async () => {
  const server = fakeServer('writing', 'sequential', 1_500);
  await open('writing');
  server.network = false;
  await fire('offline');
  await advance(20_000);
  expect(text()).toMatch(/Connection lost/);
  expect(text()).not.toContain(WAITING);
  server.network = true;
  await fire('online');
  await advance(100);
  expect(text()).not.toMatch(/Connection lost/);
  expect(server.sends).toHaveLength(0);
});

it.each([['it works', true], ['it fails', false]] as const)('back online with a slow state read: nothing above the paper until it ends; %s', async (_name, works) => {
  const server = fakeServer('reading', 'sequential', 1_500);
  await open('reading');
  server.network = false;
  await fire('offline');
  await advance(1_000);
  expect(text()).not.toMatch(/Saving and submitting will retry/);
  server.network = true;
  const read = (window as any).api;
  const now = { ...read };
  const slow = async (...args: any[]) => {
    await new Promise((done) => { setTimeout(done, 2_500); });
    if (!works) throw new TypeError('Failed to fetch');
    return now.getWith(...args);
  };
  Object.assign(read, { get: slow, getWith: slow });
  await fire('online');
  await advance(2_000);
  expect(text()).not.toMatch(/saving and submitting will retry/);
  Object.assign(read, now);
  await advance(1_000);
  if (works) expect(text()).not.toMatch(/saving and submitting will retry/);
  else expect(text()).toMatch(/Connection lost\. Keep this tab open without reloading; saving and submitting will retry/);
});

it.each<Skill>(['reading', 'listening'])('%s: "Leave test" asks the paper to save and stay open; the submit at the end locks it', async (section) => {
  fakeServer(section, 'sequential', 10);
  await open(section);
  const frame = document.querySelector('iframe') as HTMLIFrameElement;
  const answer = frame.contentWindow!.postMessage as unknown as (data: any) => void;
  const flushes: any[] = [];
  frame.contentWindow!.postMessage = ((data: any) => {
    if (data?.type === 'mock-flush') flushes.push(data);
    answer(data);
  }) as typeof window.postMessage;
  fireEvent.click(screen.getByRole('button', { name: 'Leave test' }));
  await advance(50);
  expect(flushes).toEqual([{ type: 'mock-flush', resend: true, stay: true }]);
  await advance(11_000);
  expect(flushes.length).toBeGreaterThan(1);
  expect(flushes.slice(1).every((data) => data.stay === undefined)).toBe(true);
});

it.each<Skill>(['reading', 'listening'])('%s: a late answer to "Leave test" is not taken as the answer to the submit', async (section) => {
  const server = fakeServer(section, 'sequential', 10);
  await open(section);
  const frame = document.querySelector('iframe') as HTMLIFrameElement;
  const reply = (extra: object) => act(async () => {
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mock-flushed', section, unsaved: 0, ...extra }, origin: window.location.origin, source: frame.contentWindow,
    }));
    await vi.advanceTimersByTimeAsync(300);
  });
  const flushes: any[] = [];
  frame.contentWindow!.postMessage = ((data: any) => { if (data?.type === 'mock-flush') flushes.push(data); }) as typeof window.postMessage;
  await advance(9_000);
  fireEvent.click(screen.getByRole('button', { name: 'Leave test' }));
  await advance(2_000); // the time runs out while that save is still under way
  expect(flushes.map((data) => data.stay === true)).toEqual([true, false]);
  await reply({ stay: true });
  expect(server.sends).toHaveLength(0);
  await reply({});
  expect(server.sends).toHaveLength(1);
});

// Item 854 (D-1088): one request that never gets an answer, or a slow line.
type Match = (method: 'GET' | 'POST', path: string) => boolean;
/** `later` gets the real call and the abort signal, and decides when (or if) it reaches the server. */
function intercept(match: Match, later: (call: () => Promise<any>, signal?: AbortSignal) => Promise<any>, times = Infinity) {
  const { get, post } = (window as any).api;
  let left = times;
  const wrap = (method: 'GET' | 'POST', call: any, optionsAt: number) => (...args: any[]) => {
    if (left <= 0 || !match(method, args[0])) return call(...args);
    left -= 1;
    return later(() => Promise.resolve().then(() => call(...args)), args[optionsAt]?.signal);
  };
  (window as any).api = { get, post, getWith: wrap('GET', get, 2), postWith: wrap('POST', post, 3) };
}
const aborted = () => new DOMException('aborted', 'AbortError');
const swallowOnce = (match: Match) => intercept(match, (_call, signal) => new Promise((_resolve, reject) => {
  signal?.addEventListener('abort', () => reject(aborted()));
}), 1);
/** Reaches the server only after `ms`, and not at all when the page cancels it first. */
const slowBy = (ms: number, match: Match) => intercept(match, (call, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { call().then(resolve, reject); }, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(aborted()); });
}));
const steps = async (ms: number) => { for (let done = 0; done < ms; done += 100) await advance(100); };
const LAST = 'Every last word';
const isDraft: Match = (method, path) => method === 'POST' && path === `${ROOT}/writing`;
const isSubmit: Match = (method, path) => method === 'POST' && path.endsWith('/writing/submit');
const isAck: Match = (method, path) => method === 'POST' && path.endsWith('/flush-ack');
const isRead: Match = (method) => method === 'GET';

describe('854: one request is swallowed by the network', () => {
  it.each<[string, Match, number]>([
    ['the draft save before a collection', isDraft, 16_000],
    ['the submit of a collection', isSubmit, 3_000],
    ['the acknowledgement of a collection', isAck, 3_000],
    ['the state read just as it is collected', isRead, 3_000],
  ])('%s: every word is handed in within the 15 seconds the invigilator waits', async (_name, match, before) => {
    const server = fakeServer('writing', 'sequential', 1200);
    await open('writing');
    swallowOnce(match);
    type(LAST);
    await steps(before);
    server.collected = true;
    // Up to 8 seconds until a poll learns of it, then the 15.
    await steps(22_900);
    expect(server.kept.task1).toBe(LAST);
    expect(server.submittedAt).toBe(T);
    expect(server.order.at(-1)).toBe('ack');
  });

  it('the draft save, then the time runs out: the submit does not wait for it', async () => {
    const server = fakeServer('writing', 'sequential', 20);
    await open('writing');
    swallowOnce(isDraft);
    type(LAST);
    await steps(24_000);
    expect(server.submittedAt).toBe(T);
    expect(server.kept.task1).toBe(LAST);
  });
});

describe.each([5_000, 7_500])('854: a slow line, %i ms to the server', (ms) => {
  it('the time runs out: every word is in, and the page says it was submitted', async () => {
    const server = fakeServer('writing', 'sequential', 20);
    await open('writing');
    slowBy(ms, isSubmit);
    type(LAST);
    await steps(20_000 + ms + 1_500);
    expect(server.submittedAt).toBe(T);
    expect(server.kept.task1).toBe(LAST);
    await steps(30_000);
    expect(text()).not.toMatch(CLOSED);
    expect(text()).not.toMatch(NOT_SUBMITTED);
    expect(text()).toContain('Submitted');
  });

  it('collected by the invigilator: every word is in before the wait is over', async () => {
    const server = fakeServer('writing', 'sequential', 1200);
    await open('writing');
    slowBy(ms, isSubmit);
    type(LAST);
    await steps(3_000);
    server.collected = true;
    await steps(22_900);
    expect(server.kept.task1).toBe(LAST);
    expect(server.order).toContain('ack');
  });

  it('slow state reads: the page still learns of the collection and hands in', async () => {
    const server = fakeServer('writing', 'sequential', 1200);
    await open('writing');
    slowBy(ms, isRead);
    type(LAST);
    await steps(3_000);
    server.collected = true;
    await steps(60_000);
    expect(server.kept.task1).toBe(LAST);
    expect(server.order).toContain('ack');
  });
});

it('854: the server kept an older text than the one sent: the page never says it was submitted', async () => {
  const server = fakeServer('writing', 'sequential', 20);
  await open('writing');
  slowBy(5_000, isSubmit);
  type(LAST);
  await steps(21_000);
  // Closed with what it had before the slow submit reached it.
  server.submittedAt = T;
  server.kept = { task1: 'Server draft', task2: '' };
  await steps(30_000);
  expect(text()).toMatch(CLOSED);
});
