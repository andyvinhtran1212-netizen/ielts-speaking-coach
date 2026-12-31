// Item 1318: which unfinished runs count as "the same topic", and dropping the
// resend code of a run the server has already listed.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createSpeakingStartController, dropSpeakingStartReceipt } from '../lib/speaking-start-intent.mjs';
import { unfinishedRuns, unfinishedStartedText } from '../lib/speaking-unfinished.mjs';

const NOW = Date.parse('2026-12-29T05:00:00Z');
const choice = { mode: 'practice', part: 1, topic: 'Hometown' };
const run = (id, extra = {}) => ({
  id, status: 'in_progress', mode: 'practice', part: 1, topic: 'Hometown', started_at: '2026-12-29T02:12:00Z',
  resume_expires_at: '2026-12-30T02:12:00Z', sitting_id: null, class_assignment_item_id: null, full_test_attempt_id: null, ...extra,
});

describe('unfinished runs of a topic', () => {
  test('the latest run comes first; blanks around the topic do not matter', () => {
    const rows = [run('old', { started_at: '2026-12-28T09:00:00Z' }), run('new', { topic: ' Hometown ' }), run('undated', { started_at: null })];
    assert.deepEqual(unfinishedRuns(rows, { ...choice, topic: 'Hometown  ' }, NOW).map((r) => r.id), ['new', 'old', 'undated']);
  });

  for (const [why, extra] of [
    ['another way of practising', { mode: 'test_part' }], ['another Part', { part: 2 }],
    ['another topic', { topic: 'Home' }], ['another case', { topic: 'hometown' }], ['finished', { status: 'completed' }],
    ['expired', { resume_expires_at: '2026-12-29T04:59:59Z' }], ['no expiry', { resume_expires_at: null }],
    ['a mock exam', { sitting_id: 's' }], ['homework', { class_assignment_item_id: 'i' }],
    ['a Full Test Part', { full_test_attempt_id: 'a' }],
  ]) test(`${why} is not the same run`, () => { assert.deepEqual(unfinishedRuns([run('x', extra)], choice, NOW), []); });

  test('an answer of another shape means none', () => {
    for (const rows of [null, undefined, {}, { sessions: [run('x')] }, 'x', [null, 3, {}]]) {
      assert.deepEqual(unfinishedRuns(rows, choice, NOW), []);
    }
  });

  test('the start is told in Vietnam time', () => {
    assert.equal(unfinishedStartedText('2026-12-29T02:12:00Z'), 'Bạn bắt đầu lúc 09:12 ngày 29/12.');
    assert.equal(unfinishedStartedText('2026-12-28T17:05:00+00:00'), 'Bạn bắt đầu lúc 00:05 ngày 29/12.');
    for (const bad of [null, undefined, '', 'soon']) assert.equal(unfinishedStartedText(bad), 'Bài đó chưa làm xong.');
  });
});

describe('the resend code of a listed run', () => {
  const ACCOUNT = '550e8400-e29b-41d4-a716-446655440001';
  const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  function tab() {
    const rows = new Map();
    const storage = {
      getItem: (key) => rows.get(key) ?? null, setItem: (key, value) => { rows.set(key, String(value)); }, removeItem: (key) => { rows.delete(key); },
    };
    let lost = true;
    const sent = [];
    const minted = [...ids];
    const controller = createSpeakingStartController({
      getAccountId: async () => ACCOUNT, getStorage: () => storage, mintId: () => minted.shift(),
      post: async (_path, body) => {
        sent.push(body.client_session_id);
        if (lost) { lost = false; throw new TypeError('Failed to fetch'); }
        return { session_id: body.client_session_id };
      },
    });
    const start = () => controller.start({ slot: 'topic', intent: choice, prepare: async () => ({ body: choice }) });
    return { storage, rows, sent, start };
  }

  test('dropped: the next start is a new run', async () => {
    const t = tab();
    await assert.rejects(t.start());
    dropSpeakingStartReceipt(t.storage, ACCOUNT, 'topic', [ids[0]]);
    await t.start();
    assert.deepEqual(t.sent, ids);
  });

  test('the code of a run that is not listed stays and is sent again', async () => {
    const t = tab();
    await assert.rejects(t.start());
    dropSpeakingStartReceipt(t.storage, ACCOUNT, 'topic', [ids[1]]);
    dropSpeakingStartReceipt(t.storage, ids[1], 'topic', [ids[0]]);
    dropSpeakingStartReceipt(t.storage, ACCOUNT, 'custom', [ids[0]]);
    await t.start();
    assert.deepEqual(t.sent, [ids[0], ids[0]]);
  });

  test('no code or a damaged one is left alone; a browser that cannot drop it says so', async () => {
    const t = tab();
    dropSpeakingStartReceipt(t.storage, ACCOUNT, 'topic', [ids[0]]);
    await assert.rejects(t.start());
    const [key] = t.rows.keys();
    const kept = t.rows.get(key);
    t.rows.set(key, '{broken');
    dropSpeakingStartReceipt(t.storage, ACCOUNT, 'topic', [ids[0]]);
    assert.equal(t.rows.get(key), '{broken');
    t.rows.set(key, kept);
    assert.throws(() => dropSpeakingStartReceipt({ ...t.storage, removeItem() {} }, ACCOUNT, 'topic', [ids[0]]), /mã tạo lượt/);
    assert.throws(() => dropSpeakingStartReceipt({ getItem() { throw new Error('denied'); } }, ACCOUNT, 'topic', [ids[0]]), /mã tạo lượt/);
  });
});
