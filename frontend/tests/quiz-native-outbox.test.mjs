import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QuizProgressOutbox } from '../lib/quiz-progress-outbox.mjs';
import { createEngine } from '../public/js/quiz-engine.js';
function queued(api, extra = {}) {
  let drained = false;
  return new QuizProgressOutbox({ sessionId: 'owned-session', api, engine: { drainBatch() { if (drained) return { attempts: [], word_stats: [] }; drained = true; return { attempts: [{ client_id: 'owned-attempt' }], word_stats: [{ item_key: 'owned-item' }] }; } }, ...extra });
}
test('managed malformed ACK retains the exact batch for an explicit ordinary retry', async () => {
  const outbox = queued({ post: async () => ({ ok: false }) }, { validateAck: (value) => value?.ok === true });
  assert.equal(await outbox.flush(true), false);
  assert.equal(outbox.keepalivePayload()?.attempts[0].client_id, 'owned-attempt');
});
test('typed reset-stale is sticky across queued flushes and keepalive', async () => {
  let posts = 0;
  const outbox = queued({ post: async () => { posts++; throw Object.assign(new Error('reset'), { status: 409, detail: { error_code: 'grammar_reset_stale' } }); } }, { validateAck: (value) => value?.ok === true });
  const a = outbox.flush(true); const b = outbox.flush(true);
  assert.equal(await a, false); assert.equal(await b, false);
  assert.equal(posts, 1);
  assert.equal(outbox.keepalivePayload(), null);
  assert.equal(outbox.blockedReason, 'grammar_reset_stale');
});
test('inactive queued dispatch makes no new request and never clears pending rows', async () => {
  let active = true; let release; let posts = 0;
  const wait = new Promise((r) => { release = r; });
  const outbox = queued({ post: async () => { posts++; await wait; return { ok: true }; } }, { validateAck: (value) => value?.ok === true, isActive: () => active });
  const first = outbox.flush(true); const second = outbox.flush(true);
  await Promise.resolve(); active = false; release();
  assert.equal(await first, false); assert.equal(await second, false); assert.equal(posts, 1);
  assert.equal(outbox.keepalivePayload(), null);
});
test('server-checked answers still save word progress every five answers', async () => {
  const questions = Array.from({ length: 12 }, (_, i) => ({ qid: `q${i}`, item_key: `k${i % 3}`, input: 'text', type: 'gap_text', skill: `s${i}`, text_match_eligible: true }));
  const engine = createEngine({ bank: { meta: { correct_to_master: 9 } }, questions }, { serverCheck: true });
  const sent = [];
  let fail = true;
  const outbox = new QuizProgressOutbox({ sessionId: 'owned-session', engine, api: { post: async (_path, body) => { sent.push(body); if (fail) throw new Error('offline'); return { ok: true }; } } });
  const answer = async () => { engine.next(); engine.applyVerdict(engine.recordAnswer('a').client_id, { is_correct: true }); return outbox.flush(false); };
  for (let i = 0; i < 4; i++) await answer();
  assert.equal(sent.length, 0);
  assert.equal(await answer(), false);
  assert.equal(sent.length, 1);
  fail = false;
  assert.equal(await answer(), true);
  assert.equal(sent.length, 2, 'a failed send is tried again with the next answer');
  assert.deepEqual(sent[1].attempts, []);
  assert.equal(sent[1].word_stats.length, 3);
  for (let i = 0; i < 4; i++) await answer();
  assert.equal(sent.length, 2);
  await answer();
  assert.equal(sent.length, 3);
});
