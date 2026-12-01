import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createSaveQueue, isExpiredError, readWritingCopy, removeWritingCopy, submitOutcomeAfter,
  wordCounterModel, wordsBucket, wordTargetFor, writeWritingCopy, writingCopyKey,
} from '../lib/writing-exam-room-model.mjs';

const memoryStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
};

test('FR-004: target follows the open Task, never 100', () => {
  assert.equal(wordTargetFor('task2'), 250);
  assert.equal(wordTargetFor('task1_academic'), 150);
  assert.equal(wordTargetFor('task_2'), 150);
  assert.equal(wordCounterModel({ words: 182, target: 250 }).text, '182 từ · cần ít nhất 250');
  assert.equal(wordCounterModel({ words: 182, target: 250 }).label, 'Cảnh báo');
  assert.equal(wordCounterModel({ words: 250, target: 250 }).warn, false);
});

test('FR-015: buckets', () => {
  assert.deepEqual([0, 99, 100, 149, 150, 249].map(wordsBucket), ['0-99', '0-99', '100-149', '100-149', '150-249', '150-249']);
});

test('FR-006: expiry is the 410 status, not the message', () => {
  assert.equal(isExpiredError({ status: 410, message: 'x' }), true);
  assert.equal(isExpiredError({ status: 400, message: 'Hết giờ' }), false);
});

test('FR-006: submit outcome', () => {
  assert.equal(submitOutcomeAfter({ acknowledged: true, retries: 0 }), 'confirmed');
  assert.equal(submitOutcomeAfter({ acknowledged: false, retries: 2 }), 'unconfirmed');
  assert.equal(submitOutcomeAfter({ acknowledged: false, retries: 3 }), 'unconfirmed_manual');
});

test('FR-007: one PATCH at a time; the waiter sends the newest text', async () => {
  let text = 'a';
  const sent = [];
  const releases = [];
  let active = 0; let maxActive = 0;
  const q = createSaveQueue({
    getText: () => text,
    send: (t) => new Promise((resolve) => { sent.push(t); active += 1; maxActive = Math.max(maxActive, active); releases.push(() => { active -= 1; resolve(); }); }),
  });
  q.request();
  text = 'ab'; q.request();
  text = 'abc'; q.request();
  assert.deepEqual(sent, ['a']);
  releases[0]();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['a', 'abc']);
  releases[1]();
  await q.whenIdle();
  assert.equal(maxActive, 1);
  assert.equal(q.state.ackedText, 'abc');
  assert.equal(q.isDirty(), false);
});

test('FR-007: failures retry with backoff, then fail; retryNow starts over', async () => {
  const timers = [];
  let calls = 0; let ok = false;
  const q = createSaveQueue({
    getText: () => 'x',
    send: async () => { calls += 1; if (!ok) throw new Error('net'); },
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
  });
  q.request();
  await new Promise((r) => setImmediate(r));
  assert.equal(q.state.phase, 'retrying');
  for (let i = 0; i < 3; i += 1) { timers.shift()(); await new Promise((r) => setImmediate(r)); }
  assert.equal(q.state.phase, 'failed');
  assert.equal(calls, 4);
  ok = true;
  q.retryNow();
  await q.whenIdle();
  assert.equal(q.state.phase, 'idle');
  assert.equal(q.state.ackedText, 'x');
});

test('FR-007: a fatal error (401/410) stops retries and reports', async () => {
  let fatal = null;
  const q = createSaveQueue({
    getText: () => 'x',
    send: async () => { throw Object.assign(new Error('no'), { status: 401 }); },
    isFatal: (e) => e.status === 401,
    onFatal: (e) => { fatal = e.status; },
  });
  q.request();
  await q.whenIdle();
  assert.equal(fatal, 401);
  assert.equal(q.state.phase, 'failed');
});

test('FR-008: copy write reads back; foreign/removed copies', () => {
  const s = memoryStorage();
  const scope = { ownerKey: 'u1', assignmentId: 'a1' };
  assert.equal(writeWritingCopy(s, { ...scope, text: 'hello', baseText: '' }), true);
  const rec = readWritingCopy(s, scope);
  assert.equal(rec.text, 'hello'); assert.equal(rec.baseText, ''); assert.equal(rec.attemptKey, 'a1');
  assert.ok(writingCopyKey(scope).startsWith('exam-room:local-copy:writing:u1:'));
  assert.equal(readWritingCopy(s, { ownerKey: 'u2', assignmentId: 'a1' }), null);
  removeWritingCopy(s, scope);
  assert.equal(readWritingCopy(s, scope), null);
  const failing = { getItem: () => null, setItem: () => { throw new Error('quota'); }, removeItem() {} };
  assert.equal(writeWritingCopy(failing, { ...scope, text: 't', baseText: null }), false);
  const lossy = { getItem: () => JSON.stringify({ text: 'other' }), setItem() {}, removeItem() {} };
  assert.equal(writeWritingCopy(lossy, { ...scope, text: 't', baseText: null }), false);
});
