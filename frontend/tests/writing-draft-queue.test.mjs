import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDraftQueue, saveDraftRevision } from '../lib/writing-draft-queue.mjs';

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

test('each save is handed the reply of the one before it', async () => {
  const queue = createDraftQueue();
  const seen = [];
  const send = async (text, previous) => { seen.push([text, previous]); return 'reply to ' + text; };
  const job = { accountId: 'u1', assignmentId: 'a1', send };
  const first = queue.save({ ...job, text: 'one' });
  await queue.save({ ...job, text: 'two' });
  await first;
  await queue.save({ ...job, text: 'three' });
  assert.deepEqual(seen, [['one', null], ['two', 'reply to one'], ['three', null]]);
});

const changed = (updated_at) => Object.assign(new Error('changed'), { status: 409, code: 'draft_changed', detail: { code: 'draft_changed', updated_at } });

test('a save names the revision exactly as the server wrote it, and follows draft_changed', async () => {
  const sent = [];
  const reply = await saveDraftRevision({
    text: 'newest', base: '2026-12-23T10:00:00.000001+00:00',
    patch: async (body) => {
      sent.push(body);
      if (sent.length === 1) throw changed('2026-12-23T10:00:00.123456+00:00');
      if (sent.length === 2) throw changed(null);
      return 'saved';
    },
  });
  assert.equal(reply, 'saved');
  assert.deepEqual(sent.map((body) => body.base_updated_at), [
    '2026-12-23T10:00:00.000001+00:00', '2026-12-23T10:00:00.123456+00:00', null,
  ]);
  assert.ok(sent.every((body) => body.draft_text === 'newest'));
});

test('draft_changed is tried a limited number of times; any other refusal is final', async () => {
  let calls = 0;
  await assert.rejects(saveDraftRevision({ text: 'x', base: null, patch: async () => { calls += 1; throw changed('r' + calls); } }));
  assert.equal(calls, 4);
  calls = 0;
  const closed = Object.assign(new Error('closed'), { status: 409, code: null });
  await assert.rejects(saveDraftRevision({ text: 'x', base: null, patch: async () => { calls += 1; throw closed; } }), closed);
  assert.equal(calls, 1);
});
