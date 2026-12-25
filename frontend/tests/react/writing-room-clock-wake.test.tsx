// Mục 1012 WRITING-CLOCK-WAKE-RETRY-1: after a sleep the clock asks the server again soon, not half a minute later.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createWritingRoomController, type RoomHost } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room-controller';

const TIMER = '/api/writing/my-assignments/asg-1/timer';
const fail = (status?: number) => () => Promise.reject(Object.assign(new Error('failed'), status ? { status } : {}));
const say = (seconds: number, is_expired = false) => () => Promise.resolve({ time_remaining_seconds: seconds, is_expired });
const hang = () => new Promise<never>(() => {});

let answers: Array<() => Promise<unknown>>;
let fallback: () => Promise<unknown>;
let asked: number[];
let start: number;
let submits: number;
let room: ReturnType<typeof createWritingRoomController>;

async function open(remaining = 3000) {
  const api = {
    getWith: (path: string) => {
      expect(path).toBe(TIMER);
      asked.push(Math.round((Date.now() - start) / 1000));
      return (answers.shift() ?? fallback)();
    },
    postWith: async () => { submits += 1; return { assignment_id: 'asg-1' }; },
    patchWith: async () => ({ assignment_id: 'asg-1' }),
  };
  const host: RoomHost = {
    api, accountId: 'user-1', isDead: () => false,
    preflight: async () => ({ kind: 'ready', timer: null, data: {
      assignment: { id: 'asg-1', name: 'Bài thử', writing_prompts: { task_type: 'task2' } }, draft: { draft_text: 'one' },
      timer: { is_timed: true, time_limit_minutes: 60, time_remaining_seconds: remaining },
    } }),
    reconcile: async () => null, refreshLists: async () => {}, pageNotice: () => {}, runSpellCheck: async () => [], storage: () => window.localStorage,
  };
  room = createWritingRoomController(host, 'asg-1', () => {});
  room.start();
  room.setWriteRight(true);
  await vi.advanceTimersByTimeAsync(0);
  start = Date.now();
}
const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);
/** The wall clock moves, the page's timers do not: what a sleeping laptop does. */
const sleep = (seconds: number) => { vi.setSystemTime(Date.now() + seconds * 1000); start += seconds * 1000; };
const shown = () => room.getSnapshot().remainingSeconds;

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  answers = []; asked = []; submits = 0; fallback = say(3000);
  (window as any).WritingSubmitReceipt = {
    read: () => null, begin: (_a: string, _b: string, essayText: string) => ({ essayText, requestId: 'r-1' }),
    normalizeAck: () => ({ isFlagged: false }), remove: () => {},
  };
});
afterEach(() => { room.dispose(); vi.useRealTimers(); window.localStorage.clear(); });

it('wakes without a connection: asks every 5 seconds until answered, then every 30', async () => {
  await open(3000);
  sleep(300);
  answers = [fail(), fail(503), fail(), say(2700)];
  await pass(1);
  expect(asked).toEqual([1]);
  await pass(16);
  expect(asked).toEqual([1, 6, 11, 16]);
  expect(shown()).toBeGreaterThan(2690);
  expect(shown()).toBeLessThanOrEqual(2700);
  await pass(28);
  expect(asked).toHaveLength(4);
  await pass(1);
  expect(asked).toEqual([1, 6, 11, 16, 46]);
});

it('a question that never comes back counts as failed after 8 seconds, with no second one meanwhile', async () => {
  await open();
  sleep(300);
  answers = [hang, say(2700)];
  await pass(13);
  expect(asked).toEqual([1]);
  await pass(1);
  expect(asked).toEqual([1, 14]);
});

it('an answer after its 8 seconds is dropped, even one that says the time is up', async () => {
  let late: (value: unknown) => void = () => {};
  await open(3000);
  sleep(300);
  answers = [() => new Promise((ok) => { late = ok; }), hang];
  await pass(10);
  late({ time_remaining_seconds: 0, is_expired: true });
  await pass(1);
  expect(shown()).toBe(3000 - 11);
  expect(room.getSnapshot().locked).toBe(false);
  expect(submits).toBe(0);
});

it('the connection comes back: asks at once, and only once', async () => {
  await open(3000);
  sleep(300);
  answers = [fail(), say(2700)];
  await pass(2);
  window.dispatchEvent(new Event('online'));
  window.dispatchEvent(new Event('online'));
  await pass(0);
  expect(asked).toEqual([1, 2]);
  expect(shown()).toBe(2700);
});

it('401 opens the sign-in path and asks no more', async () => {
  await open();
  answers = [fail(401)];
  await pass(31);
  expect(room.getSnapshot().session).toBe('expired');
  window.dispatchEvent(new Event('online'));
  await pass(120);
  expect(asked).toHaveLength(1);
});

it.each([403, 404])('%i keeps the 30-second pace', async (status) => {
  await open();
  answers = [fail(status)];
  await pass(59);
  expect(asked).toEqual([30]);
  await pass(1);
  expect(asked).toEqual([30, 60]);
});

it('a closed room asks nothing more', async () => {
  await open();
  answers = [fail()];
  await pass(30);
  room.dispose();
  window.dispatchEvent(new Event('online'));
  await pass(120);
  expect(asked).toHaveLength(1);
});

it('time up on the server still submits once', async () => {
  await open();
  answers = [say(0, true)];
  await pass(31);
  expect(submits).toBe(1);
  expect(room.getSnapshot().locked).toBe(true);
});
