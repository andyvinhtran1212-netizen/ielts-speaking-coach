import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import wire from './fixtures/grammar-native-public-wire.json' with { type: 'json' };
import { normalizeQuizBank, validQuizProgress } from '../lib/quiz-player-model.mjs';
import { QuizProgressOutbox } from '../lib/quiz-progress-outbox.mjs';
import { SAVE_TIMEOUT_MS, isSaveTimeout, sendWithDeadline } from '../lib/send-with-deadline.mjs';

// VOCAB-SAVE-HANG-1: a save that hangs ends at its deadline, and the saves
// queued behind it do not each wait for a deadline of their own.
const settle = () => new Promise((resolve) => { setImmediate(resolve); });
const pass = async (seconds) => { await settle(); for (let i = 0; i < seconds; i += 1) { mock.timers.tick(1000); await settle(); } };
const never = () => new Promise(() => {});

function clock(t) {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
}

function quiz(post, extra = {}) {
  const waiting = [];
  let count = 0; let told = 0;
  const outbox = new QuizProgressOutbox({
    sessionId: 's', api: { post },
    engine: { drainBatch: () => {
      const word_stats = count > told ? [{ item_key: 'word', seen: count }] : [];
      told = count;
      return { attempts: waiting.splice(0), word_stats };
    } },
    ...extra,
  });
  return { outbox, answer: () => { count += 1; waiting.push({ client_id: `a${count}` }); return outbox.flush(false); } };
}

/** Seconds until `promise` settles, on the mocked clock. */
async function secondsUntil(promise, limit = 600) {
  let done = false;
  promise.then(() => { done = true; });
  await settle();
  for (let seconds = 0; seconds <= limit; seconds += 1) {
    if (done) return seconds;
    await pass(1);
  }
  throw new Error('did not settle');
}

test('one save: the deadline aborts that request once and leaves the run signal alone', async (t) => {
  clock(t);
  const run = new AbortController();
  let aborts = 0; let sent;
  const save = sendWithDeadline((signal) => { sent = signal; signal.addEventListener('abort', () => { aborts += 1; }); return never(); }, { parent: run.signal });
  const failed = save.catch((error) => error);
  await pass(SAVE_TIMEOUT_MS / 1000 - 1);
  assert.equal(sent.aborted, false);
  await pass(1);
  assert.equal(isSaveTimeout(await failed), true);
  run.abort();
  assert.equal(aborts, 1);
  assert.equal(sent.aborted, true);
});

test('leaving the run aborts the save in flight; that is not a timeout', async (t) => {
  clock(t);
  const run = new AbortController();
  const save = sendWithDeadline((signal) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }), { parent: run.signal });
  run.abort();
  const error = await save.catch((caught) => caught);
  assert.equal(error.name, 'AbortError');
  assert.equal(isSaveTimeout(error), false);
});

test('dead connection from question 1, 30 answers: the summary save ends within 31 s, then every answer is saved once', async (t) => {
  clock(t);
  let dead = true; const saved = [];
  const { outbox, answer } = quiz((_path, body) => {
    if (dead) return never();
    saved.push(...body.attempts.map((row) => row.client_id));
    return Promise.resolve({ ok: true });
  });
  for (let i = 0; i < 30; i += 1) void answer();
  const last = outbox.flush(true);
  assert.ok(await secondsUntil(last) <= 31);
  assert.equal(await last, false);
  assert.equal(outbox.timedOut, true);
  dead = false;
  assert.equal(await outbox.flush(true), true);
  assert.equal(outbox.timedOut, false);
  assert.deepEqual(saved, Array.from({ length: 30 }, (_, i) => `a${i + 1}`));
});

test('one hung save only: the saves queued behind it give up unsent and the forced one carries all', async (t) => {
  clock(t);
  const sizes = [];
  const { outbox, answer } = quiz((_path, body) => { sizes.push(body.attempts.length); return sizes.length === 1 ? never() : Promise.resolve({ ok: true }); });
  const background = Array.from({ length: 12 }, () => answer());
  const last = outbox.flush(true);
  assert.equal(await secondsUntil(last), 15);
  assert.equal(await last, true);
  assert.deepEqual(sizes, [12, 12]);
  assert.deepEqual(await Promise.all(background), Array(12).fill(false));
});

test('a background save queued after the timeout is sent again', async (t) => {
  clock(t);
  let posts = 0;
  const { answer } = quiz(() => { posts += 1; return posts === 1 ? never() : Promise.resolve({ ok: true }); });
  for (let i = 0; i < 5; i += 1) void answer();
  await pass(15);
  assert.equal(await answer(), true);
  assert.equal(posts, 2);
});

test('forced saves that have not started share one run and it takes the newest answer', async (t) => {
  clock(t);
  const sizes = [];
  let release;
  const { outbox, answer } = quiz((_path, body) => {
    sizes.push(body.attempts.map((row) => row.client_id));
    return sizes.length === 1 ? new Promise((resolve) => { release = () => resolve({ ok: true }); }) : Promise.resolve({ ok: true });
  });
  void answer();
  const online = outbox.flush(true);
  await settle();
  const relogin = outbox.flush(true);
  void answer();
  const exit = outbox.flush(true);
  release();
  assert.deepEqual(await Promise.all([online, relogin, exit]), [true, true, true]);
  assert.deepEqual(sizes, [['a1'], ['a2']]);
});

test('dead connection: online, signed in again, Thoát and summary together wait at most 31 s', async (t) => {
  clock(t);
  let posts = 0;
  const { outbox, answer } = quiz(() => { posts += 1; return never(); });
  for (let i = 0; i < 5; i += 1) void answer();
  await settle();
  const all = Promise.all([outbox.flush(true), outbox.flush(true), outbox.flush(true), outbox.flush(true)]);
  assert.ok(await secondsUntil(all) <= 31);
  assert.equal(posts, 2);
});

test('a server that takes 10 s still saves', async (t) => {
  clock(t);
  const { outbox, answer } = quiz(() => new Promise((resolve) => { setTimeout(() => resolve({ ok: true }), 10000); }));
  void answer();
  const save = outbox.flush(true);
  assert.equal(await secondsUntil(save), 10);
  assert.equal(await save, true);
});

test('a refusal that is not a timeout is told apart', async () => {
  const { outbox, answer } = quiz(async () => { throw Object.assign(new Error('down'), { status: 503 }); });
  void answer();
  assert.equal(await outbox.flush(true), false);
  assert.equal(outbox.timedOut, false);
});

test('managed bank: the same answers sent again are accepted when the server already has them', async (t) => {
  clock(t);
  const requests = wire.rows.flatMap((row) => row.requests);
  const row = requests.find((entry) => entry.method === 'POST' && entry.path.endsWith('/progress') && entry.status === 200);
  const read = requests.find((entry) => entry.method === 'GET' && entry.status === 200 && entry.response.bank?.id === row.response.grammar.bank_id);
  const bank = normalizeQuizBank(read.response, { expectedBankId: read.response.bank.id });
  const ids = []; let drained = false;
  const outbox = new QuizProgressOutbox({
    sessionId: 's',
    engine: { drainBatch: () => { if (drained) return {}; drained = true; return { ...structuredClone(row.request), attempts: [{ client_id: 'a1' }] }; } },
    api: { post: (_path, body) => {
      ids.push(body.attempts.map((attempt) => attempt.client_id));
      return ids.length === 1 ? never() : Promise.resolve({ ...row.response, attempts: 0 });
    } },
    validateAck: (value, payload) => validQuizProgress(value, bank.managed, payload),
  });
  const first = outbox.flush(true);
  await pass(15);
  assert.equal(await first, false);
  assert.equal(await outbox.flush(true), true);
  assert.equal(outbox.keepalivePayload(), null);
  assert.deepEqual(ids, [['a1'], ['a1']]);
});
