// EXAM-ROOM-SLOW-RESAVE-1 (item 1122): once the quick retries are used up, an
// answer that failed for a passing reason goes up by itself when the server is
// well again. The savers are run here with a fake server and fake time.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAttemptFlagCoordinator } from '@/lib/attempt-review-flags.mjs';
import { createListeningSaveCoordinator } from '@/lib/listening-test-controller.mjs';
import { createReadingSaveCoordinator } from '@/lib/reading-exam-controller.mjs';
import { createSaveQueue } from '@/lib/writing-exam-room-model.mjs';

const SLOW = 15_000;
const LONGEST_BEAT = SLOW * 1.2;
const status = (code: number) => Object.assign(new Error(`HTTP ${code}`), { status: code });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

type Answer = 'ok' | 'hang' | number;
function fakeServer() {
  const server = {
    now: 'ok' as Answer,
    perQuestion: new Map<number, Answer>(),
    saved: new Map<number, string>(),
    calls: [] as number[],
    open: 0,
    most: 0,
    save: async (qNum: number, value: string) => {
      server.calls.push(qNum);
      server.open += 1; server.most = Math.max(server.most, server.open);
      const reply = server.perQuestion.get(qNum) ?? server.now;
      try {
        if (reply === 'hang') await new Promise((_, reject) => { setTimeout(() => reject(new Error('gave up')), 60_000); });
        await new Promise((resolve) => { setTimeout(resolve, 20); });
        if (reply !== 'ok') throw status(reply as number);
        server.saved.set(qNum, value);
        return { q_num: qNum };
      } finally { server.open -= 1; }
    },
  };
  return server;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const ROOMS = [
  ['Reading', createReadingSaveCoordinator, 5],
  ['Listening', createListeningSaveCoordinator, 1],
] as const;

describe.each(ROOMS)('%s answers', (_name, create, atOnce) => {
  function open(options: Record<string, unknown> = {}) {
    const server = fakeServer();
    const saver: any = (create as any)({ save: server.save, slowRetryMs: SLOW, ...options });
    return { server, saver };
  }
  async function answerWhileDown(server: ReturnType<typeof fakeServer>, saver: any, count: number, reply: Answer = 503) {
    server.now = reply;
    for (let q = 1; q <= count; q += 1) saver.update(q, `answer ${q}`);
    await pass(8000);
    expect([...saver.snapshot().values()]).toEqual(Array(count).fill('failed'));
  }

  it.each([[5000, 9], [60_000, 1], [60_000, 9], [300_000, 9]])('down for %i ms, then well: all %i are sent, nobody presses anything', async (down, count) => {
    const { server, saver } = open();
    await answerWhileDown(server, saver, count);
    await pass(down);
    server.now = 'ok'; server.calls = [];
    await pass(LONGEST_BEAT);
    expect(server.calls.length).toBeGreaterThan(0);
    await pass(5000);
    expect(server.saved.size).toBe(count);
    expect(saver.snapshot().size).toBe(0);
    server.calls = [];
    await pass(60_000);
    expect(server.calls).toEqual([]);
  });

  it('40 unsaved answers cost one request a beat while the server is down, and stay marked failed', async () => {
    const { server, saver } = open();
    await answerWhileDown(server, saver, 40);
    server.calls = [];
    const seen = new Set<string>();
    saver.subscribe((snapshot: Map<number, string>) => { for (const value of snapshot.values()) seen.add(value); });
    await pass(150_000);
    expect(server.calls.length).toBeGreaterThanOrEqual(8);
    expect(server.calls.length).toBeLessThanOrEqual(13);
    expect(seen.has('retrying') || seen.has('pending')).toBe(false);
    server.now = 'ok'; server.most = 0;
    await pass(LONGEST_BEAT + 5000);
    expect(server.saved.size).toBe(40);
    expect(server.most).toBe(atOnce);
  });

  it('a server that stops answering and comes back: the next beat does not wait on top of the deadline', async () => {
    const { server, saver } = open();
    await answerWhileDown(server, saver, 3);
    server.now = 'hang';
    await pass(LONGEST_BEAT + 1000);
    const hanging = server.calls.length;
    server.now = 'ok';
    await pass(LONGEST_BEAT);
    expect(server.calls.length).toBeGreaterThan(hanging);
    await pass(5000);
    expect(server.saved.size).toBe(3);
  });

  it('sends the newest text, once', async () => {
    const { server, saver } = open();
    await answerWhileDown(server, saver, 2);
    await pass(20_000);
    server.now = 'ok';
    saver.update(1, 'changed');
    await pass(LONGEST_BEAT + 5000);
    expect(server.saved.get(1)).toBe('changed');
    expect(server.saved.get(2)).toBe('answer 2');
  });

  it.each([401, 403, 409, 422, 423])('a %i answer is not sent again on the beat, also after a passing failure', async (code) => {
    const { server, saver } = open();
    await answerWhileDown(server, saver, 2);
    server.perQuestion.set(1, code);
    server.now = 'ok';
    await pass(LONGEST_BEAT + 5000);
    expect(server.saved.size).toBe(1);
    server.calls = [];
    await pass(120_000);
    expect(server.calls).toEqual([]);
    expect(saver.snapshot().get(1)).toBe('failed');
  });

  it('one answer the server always breaks on does not keep the others back', async () => {
    const { server, saver } = open();
    await answerWhileDown(server, saver, 9);
    server.perQuestion.set(3, 500);
    server.now = 'ok';
    await pass(60_000);
    expect(server.saved.size).toBe(8);
    expect(saver.snapshot()).toEqual(new Map([[3, 'failed']]));
  });

  it('sends nothing while it may not, and goes on once it may', async () => {
    let may = false;
    const { server, saver } = open({ canSlowRetry: () => may });
    await answerWhileDown(server, saver, 3);
    server.now = 'ok'; server.calls = [];
    await pass(120_000);
    saver.retrySlowNow();
    await pass(1000);
    expect(server.calls).toEqual([]);
    expect(saver.snapshot().size).toBe(3);
    may = true;
    await pass(LONGEST_BEAT + 1000);
    expect(server.saved.size).toBe(3);
  });

  it('losing the right in the middle of a round ends it', async () => {
    let may = true;
    const { server, saver } = open({ canSlowRetry: () => may });
    await answerWhileDown(server, saver, 20);
    server.now = 'ok'; server.calls = [];
    saver.subscribe(() => { may = false; });
    await pass(60_000);
    expect(server.calls.length).toBe(1);
  });

  it('a page hidden while the server is down sends on its return, without waiting for a beat', async () => {
    const { server, saver } = open();
    server.now = 503;
    saver.update(1, 'kept');
    void saver.flush({ keepalive: true });
    await pass(1000);
    expect(saver.snapshot().get(1)).toBe('failed');
    server.now = 'ok';
    saver.retrySlowNow();
    await pass(100);
    expect(server.saved.get(1)).toBe('kept');
  });

  it('stops when the room closes, and is off unless asked for', async () => {
    for (const options of [{}, { slowRetryMs: undefined }]) {
      const { server, saver } = open(options);
      await answerWhileDown(server, saver, 3);
      if (!('slowRetryMs' in options)) saver.dispose();
      server.now = 'ok'; server.calls = [];
      await pass(120_000);
      saver.retrySlowNow();
      await pass(1000);
      expect(server.calls).toEqual([]);
    }
  });
});

it('Listening: an answer typed during the slow round goes in between the waiting ones', async () => {
  const server = fakeServer();
  const saver: any = createListeningSaveCoordinator({ save: server.save, slowRetryMs: SLOW, debounceMs: 0 } as any);
  server.now = 503;
  for (let q = 1; q <= 30; q += 1) saver.update(q, 'x');
  await pass(8000);
  server.now = 'ok'; server.calls = [];
  while (!server.calls.length) await pass(100);
  saver.update(40, 'typed now');
  await pass(3000);
  expect(server.saved.size).toBe(31);
  expect(server.calls.indexOf(40)).toBeLessThan(10);
});

it('review marks share the Listening saver and still wait for the learner', async () => {
  const write = vi.fn(async () => { throw status(503); });
  const flags: any = createAttemptFlagCoordinator({
    attemptId: 'a', read: async () => ({ attempt_id: 'a', protocol: 'question-cas-v1', review_flags: [] }), write,
  } as any);
  await flags.load();
  flags.update(1, true);
  await pass(5000);
  const calls = write.mock.calls.length;
  expect(calls).toBeGreaterThan(0);
  await pass(120_000);
  expect(write.mock.calls.length).toBe(calls);
});

describe('Writing draft', () => {
  function open(options: Record<string, unknown> = {}) {
    const box = { text: 'draft' };
    const server = { reply: 503 as Answer, saved: '', calls: 0 };
    const phases: string[] = [];
    const queue: any = createSaveQueue({
      getText: () => box.text, initialAcked: '', slowRetryMs: SLOW,
      onChange: (state: any) => { phases.push(state.phase); },
      isFatal: (err: any) => [401, 403, 409, 410].includes(err?.status),
      send: async (text: string) => {
        server.calls += 1;
        if (server.reply !== 'ok') throw status(server.reply as number);
        server.saved = text;
      },
      ...options,
    } as any);
    return { box, server, phases, queue };
  }

  it('a server that comes back gets the newest text; the phase stays failed until then', async () => {
    const { box, server, phases, queue } = open();
    queue.request();
    await pass(16_000);
    expect(queue.state.phase).toBe('failed');
    phases.length = 0; server.calls = 0;
    await pass(60_000);
    expect(server.calls).toBeGreaterThanOrEqual(3);
    expect(server.calls).toBeLessThanOrEqual(5);
    expect([...new Set(phases)]).toEqual(['failed']);
    box.text = 'draft, longer'; server.reply = 'ok';
    await pass(LONGEST_BEAT);
    expect(server.saved).toBe('draft, longer');
    expect(queue.state.phase).toBe('idle');
    expect(queue.isDirty()).toBe(false);
    server.calls = 0;
    await pass(60_000);
    expect(server.calls).toBe(0);
  });

  it('nobody waits for it: whenIdle resolves between two beats', async () => {
    const { queue } = open();
    queue.request();
    await pass(16_000);
    const done = vi.fn();
    void queue.whenIdle(60_000).then(done);
    await pass(0);
    expect(done).toHaveBeenCalled();
  });

  it.each([400, 401, 403, 404, 409, 422])('a %i answer is not sent again on the beat', async (code) => {
    const { server, queue } = open();
    server.reply = code;
    queue.request();
    await pass(20_000);
    server.calls = 0;
    await pass(120_000);
    expect(server.calls).toBe(0);
  });

  it('not while the room may not save, not after it closed, and off unless asked for', async () => {
    let may = false;
    const held = open({ canSlowRetry: () => may });
    const closed = open();
    const off = open({ slowRetryMs: undefined });
    for (const { queue } of [held, closed, off]) queue.request();
    await pass(16_000);
    closed.queue.stop();
    for (const { server } of [held, closed, off]) { server.calls = 0; server.reply = 'ok'; }
    await pass(60_000);
    expect([held, closed, off].map(({ server }) => server.calls)).toEqual([0, 0, 0]);
    may = true;
    held.queue.retrySlowNow();
    await pass(10);
    expect(held.server.saved).toBe('draft');
  });
});
