// Item 854 (D-1088): the mock room collects a Listening or Reading paper. One
// swallowed or late answer save must neither hold the collection nor lose words.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { collectFlush } from '../lib/exam-room/collect-flush.mjs';
import { createListeningSaveCoordinator } from '../lib/listening-test-controller.mjs';
import { createReadingSaveCoordinator } from '../lib/reading-exam-controller.mjs';

const turn = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); };
const after = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const pass = async (ms) => { for (let done = 0; done < ms; done += 100) { mock.timers.tick(100); await turn(); } };

/** Starts a collection and records the second it settled in. */
function collect(coordinator) {
  const seen = { result: null, at: null };
  const started = Date.now();
  const flush = collectFlush(coordinator);
  flush.done.then((result) => { seen.result = result; seen.at = (Date.now() - started) / 1000; });
  return { seen, cancel: flush.cancel };
}

for (const [name, create] of [['Listening', createListeningSaveCoordinator], ['Reading', createReadingSaveCoordinator]]) {
  const run = (title, body) => test(`${name}: ${title}`, async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try { await body(); } finally { mock.timers.reset(); }
  });

  run('an older value that lands late does not replace the last words', async () => {
    let server = null;
    let sent = 0;
    const c = create({ save: async (_q, value) => { sent += 1; await after(sent === 1 ? 8_000 : 100); server = value; return {}; } });
    c.update(1, 'a'); await pass(700);
    c.update(1, 'ab'); await pass(700);
    const { seen } = collect(c);
    await pass(6_000);
    // The older value is still on its way: not finished, and the page knows.
    assert.equal(seen.result, null);
    assert.equal(c.snapshot().size, 1);
    await pass(9_000);
    assert.equal(seen.result, true);
    assert.equal(server, 'ab');
    assert.equal(c.snapshot().size, 0);
    c.dispose();
  });

  run('one swallowed save among five: all of them are in after about four seconds', async () => {
    const server = new Map();
    let sent = 0;
    const c = create({ save: async (q, value) => {
      sent += 1;
      if (sent === 1) return new Promise(() => {});
      await after(100); server.set(q, value); return {};
    } });
    for (let q = 1; q <= 5; q += 1) { c.update(q, `a${q}`); await pass(200); }
    const { seen } = collect(c);
    await pass(4_500);
    assert.equal(seen.result, true);
    assert.ok(seen.at >= 4 && seen.at <= 4.4, String(seen.at));
    assert.deepEqual([...server].sort((a, b) => a[0] - b[0]).map(([, value]) => value), ['a1', 'a2', 'a3', 'a4', 'a5']);
    c.dispose();
  });

  run('a line two seconds slow: finished without a second send', async () => {
    const values = [];
    const c = create({ save: async (_q, value) => { values.push(value); await after(2_000); return {}; } });
    c.update(1, 'a');
    const { seen } = collect(c);
    await pass(9_000);
    assert.equal(seen.result, true);
    assert.deepEqual(values, ['a']);
    c.dispose();
  });

  run('the older value was written but its reply is lost: the conflict is reported as unsaved, never as done', async () => {
    let server = null;
    let sent = 0;
    const c = create({ save: async (_q, value) => {
      sent += 1;
      const first = sent === 1;
      await after(100);
      // The server compares with the last value this page was told about: none.
      if (server !== value && server !== null) throw Object.assign(new Error('answer_conflict'), { status: 409 });
      server = value;
      return first ? new Promise(() => {}) : {};
    } });
    c.update(1, 'a'); await pass(700);
    c.update(1, 'ab'); await pass(700);
    const { seen } = collect(c);
    await pass(25_000);
    assert.equal(seen.result, false);
    assert.equal(c.snapshot().get(1), 'failed');
    c.dispose();
  });

  run('cancelled when the paper closes or a newer collection starts: no second send', async () => {
    let sent = 0;
    const c = create({ save: () => { sent += 1; return new Promise(() => {}); } });
    c.update(1, 'a');
    const { cancel } = collect(c);
    await pass(1_000);
    assert.equal(sent, 1);
    cancel();
    await pass(5_000);
    assert.equal(sent, 1);
    c.dispose();
  });
}
