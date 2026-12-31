// Mục 976: the device clock is changed while a Reading paper is open.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const STARTED = Date.parse('2026-12-15T00:00:00Z');
const paper = {
  test_id: 'test-1', title: 'Reading Test', time_limit_minutes: 60, total_questions: 1,
  passages: [{ passage_order: 1, title: 'Passage', body_markdown: 'Passage text' }],
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who?' }],
};

// The server's clock runs on the monotonic clock, so it never sees a change of the device clock.
let serverZero = 0;
const serverMs = () => serverZero + performance.now();
const spent = () => serverMs() - STARTED;

type Net = 'ok' | 'down' | 'hang' | 'no-time';
let net: Net;
let submitNet: 'ok' | 'down';
let boots: number;
let submits: { at: number; body: any }[];
let stored: boolean;
let saved: string[];
/** Everything the server was sent: saves and the submit. */
const sent = () => JSON.stringify([saved, submits.map(({ body }) => body)]);

// The room is a lazy chunk: loading it takes real time, whatever the fake clock says.
const realTimeout = globalThis.setTimeout;
const settle = () => act(async () => { await new Promise((done) => { realTimeout(done, 20); }); await vi.advanceTimersByTimeAsync(20); });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const jump = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE);
const clock = () => screen.getByRole('timer').textContent;
const seconds = () => { const [m, s] = clock()!.match(/(\d+):(\d+)/)!.slice(1).map(Number); return m * 60 + s; };
const serverLeft = () => Math.round((60 * MINUTE - spent()) / SECOND);
const box = () => screen.getByLabelText<HTMLInputElement>('Answer 1');
const locked = () => box().readOnly || box().disabled || Boolean(box().closest('fieldset')?.disabled);
const type = (value: string) => fireEvent.change(box(), { target: { value } });

async function enter(room: boolean, minutesLeft: number) {
  vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'production', examRoomSurfaces: room ? ['reading'] : [] });
  serverZero = STARTED + (60 - minutesLeft) * MINUTE - performance.now();
  vi.setSystemTime(serverMs());
  render(<ReadingExamSession />);
  await settle();
  fireEvent.click(screen.getByRole('button', { name: room ? 'Continue' : 'Resume test' }));
  await settle();
  expect(Math.abs(seconds() - minutesLeft * 60)).toBeLessThanOrEqual(1);
  expect(locked()).toBe(false);
}

beforeAll(async () => {
  await import('@/app/(authed-reading-player)/reading/exam/session/reading-exam-room');
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  net = 'ok'; submitNet = 'ok'; boots = 0; submits = []; stored = false; saved = [];
  window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1');
  localStorage.clear();
  sessionStorage.clear();
  // One tab, no other to ask: the write right is granted at once.
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('renderMarkdown', (text: string) => `<p>${text}</p>`);
  vi.stubGlobal('api', {
    getWith: vi.fn(async (url: string) => {
      if (url.split('?')[0].endsWith('/review')) {
        if (net === 'down' || !stored) throw new Error('none');
        return { status: 'submitted', attempt_id: 'attempt-1', review: [] };
      }
      if (!url.split('?')[0].endsWith('/boot')) return {};
      boots += 1;
      if (net === 'down') throw new Error('offline');
      if (net === 'hang') return new Promise(() => {});
      return {
        test: paper,
        in_progress: stored ? null : {
          attempt_id: 'attempt-1', started_at: new Date(STARTED).toISOString(), time_limit_minutes: 60, answers: [],
          renderer_affinity: 'next', submit_deadline_passed: spent() > 65 * MINUTE,
          ...(net === 'no-time' ? {} : { server_now: new Date(serverMs()).toISOString() }),
        },
      };
    }),
    postWith: vi.fn(async (url: string, body: any) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (!url.endsWith('/submit')) return { attempt_id: 'attempt-1' };
      if (submitNet === 'down') throw new Error('offline');
      submits.push({ at: spent(), body });
      stored = true;
      return { attempt_id: 'attempt-1', score: 1, max_score: 1, per_question: [] };
    }),
    patchWith: vi.fn(async (_url: string, body: { q_num: number }) => {
      if (net === 'down') throw new Error('offline');
      saved.push(JSON.stringify(body));
      return { attempt_id: 'attempt-1', q_num: body.q_num };
    }),
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe.each([['new room', true], ['old room', false]] as const)('%s', (_name, room) => {
  it.each([7, -7])('shows the server time again within a second when the device clock moves %d minutes', async (minutes) => {
    await enter(room, 40);
    jump(minutes);
    await pass(1100);
    expect(Math.abs(seconds() - serverLeft())).toBeLessThanOrEqual(1);
    const read = boots;
    await pass(30 * SECOND);
    expect(Math.abs(seconds() - serverLeft())).toBeLessThanOrEqual(1);
    expect(boots).toBe(read);
  });

  it('does not submit when the clock moves past the end with five minutes left, and submits once at the real end', async () => {
    await enter(room, 5);
    type('before');
    jump(7);
    await pass(1100);
    expect(submits).toHaveLength(0);
    expect(locked()).toBe(false);
    expect(Math.abs(seconds() - serverLeft())).toBeLessThanOrEqual(1);
    type('after');
    await pass(4 * MINUTE);
    expect(submits).toHaveLength(0);
    await pass(2 * MINUTE);
    expect(submits).toHaveLength(1);
    expect(Math.abs(submits[0].at - 60 * MINUTE)).toBeLessThanOrEqual(3 * SECOND);
    expect(sent()).toContain('after');
  });

  it('submits at the server\'s end when the clock was moved back with five minutes left', async () => {
    await enter(room, 5);
    jump(-7);
    await pass(5 * MINUTE + 5 * SECOND);
    expect(submits).toHaveLength(1);
    expect(Math.abs(submits[0].at - 60 * MINUTE)).toBeLessThanOrEqual(3 * SECOND);
  });

  // The two endpoints can fail on their own: the time cannot be read while a submit would still be taken.
  it.each([['down', 7], ['hang', 7], ['no-time', 7], ['down', -7]] as const)(
    'the time cannot be read (%s) while a submit would get through: a jump of %d minutes does not move the end', async (how, minutes) => {
      await enter(room, 5);
      net = how;
      jump(minutes);
      for (let turn = 0; turn < 8; turn += 1) {
        await pass(30 * SECOND);
        expect(submits).toHaveLength(0);
        expect(locked()).toBe(false);
        expect(Math.abs(seconds() - serverLeft())).toBeLessThanOrEqual(1);
      }
      type('after');
      await pass(MINUTE + 8 * SECOND);
      expect(submits).toHaveLength(1);
      expect(submits[0].at).toBeGreaterThanOrEqual(60 * MINUTE - 3 * SECOND);
      expect(submits[0].at).toBeLessThanOrEqual(60 * MINUTE + 7 * SECOND);
      expect(sent()).toContain('after');
    });

  it('adds up small steps', async () => {
    await enter(room, 40);
    for (let step = 0; step < 3; step += 1) { jump(1.5 / 60); await pass(SECOND); }
    await pass(1100);
    expect(Math.abs(seconds() - serverLeft())).toBeLessThanOrEqual(2);
    expect(boots).toBeGreaterThan(1);
  });

  it.each(['hang', 'down', 'no-time'] as const)('at the real end it still submits within five seconds when the question gets no usable answer (%s)', async (how) => {
    await enter(room, 1);
    await pass(MINUTE - 2 * SECOND);
    type('kept');
    net = how;
    await pass(2 * SECOND);
    if (how === 'hang') {
      expect(submits).toHaveLength(0);
      expect(locked()).toBe(true);
      type('too late');
    }
    await pass(6 * SECOND);
    expect(submits).toHaveLength(1);
    expect(submits[0].at - 60 * MINUTE).toBeLessThanOrEqual(7 * SECOND);
    expect(sent()).toContain('kept');
    expect(sent()).not.toContain('too late');
  });

  it('tries a failed clock read again every five seconds until it gets the time', async () => {
    await enter(room, 40);
    net = 'down';
    jump(7);
    await pass(21 * SECOND);
    expect(boots).toBeGreaterThanOrEqual(4);
    expect(boots).toBeLessThanOrEqual(7);
    net = 'ok';
    await pass(6 * SECOND);
    expect(Math.abs(seconds() - serverLeft())).toBeLessThanOrEqual(1);
  });

  it('spaces out the reads when the server sends no time', async () => {
    await enter(room, 40);
    net = 'no-time';
    const before = boots;
    jump(7);
    await pass(2 * MINUTE);
    expect(boots - before).toBeLessThanOrEqual(5);
  });

  it('switching tabs reads the paper at most once a minute', async () => {
    await enter(room, 40);
    const before = boots;
    for (let turn = 0; turn < 10; turn += 1) { document.dispatchEvent(new Event('visibilitychange')); await pass(SECOND); }
    expect(boots).toBe(before);
    await pass(MINUTE);
    document.dispatchEvent(new Event('visibilitychange'));
    await pass(100);
    document.dispatchEvent(new Event('visibilitychange'));
    await pass(100);
    expect(boots).toBe(before + 1);
  });
});

describe('new room: after an automatic submit that failed', () => {
  it('one minute left, seven minutes jumped, offline for twenty seconds: the paper stays open', async () => {
    await enter(true, 1);
    net = 'down'; submitNet = 'down';
    jump(7);
    await pass(20 * SECOND);
    expect(submits).toHaveLength(0);
    expect(locked()).toBe(false);
    net = 'ok'; submitNet = 'ok';
    act(() => { window.dispatchEvent(new Event('online')); });
    await pass(6 * SECOND);
    expect(submits).toHaveLength(0);
    expect(locked()).toBe(false);
    expect(Math.abs(seconds() - serverLeft())).toBeLessThanOrEqual(1);
    await pass(MINUTE);
    expect(submits).toHaveLength(1);
    expect(Math.abs(submits[0].at - 60 * MINUTE)).toBeLessThanOrEqual(3 * SECOND);
  });

  it('"Try again" asks for the time first', async () => {
    await enter(true, 1);
    // The read answers without a time, so the submit goes out as before and is not confirmed.
    net = 'no-time'; submitNet = 'down';
    // In steps: each submit waits for a real digest, which one long jump of the fake clock would starve.
    for (let turn = 0; turn < 12; turn += 1) await pass(30 * SECOND);
    const again = screen.getByRole('button', { name: /try again/i });
    net = 'ok'; submitNet = 'ok';
    // The server gives this attempt twenty more minutes.
    serverZero -= 20 * MINUTE;
    fireEvent.click(again);
    await pass(200);
    expect(submits).toHaveLength(0);
    expect(locked()).toBe(false);
    expect(Math.abs(seconds() - serverLeft())).toBeLessThanOrEqual(1);
  });

  it('says "Time is up" at the real end, not when the clock jumps', async () => {
    await enter(true, 1);
    net = 'hang';
    await pass(MINUTE + 2 * SECOND);
    const said = () => [...document.querySelectorAll('[aria-live="assertive"]')].map((node) => node.textContent).join('|');
    expect(said()).toMatch(/time is up/i);
    cleanup();
    net = 'ok';
    vi.setSystemTime(serverMs());
    await enter(true, 5);
    jump(7);
    await pass(1500);
    expect(said()).not.toMatch(/time is up/i);
  });
});

describe('the answer to the question comes too late', () => {
  it('old room: a submit the learner pressed meanwhile wins and is the only one', async () => {
    await enter(false, 5);
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    let answer: (value: unknown) => void = () => {};
    const getWith = window.api.getWith as ReturnType<typeof vi.fn>;
    getWith.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    jump(7);
    await pass(1100);
    fireEvent.click(screen.getByRole('button', { name: 'Submit answers' }));
    await pass(100);
    expect(submits).toHaveLength(1);
    await act(async () => { answer({ test: paper, in_progress: null }); });
    await pass(10 * SECOND);
    expect(submits).toHaveLength(1);
  });
});
