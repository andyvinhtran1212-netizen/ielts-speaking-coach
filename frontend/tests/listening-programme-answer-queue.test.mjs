import assert from 'node:assert/strict';
import test from 'node:test';

import { createProgrammeAnswerDraftStore, createProgrammeAnswerWriteQueue, createProgrammeResaveSchedule, createProgrammeSaveStatusTracker, isTransientSaveError, programmeAnswerFlushEntries } from '../lib/listening-programme-answer-queue.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('submit skips untouched questions but flushes a cleared answer in the same attempt', () => {
  const questions = [{ q_num: 1 }, { q_num: 2 }, { q_num: 3 }];
  assert.deepEqual(programmeAnswerFlushEntries(questions, {}), []);
  assert.deepEqual(programmeAnswerFlushEntries(questions, { 1: 'B', 3: '' }), [
    { qNum: 1, value: 'B' }, { qNum: 3, value: '' },
  ]);
  assert.deepEqual(programmeAnswerFlushEntries(questions, { 2: 'C', 99: 'stale' }), [
    { qNum: 2, value: 'C' },
  ]);
});

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}

test('restores a textarea draft before its debounce can fire', () => {
  const storage = memoryStorage();
  createProgrammeAnswerDraftStore(storage, 'attempt-1').remember(7, 'draft response');

  assert.deepEqual(createProgrammeAnswerDraftStore(storage, 'attempt-1').load(), {
    7: 'draft response',
  });
});

test('keeps an immediate checkbox draft until its delayed PATCH succeeds', async () => {
  const storage = memoryStorage();
  const drafts = createProgrammeAnswerDraftStore(storage, 'attempt-2');
  let release;
  const queue = createProgrammeAnswerWriteQueue(async (qNum, value) => {
    await new Promise((resolve) => { release = resolve; });
    drafts.clearIfCurrent(qNum, value);
  });

  drafts.remember(9, 'A, C');
  const saving = queue.enqueue(9, 'A, C');
  await tick();
  assert.deepEqual(createProgrammeAnswerDraftStore(storage, 'attempt-2').load(), { 9: 'A, C' });

  release();
  await saving;
  assert.deepEqual(drafts.load(), {});
});

test('an older PATCH completion cannot clear a newer local edit', () => {
  const storage = memoryStorage();
  const drafts = createProgrammeAnswerDraftStore(storage, 'attempt-3');
  drafts.remember(4, 'older');
  drafts.remember(4, 'newer');

  drafts.clearIfCurrent(4, 'older');
  assert.deepEqual(drafts.load(), { 4: 'newer' });
});

test('serializes one question and flushes the latest answer before submit', async () => {
  const calls = [];
  const releases = [];
  const queue = createProgrammeAnswerWriteQueue((qNum, value) => {
    calls.push({ qNum, value });
    return new Promise((resolve) => releases.push(resolve));
  });

  const first = queue.enqueue(1, 'A').catch(() => undefined);
  const second = queue.enqueue(1, 'B').catch(() => undefined);
  await tick();
  assert.deepEqual(calls, [{ qNum: 1, value: 'A' }], 'the delayed first PATCH must be the only active write');

  let flushed = false;
  const flush = queue.flush([{ qNum: 1, value: 'B' }]).then(() => { flushed = true; });
  releases[0]();
  await first;
  await tick();
  assert.deepEqual(calls, [{ qNum: 1, value: 'A' }, { qNum: 1, value: 'B' }]);
  assert.equal(flushed, false);

  releases[1]();
  await second;
  await tick();
  assert.deepEqual(calls, [
    { qNum: 1, value: 'A' },
    { qNum: 1, value: 'B' },
    { qNum: 1, value: 'B' },
  ], 'the submit flush must run after the older PATCHes and persist the visible value last');
  assert.equal(flushed, false, 'submit must remain blocked until its final PATCH resolves');

  releases[2]();
  await flush;
  assert.equal(flushed, true);
});

test('a failed autosave does not prevent the final flush retry', async () => {
  const calls = [];
  const queue = createProgrammeAnswerWriteQueue(async (_qNum, value) => {
    calls.push(value);
    if (value === 'old') throw new Error('transient');
  });

  await assert.rejects(queue.enqueue(2, 'old'), /transient/);
  await queue.flush([{ qNum: 2, value: 'latest' }]);
  assert.deepEqual(calls, ['old', 'latest']);
});

test('keeps one failed question visible after a later question saves first', () => {
  const tracker = createProgrammeSaveStatusTracker();
  const first = tracker.begin(1);
  const second = tracker.begin(2);

  assert.equal(second.status, 'saving');
  assert.equal(tracker.succeed(second.token), 'saving');
  assert.equal(tracker.fail(first.token), 'error');
  assert.equal(tracker.status(), 'error');
});

test('a successful final flush clears earlier per-question failures', () => {
  const tracker = createProgrammeSaveStatusTracker();
  const autosave = tracker.begin(1);
  assert.equal(tracker.fail(autosave.token), 'error');

  const flush = tracker.beginFlush();
  assert.equal(flush.status, 'saving');
  assert.equal(tracker.finishFlush(flush.token), 'saved');
});

function scheduleHarness(t, { delays = [10, 20, 30], online = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const seen = { runs: 0, waiting: false, online };
  const schedule = createProgrammeResaveSchedule({
    delays, run: () => { seen.runs += 1; }, isOnline: () => seen.online, onWaiting: (waiting) => { seen.waiting = waiting; },
  });
  return { schedule, seen };
}

test('545: re-saves after growing waits and stops at the cap', (t) => {
  const { schedule, seen } = scheduleHarness(t);
  for (const [index, delay] of [10, 20, 30].entries()) {
    schedule.failed();
    assert.equal(seen.waiting, true);
    t.mock.timers.tick(delay - 1);
    assert.equal(seen.runs, index);
    t.mock.timers.tick(1);
    assert.equal(seen.runs, index + 1);
  }
  schedule.failed();
  assert.equal(seen.waiting, false);
  t.mock.timers.tick(100000);
  assert.equal(seen.runs, 3);
});

test('545: several failures share one timer; the network returning runs at once and starts the count over', (t) => {
  const { schedule, seen } = scheduleHarness(t, { delays: [10] });
  schedule.failed();
  schedule.failed();
  schedule.runNow();
  assert.equal(seen.runs, 1);
  t.mock.timers.tick(1000);
  assert.equal(seen.runs, 1, 'the waiting timer went with the immediate run');
  schedule.failed();
  t.mock.timers.tick(10);
  assert.equal(seen.runs, 2);
});

test('545: a run that starts is no longer waiting, by timer or at once', (t) => {
  const { schedule, seen } = scheduleHarness(t, { delays: [10, 20] });
  schedule.failed();
  t.mock.timers.tick(10);
  assert.deepEqual([seen.runs, seen.waiting], [1, false]);
  schedule.failed();
  assert.equal(seen.waiting, true);
  schedule.runNow();
  assert.deepEqual([seen.runs, seen.waiting], [2, false]);
});

test('545: offline spends no try; stop() cancels what was waiting', (t) => {
  const { schedule, seen } = scheduleHarness(t, { delays: [10], online: false });
  schedule.failed();
  t.mock.timers.tick(1000);
  assert.deepEqual([seen.runs, seen.waiting], [0, false]);
  seen.online = true;
  schedule.failed();
  schedule.stop();
  t.mock.timers.tick(1000);
  assert.deepEqual([seen.runs, seen.waiting], [0, false]);
});

test('545: another answer getting through reopens the count only for a failure that could work later', (t) => {
  const { schedule, seen } = scheduleHarness(t, { delays: [10] });
  schedule.progress();
  t.mock.timers.tick(10);
  assert.equal(seen.runs, 0);
  schedule.failed();
  t.mock.timers.tick(10);
  schedule.failed();
  schedule.progress();
  t.mock.timers.tick(10);
  assert.equal(seen.runs, 2);
});

test('545: a refusal the server would repeat is not transient', () => {
  for (const status of [400, 401, 403, 404, 409, 422]) assert.equal(isTransientSaveError({ status }), false);
  for (const error of [new TypeError('Failed to fetch'), { status: 408 }, { status: 429 }, { status: 503 }]) assert.equal(isTransientSaveError(error), true);
});

test('545: only failed questions without a newer write in flight are retryable, and a failed flush is split', () => {
  const tracker = createProgrammeSaveStatusTracker();
  const first = tracker.begin(1);
  const second = tracker.begin(2);
  tracker.fail(first.token);
  assert.deepEqual(tracker.retryable(), [1]);
  tracker.begin(1);
  assert.deepEqual(tracker.retryable(), []);
  tracker.fail(second.token);
  assert.deepEqual(tracker.retryable(), [2]);

  const flushed = createProgrammeSaveStatusTracker();
  const flush = flushed.beginFlush();
  assert.deepEqual(flushed.retryable(), []);
  flushed.fail(flush.token);
  flushed.splitFlushFailure([1, 2]);
  assert.deepEqual(flushed.retryable(), [1, 2]);
  flushed.succeed(flushed.begin(1).token);
  assert.equal(flushed.succeed(flushed.begin(2).token), 'saved');
});
