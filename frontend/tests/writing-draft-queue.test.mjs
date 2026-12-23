import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDraftQueue } from '../lib/writing-draft-queue.mjs';

// Item 703 (WRITING-DRAFT-SERIAL-1).
function harness() {
  const queue = createDraftQueue();
  const sent = [];
  const save = (text, { accountId = 'u1', assignmentId = 'a1', stops } = {}) => queue.save({
    accountId, assignmentId, text, stops,
    send: (value) => new Promise((resolve, reject) => sent.push({ accountId, assignmentId, text: value, resolve, reject })),
  });
  return { queue, sent, save, texts: () => sent.map((row) => row.text) };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('the first save starts in the same turn; only the newest waiting text follows it', async () => {
  const h = harness();
  const first = h.save('one');
  assert.deepEqual(h.texts(), ['one']);
  const second = h.save('two');
  const third = h.save('three');
  assert.deepEqual(await second, { status: 'replaced' });
  h.sent[0].resolve('ack 1');
  assert.deepEqual(await first, { status: 'saved', reply: 'ack 1', more: true });
  assert.deepEqual(h.texts(), ['one', 'three']);
  h.sent[1].resolve('ack 3');
  assert.deepEqual(await third, { status: 'saved', reply: 'ack 3', more: false });
});

test('a waiting text the server already has is not sent again, but is after a failure', async () => {
  const h = harness();
  void h.save('same');
  const again = h.save('same');
  h.sent[0].resolve('ack');
  assert.deepEqual(await again, { status: 'saved', reply: 'ack', more: false });
  assert.equal(h.sent.length, 1);

  const failing = h.save('next');
  const retry = h.save('next');
  h.sent[1].reject(new Error('offline'));
  assert.equal((await failing).status, 'failed');
  assert.deepEqual(h.texts(), ['same', 'next', 'next']);
  h.sent[2].resolve('ack');
  assert.equal((await retry).status, 'saved');
});

test('a failure that stops drops the waiting text', async () => {
  const h = harness();
  const first = h.save('one', { stops: () => true });
  const waiting = h.save('two');
  h.sent[0].reject(new Error('time is up'));
  assert.deepEqual(await waiting, { status: 'dropped' });
  assert.equal((await first).more, false);
  assert.equal(h.sent.length, 1);
});

test('a hold drops what waits and what comes during it, and says so once', async () => {
  const h = harness();
  void h.save('one');
  const waiting = h.save('two');
  const release = h.queue.hold('u1', 'a1');
  assert.deepEqual(await waiting, { status: 'dropped' });
  assert.deepEqual(await h.save('three'), { status: 'dropped' });
  h.sent[0].resolve('ack');
  await tick();
  assert.deepEqual(h.texts(), ['one']);
  assert.equal(release(), true);
  assert.equal(release(), false);
  void h.save('four');
  assert.deepEqual(h.texts(), ['one', 'four']);
});

test('assignments and accounts have their own lanes; keepOnly drops the others', async () => {
  const h = harness();
  void h.save('a1 first');
  void h.save('a2 first', { assignmentId: 'a2' });
  void h.save('other first', { accountId: 'u2' });
  assert.equal(h.sent.length, 3);
  const mine = h.save('a1 second');
  const theirs = h.save('other second', { accountId: 'u2' });
  h.queue.keepOnly('u1');
  assert.deepEqual(await theirs, { status: 'dropped' });
  h.queue.keepOnly(null);
  assert.deepEqual(await mine, { status: 'dropped' });
  h.sent.forEach((row) => row.resolve('ack'));
  await tick();
  assert.equal(h.sent.length, 3);
});

test('idle waits for the running save and the waiting one, but not for ever', async () => {
  const h = harness();
  await h.queue.idle('u1', 'a1', 60_000);
  void h.save('one');
  void h.save('two');
  let idle = false;
  const done = h.queue.idle('u1', 'a1', 60_000).then(() => { idle = true; });
  h.sent[0].resolve('ack');
  await tick();
  assert.equal(idle, false);
  h.sent[1].resolve('ack');
  await done;
  void h.save('stalled');
  await h.queue.idle('u1', 'a1', 5);
});
