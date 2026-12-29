// D-1740, EXAMROOM-0066 FR-017: the asking tab knows whether the other tab is silent
// or still holds answers it could not save, because closing it is safe only sometimes.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTabGuard } from '../lib/exam-room/tab-guard.mjs';
import { createListeningTabGuardController } from '../lib/listening-tab-guard-model.mjs';
import { fakeBrowser, fakeTimers, flushMicrotasks, MemoryStorage } from './fixtures/exam-room-fakes.mjs';

/** One browser in Web Locks mode or in the token fallback. */
function world(mode) {
  const browser = fakeBrowser();
  const timers = fakeTimers();
  const storage = new MemoryStorage();
  const open = (tabId, extra = {}) => {
    const states = [];
    const unsaved = [];
    const guard = createTabGuard({
      surface: 'reading', attemptKey: 'att-1', tabId,
      flush: async () => ({ secured: true }),
      reloadFromServer: async () => {},
      onChange: (s) => states.push(s),
      onOtherTabUnsaved: (v) => unsaved.push(v),
      locks: mode === 'locks' ? browser.locks : null,
      channelFactory: browser.channelFactory,
      storage: mode === 'token' ? storage : null,
      timers, now: timers.now, page: null, ...extra,
    });
    return { guard, states, unsaved };
  };
  return { browser, timers, storage, open };
}

/** The writer's flush ends when the test says so. */
function slowFlush() {
  const answers = [];
  const flush = () => new Promise((resolve) => { answers.push(resolve); });
  return { flush, asked: () => answers.length, refuse: () => answers.shift()({ secured: false, unsaved: 1 }) };
}

async function writerAndReader(w, extra) {
  const a = w.open('A', extra);
  a.guard.start();
  await flushMicrotasks();
  const b = w.open('B');
  b.guard.start();
  await w.timers.advance(300);
  assert.equal(a.guard.state, 'writer');
  assert.equal(b.guard.state, 'read-only');
  return { a, b };
}

for (const mode of ['locks', 'token']) {
  test(`${mode}: refused within 5 s: stuck, and the reason is told`, async () => {
    const w = world(mode);
    const { a, b } = await writerAndReader(w, { flush: async () => ({ secured: false, unsaved: 1 }) });
    b.guard.requestTakeover();
    await w.timers.advance(10);
    assert.equal(a.guard.state, 'writer');
    assert.equal(b.guard.state, 'stuck');
    assert.deepEqual(b.unsaved, [true]);
    assert.deepEqual(a.unsaved, [], 'the writing tab is not the one that asked');
  });

  test(`${mode}: no answer: stuck with no reason; a refusal at 14.8 s only adds the reason`, async () => {
    const w = world(mode);
    const slow = slowFlush();
    const { b } = await writerAndReader(w, { flush: slow.flush });
    b.guard.requestTakeover();
    await w.timers.advance(5200);
    assert.equal(b.guard.state, 'stuck');
    assert.deepEqual(b.unsaved, []);
    await w.timers.advance(9600);
    slow.refuse();
    await flushMicrotasks();
    assert.equal(b.guard.state, 'stuck');
    assert.deepEqual(b.unsaved, [true]);
    assert.equal(b.states.filter((s) => s === 'stuck').length, 1, 'stuck is reported once');
    assert.equal(b.guard.canWrite(), false);
  });

  test(`${mode}: ask, time out, Reload, ask again: the answer to the first ask still counts`, async () => {
    const w = world(mode);
    const slow = slowFlush();
    const { b } = await writerAndReader(w, { flush: slow.flush });
    b.guard.requestTakeover();
    await w.timers.advance(5200);
    b.guard.reload();
    await w.timers.advance(300);
    assert.equal(b.guard.state, 'read-only');
    b.guard.requestTakeover();
    await w.timers.advance(100);
    assert.equal(slow.asked(), 1, 'the busy writer did not start a second flush');
    assert.equal(b.guard.state, 'pending');
    slow.refuse();
    await flushMicrotasks();
    assert.equal(b.guard.state, 'stuck');
    assert.deepEqual(b.unsaved, [true]);
  });

  test(`${mode}: after Reload without asking again, a late refusal changes nothing`, async () => {
    const w = world(mode);
    const slow = slowFlush();
    const { b } = await writerAndReader(w, { flush: slow.flush });
    b.guard.requestTakeover();
    await w.timers.advance(5200);
    b.guard.reload();
    slow.refuse(); // while the first check is still asking
    await w.timers.advance(300);
    assert.equal(b.guard.state, 'read-only');
    assert.deepEqual(b.unsaved, []);
  });

  test(`${mode}: a third tab that never asked keeps its own state and reason`, async () => {
    const w = world(mode);
    const { b } = await writerAndReader(w, { flush: async () => ({ secured: false }) });
    const c = w.open('C');
    c.guard.start();
    await w.timers.advance(300);
    b.guard.requestTakeover();
    await w.timers.advance(10);
    assert.deepEqual(b.unsaved, [true]);
    assert.equal(c.guard.state, 'read-only');
    assert.deepEqual(c.unsaved, []);
  });

  test(`${mode}: the other tab closes, then Reload: this tab writes and the reason is gone`, async () => {
    const w = world(mode);
    const { a, b } = await writerAndReader(w, { flush: async () => ({ secured: false }) });
    b.guard.requestTakeover();
    await w.timers.advance(10);
    a.guard.stop();
    await flushMicrotasks();
    assert.equal(b.guard.state, 'stuck', 'never writes by itself');
    b.guard.reload();
    assert.deepEqual(b.unsaved, [true, false], 'cleared as soon as Reload is pressed');
    await w.timers.advance(300);
    assert.equal(b.guard.state, 'writer');
    assert.deepEqual(b.unsaved, [true, false]);
  });

  test(`${mode}: asking again clears the old reason until the next answer`, async () => {
    const w = world(mode);
    const slow = slowFlush();
    const { b } = await writerAndReader(w, { flush: slow.flush });
    b.guard.requestTakeover();
    await flushMicrotasks();
    slow.refuse();
    await flushMicrotasks();
    assert.deepEqual(b.unsaved, [true]);
    b.guard.requestTakeover();
    assert.deepEqual(b.unsaved, [true, false]);
    await w.timers.advance(5200);
    assert.equal(b.guard.state, 'stuck');
    assert.deepEqual(b.unsaved, [true, false], 'silent this time');
  });
}

/** Lets a test post as another tab would. */
function otherTab(w) {
  const channel = w.browser.channelFactory();
  return () => channel.postMessage({ type: 'handover-refused', key: 'reading:att-1', from: 'other' });
}

test('stuck because the browser refused the lock: an answer from another tab does not explain it', async () => {
  for (const refuse of [() => { throw new Error('SecurityError'); }, () => Promise.reject(new Error('SecurityError'))]) {
    const w = world('locks');
    const locks = { request: (_n, opts, cb) => (opts.ifAvailable ? Promise.resolve(cb(null)) : refuse()) };
    const b = w.open('B', { locks });
    b.guard.start();
    await w.timers.advance(300);
    b.guard.requestTakeover();
    await flushMicrotasks();
    assert.equal(b.guard.state, 'stuck');
    otherTab(w)();
    await flushMicrotasks();
    assert.deepEqual(b.unsaved, []);
  }
});

test('token fallback: stuck because storage refused the token is not explained by another tab', async () => {
  const w = world('token');
  const { a, b } = await writerAndReader(w);
  const post = otherTab(w);
  b.guard.requestTakeover();
  w.storage.setItem = () => { throw new Error('quota'); };
  await w.timers.advance(200);
  assert.equal(a.guard.state, 'read-only');
  assert.equal(b.guard.state, 'stuck');
  post();
  await flushMicrotasks();
  assert.deepEqual(b.unsaved, []);
});

test('load-failed, writer and a stopped tab ignore a late refusal', async () => {
  const w = world('locks');
  const post = otherTab(w);
  let fail = true;
  const { a } = await writerAndReader(w);
  const c = w.open('C', { reloadFromServer: async () => { if (fail) throw new Error('offline'); } });
  c.guard.start();
  await w.timers.advance(300);
  c.guard.requestTakeover();
  await w.timers.advance(10);
  assert.equal(a.guard.state, 'read-only');
  assert.equal(c.guard.state, 'load-failed');
  post();
  await flushMicrotasks();
  assert.equal(c.guard.state, 'load-failed');
  fail = false;
  c.guard.reload();
  await w.timers.advance(300);
  assert.equal(c.guard.state, 'writer');
  post();
  await flushMicrotasks();
  assert.equal(c.guard.state, 'writer');
  c.guard.stop();
  post();
  await flushMicrotasks();
  assert.deepEqual(c.unsaved, []);
});

test('Listening room: the late reason has its own channel, so nothing is reported as a new state', async () => {
  const w = world('locks');
  const slow = slowFlush();
  const snapshots = [];
  const unsaved = [];
  const make = (tabId, flush) => createListeningTabGuardController({
    attemptKey: 'att-1', tabId, flush, reloadFromServer: async () => {},
    onChange: (snap) => { if (tabId === 'B') snapshots.push(snap); },
    onOtherTabUnsaved: (v) => { if (tabId === 'B') unsaved.push(v); },
    locks: w.browser.locks, channelFactory: w.browser.channelFactory, timers: w.timers, now: w.timers.now,
  });
  make('A', slow.flush).start();
  await flushMicrotasks();
  const b = make('B', async () => ({ secured: true }));
  b.start();
  await w.timers.advance(300);
  b.requestTakeover();
  await w.timers.advance(5200);
  const before = snapshots.length;
  assert.deepEqual(snapshots.at(-1), { state: 'stuck', refused: false });
  slow.refuse();
  await flushMicrotasks();
  assert.deepEqual(unsaved, [true]);
  assert.equal(snapshots.length, before);
  assert.equal(b.refused, false, 'that word is about the writing tab');
});

test('token fallback: a writer busy with its last save keeps the token fresh, so the asking tab cannot take it', async () => {
  const w = world('token');
  const slow = slowFlush();
  const { a, b } = await writerAndReader(w, { flush: slow.flush });
  await w.timers.advance(3500); // the token was last refreshed 1.8 s ago
  b.guard.requestTakeover();
  await w.timers.advance(5200);
  assert.equal(a.guard.canWrite(), true);
  assert.equal(b.guard.state, 'stuck');
  slow.refuse();
  await flushMicrotasks();
  assert.equal(a.guard.state, 'writer');
  assert.deepEqual(b.unsaved, [true]);
});
