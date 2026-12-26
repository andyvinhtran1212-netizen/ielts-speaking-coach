// Item 161 (ADMIN-ATTENTION-DEDUP-1, D-471): the shared /admin/attention read.
// The seven cases of plan 1.1 T3, plus the no-account path.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { noteAttentionAccount, readAttention, resetAttentionCache, TTL_MS } from '../lib/admin-attention-cache.mjs';

// A body normalizeAttention accepts (only such bodies are kept), tagged for the asserts.
const B = (tag) => ({ queues: {}, ops_week: {}, tag });

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function loader(...answers) {
  const calls = [];
  const load = () => {
    const d = deferred();
    calls.push(d);
    const next = answers.shift();
    if (next instanceof Error) d.reject(next);
    else if (next !== undefined) d.resolve(next);
    return d.promise;
  };
  return { load, calls };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => resetAttentionCache());

test('two callers at the same time make one request and get the same body', async () => {
  const { load, calls } = loader(B(1));
  const [a, b] = await Promise.all([readAttention({ load, userId: 'u1' }), readAttention({ load, userId: 'u1' })]);
  assert.equal(calls.length, 1);
  assert.deepEqual(a, B(1));
  assert.equal(a, b);
});

test('an aborted caller gets AbortError; the shared request and the other caller go on', async () => {
  const { load, calls } = loader();
  const gone = new AbortController();
  const first = readAttention({ load, userId: 'u1', signal: gone.signal });
  const second = readAttention({ load, userId: 'u1' });
  await tick();
  gone.abort();
  await assert.rejects(first, { name: 'AbortError' });
  calls[0].resolve(B(2));
  assert.deepEqual(await second, B(2));
  assert.equal(calls.length, 1);
  // The answer was kept although the first caller left.
  assert.deepEqual(await readAttention({ load, userId: 'u1' }), B(2));
  assert.equal(calls.length, 1);
});

test('a failure is not cached: the next read asks again', async () => {
  const { load, calls } = loader(new Error('503'), B(3));
  await assert.rejects(readAttention({ load, userId: 'u1' }), /503/);
  assert.deepEqual(await readAttention({ load, userId: 'u1' }), B(3));
  assert.equal(calls.length, 2);
});

test('another account never reuses the answer or the request', async () => {
  const { load, calls } = loader(B('a'), B('b'));
  assert.deepEqual(await readAttention({ load, userId: 'admin-a' }), B('a'));
  assert.deepEqual(await readAttention({ load, userId: 'admin-b' }), B('b'));
  assert.equal(calls.length, 2);
  // While A's request is still running, B does not join it.
  const slow = loader();
  const a = readAttention({ load: slow.load, userId: 'admin-a', fresh: true });
  const b = readAttention({ load: slow.load, userId: 'admin-c', fresh: false });
  assert.equal(slow.calls.length, 2);
  slow.calls[0].resolve(B('a2'));
  slow.calls[1].resolve(B('b2'));
  assert.deepEqual([await a, await b], [B('a2'), B('b2')]);
});

test('fresh (Làm mới, Tải lại dòng này) always makes a new request, even with one running or cached', async () => {
  const { load, calls } = loader(B(1));
  await readAttention({ load, userId: 'u1' });
  const running = loader();
  const pending = readAttention({ load: running.load, userId: 'u1', fresh: true });
  const again = readAttention({ load: running.load, userId: 'u1', fresh: true });
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(running.calls.length, 2);
  running.calls[0].resolve(B(2));
  running.calls[1].resolve(B(3));
  assert.deepEqual([await pending, await again], [B(2), B(3)]);
  // The cache now holds the newest fresh answer for the sidebar.
  assert.deepEqual(await readAttention({ load, userId: 'u1' }), B(3));
});

test('an older request that lands after a fresh one does not overwrite it', async () => {
  const old = loader();
  const first = readAttention({ load: old.load, userId: 'u1' });
  const newer = loader(B('new'));
  assert.deepEqual(await readAttention({ load: newer.load, userId: 'u1', fresh: true }), B('new'));
  old.calls[0].resolve(B('old'));
  assert.deepEqual(await first, B('old')); // its own caller still gets its answer
  const unused = loader(B('unused'));
  assert.deepEqual(await readAttention({ load: unused.load, userId: 'u1' }), B('new'));
  assert.equal(unused.calls.length, 0);
});

test('after 30 seconds the next read asks again', async () => {
  let clock = 1_000;
  const now = () => clock;
  const { load, calls } = loader(B(1), B(2));
  await readAttention({ load, userId: 'u1', now });
  clock += TTL_MS - 1;
  assert.deepEqual(await readAttention({ load, userId: 'u1', now }), B(1));
  assert.equal(calls.length, 1);
  clock += 1;
  assert.deepEqual(await readAttention({ load, userId: 'u1', now }), B(2));
  assert.equal(calls.length, 2);
  assert.equal(TTL_MS, 30_000);
});

test('without an account id nothing is shared or kept', async () => {
  const { load, calls } = loader(B(1), B(2));
  await Promise.all([readAttention({ load }), readAttention({ load })]);
  assert.equal(calls.length, 2);
});

test('a fresh read hands its own signal to the transport; a shared read hands none', async () => {
  const seen = [];
  const load = async (signal) => { seen.push(signal); return B(1); };
  const mine = new AbortController();
  await readAttention({ load, userId: 'u1', fresh: true, signal: mine.signal });
  resetAttentionCache();
  await readAttention({ load, userId: 'u1', signal: new AbortController().signal });
  assert.equal(seen[0], mine.signal);
  assert.equal(seen[1], undefined);
});

test('the transport gets an owner check bound to the account; a session of another account is refused and not kept', async () => {
  let check;
  const load = async (_signal, assertSessionOwner) => { check = assertSessionOwner; assertSessionOwner('admin-b'); return B('b-data'); };
  await assert.rejects(readAttention({ load, userId: 'admin-a' }), { name: 'SessionOwnerMismatchError' });
  assert.throws(() => check(null), { name: 'SessionOwnerMismatchError' });
  assert.doesNotThrow(() => check('admin-a'));
  const next = loader(B('a-data'));
  assert.deepEqual(await readAttention({ load: next.load, userId: 'admin-a' }), B('a-data'));
  assert.equal(next.calls.length, 1); // the refused answer was not reused
});

test('an account change drops the kept answer and a slow answer of the old account is never kept', async () => {
  const slowA = loader();
  const pendingA = readAttention({ load: slowA.load, userId: 'admin-a' });
  noteAttentionAccount('admin-b');           // the session changed while A's read waits
  slowA.calls[0].resolve(B('a-late'));
  assert.deepEqual(await pendingA, B('a-late')); // A's own caller may get it; nothing else does
  const forB = loader(B('b'));
  assert.deepEqual(await readAttention({ load: forB.load, userId: 'admin-b' }), B('b'));
  assert.equal(forB.calls.length, 1);
  // Back to A within 30 s: A's late answer was not kept, so A asks again.
  const againA = loader(B('a-new'));
  assert.deepEqual(await readAttention({ load: againA.load, userId: 'admin-a' }), B('a-new'));
  assert.equal(againA.calls.length, 1);
  // And the owner check of a request sent before the change now refuses.
  let check;
  const capture = async (_s, assertSessionOwner) => { check = assertSessionOwner; return B('x'); };
  await readAttention({ load: capture, userId: 'admin-a', fresh: true });
  noteAttentionAccount(null);
  assert.throws(() => check('admin-a'), { name: 'SessionOwnerMismatchError' });
});

test('a wrong-shaped 200 is returned to its caller but never reused', async () => {
  const { load, calls } = loader({ queues: [] }, B('good'));
  assert.deepEqual(await readAttention({ load, userId: 'u1' }), { queues: [] });
  assert.deepEqual(await readAttention({ load, userId: 'u1' }), B('good'));
  assert.equal(calls.length, 2);
});
