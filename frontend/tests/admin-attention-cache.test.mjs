// Item 161 (ADMIN-ATTENTION-DEDUP-1, D-471): the shared /admin/attention read.
// The seven cases of plan 1.1 T3, plus the no-account path.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { readAttention, resetAttentionCache, TTL_MS } from '../lib/admin-attention-cache.mjs';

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
  const { load, calls } = loader({ n: 1 });
  const [a, b] = await Promise.all([readAttention({ load, userId: 'u1' }), readAttention({ load, userId: 'u1' })]);
  assert.equal(calls.length, 1);
  assert.deepEqual(a, { n: 1 });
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
  calls[0].resolve({ n: 2 });
  assert.deepEqual(await second, { n: 2 });
  assert.equal(calls.length, 1);
  // The answer was kept although the first caller left.
  assert.deepEqual(await readAttention({ load, userId: 'u1' }), { n: 2 });
  assert.equal(calls.length, 1);
});

test('a failure is not cached: the next read asks again', async () => {
  const { load, calls } = loader(new Error('503'), { n: 3 });
  await assert.rejects(readAttention({ load, userId: 'u1' }), /503/);
  assert.deepEqual(await readAttention({ load, userId: 'u1' }), { n: 3 });
  assert.equal(calls.length, 2);
});

test('another account never reuses the answer or the request', async () => {
  const { load, calls } = loader({ who: 'a' }, { who: 'b' });
  assert.deepEqual(await readAttention({ load, userId: 'admin-a' }), { who: 'a' });
  assert.deepEqual(await readAttention({ load, userId: 'admin-b' }), { who: 'b' });
  assert.equal(calls.length, 2);
  // While A's request is still running, B does not join it.
  const slow = loader();
  const a = readAttention({ load: slow.load, userId: 'admin-a', fresh: true });
  const b = readAttention({ load: slow.load, userId: 'admin-c', fresh: false });
  assert.equal(slow.calls.length, 2);
  slow.calls[0].resolve({ who: 'a2' });
  slow.calls[1].resolve({ who: 'b2' });
  assert.deepEqual([await a, await b], [{ who: 'a2' }, { who: 'b2' }]);
});

test('fresh (Làm mới, Tải lại dòng này) always makes a new request, even with one running or cached', async () => {
  const { load, calls } = loader({ n: 1 });
  await readAttention({ load, userId: 'u1' });
  const running = loader();
  const pending = readAttention({ load: running.load, userId: 'u1', fresh: true });
  const again = readAttention({ load: running.load, userId: 'u1', fresh: true });
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(running.calls.length, 2);
  running.calls[0].resolve({ n: 2 });
  running.calls[1].resolve({ n: 3 });
  assert.deepEqual([await pending, await again], [{ n: 2 }, { n: 3 }]);
  // The cache now holds the newest fresh answer for the sidebar.
  assert.deepEqual(await readAttention({ load, userId: 'u1' }), { n: 3 });
});

test('an older request that lands after a fresh one does not overwrite it', async () => {
  const old = loader();
  const first = readAttention({ load: old.load, userId: 'u1' });
  const newer = loader({ n: 'new' });
  assert.deepEqual(await readAttention({ load: newer.load, userId: 'u1', fresh: true }), { n: 'new' });
  old.calls[0].resolve({ n: 'old' });
  assert.deepEqual(await first, { n: 'old' }); // its own caller still gets its answer
  const unused = loader({ n: 'unused' });
  assert.deepEqual(await readAttention({ load: unused.load, userId: 'u1' }), { n: 'new' });
  assert.equal(unused.calls.length, 0);
});

test('after 30 seconds the next read asks again', async () => {
  let clock = 1_000;
  const now = () => clock;
  const { load, calls } = loader({ n: 1 }, { n: 2 });
  await readAttention({ load, userId: 'u1', now });
  clock += TTL_MS - 1;
  assert.deepEqual(await readAttention({ load, userId: 'u1', now }), { n: 1 });
  assert.equal(calls.length, 1);
  clock += 1;
  assert.deepEqual(await readAttention({ load, userId: 'u1', now }), { n: 2 });
  assert.equal(calls.length, 2);
  assert.equal(TTL_MS, 30_000);
});

test('without an account id nothing is shared or kept', async () => {
  const { load, calls } = loader({ n: 1 }, { n: 2 });
  await Promise.all([readAttention({ load }), readAttention({ load })]);
  assert.equal(calls.length, 2);
});

test('a fresh read hands its own signal to the transport; a shared read hands none', async () => {
  const seen = [];
  const load = async (signal) => { seen.push(signal); return { n: 1 }; };
  const mine = new AbortController();
  await readAttention({ load, userId: 'u1', fresh: true, signal: mine.signal });
  resetAttentionCache();
  await readAttention({ load, userId: 'u1', signal: new AbortController().signal });
  assert.equal(seen[0], mine.signal);
  assert.equal(seen[1], undefined);
});
