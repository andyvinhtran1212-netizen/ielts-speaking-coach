// ADV-VOCAB-ANSWERS-LOST-1 (item 626): the device copy of unsent lesson answers.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  clearForeignDrafts, DRAFT_MAX_AGE_MS, dropDraft, dropExpiredDrafts, DURATION_MAX_SECONDS,
  readDraft, writeDraft, writeDraftSeconds,
} from '../lib/advanced-vocab-local-draft.mjs';
import { clearWritingLocalDrafts } from '../public/js/auth-sign-out-state.js';

const NOW = 1_800_000_000_000;
const SCOPE = { accountId: 'u1', bankId: 'b:1', itemId: 'i1' };
function store(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    keys: () => [...map.keys()],
  };
}
const put = (s, answers, over = {}) => writeDraft(s, over.scope || SCOPE, over.part || 'reading', { changed: answers, answers, now: NOW, ...over });

test('a copy is read back only for the same account, bank, item and part', () => {
  const s = store();
  assert.equal(put(s, { 1: 'TRUE', 2: 0, 3: false, 4: '  ', 5: null }, { seconds: 90 }), 'kept');
  assert.deepEqual(readDraft(s, SCOPE, 'reading', NOW), { answers: { 1: 'TRUE', 2: 0, 3: false }, seconds: 90, savedAt: NOW });
  for (const other of [{ accountId: 'u2' }, { bankId: 'b' }, { itemId: 'i2' }]) assert.equal(readDraft(s, { ...SCOPE, ...other }, 'reading', NOW), null);
  assert.equal(readDraft(s, SCOPE, 'listening', NOW), null);
});

test('two tabs: a write only touches the questions that tab changed', () => {
  const s = store();
  put(s, { r1: 'from A', r2: 'from A' }, { seconds: 50 });
  writeDraft(s, SCOPE, 'reading', { changed: { r3: 'from B' }, answers: { r3: 'from B' }, seconds: 5, now: NOW });
  assert.deepEqual(readDraft(s, SCOPE, 'reading', NOW), { answers: { r1: 'from A', r2: 'from A', r3: 'from B' }, seconds: 50, savedAt: NOW });
});

test('erasing every answer removes the copy', () => {
  const s = store();
  put(s, { r1: 'x' });
  assert.equal(put(s, { r1: '' }), 'empty');
  assert.deepEqual(s.keys(), []);
});

test('an old, future or malformed copy is ignored, and opening a lesson removes it', () => {
  const s = store({ 'av-theme': 'dark' });
  put(s, { r1: 'old' });
  assert.ok(readDraft(s, SCOPE, 'reading', NOW + DRAFT_MAX_AGE_MS));
  assert.equal(readDraft(s, SCOPE, 'reading', NOW + DRAFT_MAX_AGE_MS + 1), null);
  assert.equal(readDraft(s, SCOPE, 'reading', NOW - 120_000), null);
  const [key] = s.keys().filter((name) => name !== 'av-theme');
  put(s, { r1: 'fresh' }, { part: 'listening', now: NOW + DRAFT_MAX_AGE_MS });
  dropExpiredDrafts(s, NOW + DRAFT_MAX_AGE_MS + 1);
  assert.ok(!s.keys().includes(key));
  assert.equal(s.keys().length, 2);
  for (const raw of ['{', 'null', '[]', '{"savedAt":1}', `{"savedAt":${NOW},"answers":[1]}`, `{"savedAt":${NOW},"answers":{"a":{}}}`]) {
    s.setItem(key, raw);
    assert.equal(readDraft(s, SCOPE, 'reading', NOW), null, raw);
  }
  s.setItem(key, JSON.stringify({ savedAt: NOW, answers: { a: 'x'.repeat(601), b: 'ok', c: { d: 1 } }, seconds: 'many' }));
  assert.deepEqual(readDraft(s, SCOPE, 'reading', NOW), { answers: { b: 'ok' }, seconds: 0, savedAt: NOW });
});

test('working time never goes down and stays within what the API accepts', () => {
  const s = store();
  put(s, { r1: 'x' }, { seconds: 50_000 });
  assert.equal(readDraft(s, SCOPE, 'reading', NOW).seconds, DURATION_MAX_SECONDS);
  put(s, { r1: 'y' }, { part: 'listening', seconds: 40 });
  writeDraftSeconds(s, SCOPE, 'listening', 10, NOW);
  assert.equal(readDraft(s, SCOPE, 'listening', NOW).seconds, 40);
  writeDraftSeconds(s, SCOPE, 'listening', 60, NOW + 5);
  assert.deepEqual(readDraft(s, SCOPE, 'listening', NOW), { answers: { r1: 'y' }, seconds: 60, savedAt: NOW });
  writeDraftSeconds(s, SCOPE, 'controlled_rewrite', 60, NOW);
  assert.equal(readDraft(s, SCOPE, 'controlled_rewrite', NOW), null);
});

test('another account signing in removes the previous copies; every sign-out path removes all of them', () => {
  const s = store({ 'av-theme': 'dark' });
  put(s, { r1: 'mine' });
  put(s, { r1: 'theirs' }, { scope: { ...SCOPE, accountId: 'u10' } });
  clearForeignDrafts(s, 'u1');
  assert.ok(readDraft(s, SCOPE, 'reading', NOW));
  assert.equal(s.keys().length, 2);
  clearWritingLocalDrafts(store(), s);
  assert.deepEqual(s.keys(), ['av-theme']);
});

test('blocked storage never throws and says the copy was not kept', () => {
  const blocked = () => { throw new Error('blocked'); };
  const s = { get length() { return blocked(); }, key: blocked, getItem: blocked, setItem: blocked, removeItem: blocked };
  for (const storage of [s, null]) {
    assert.equal(put(storage, { r1: 'x' }), 'failed');
    assert.equal(readDraft(storage, SCOPE, 'reading', NOW), null);
    dropDraft(storage, SCOPE, 'reading');
    dropExpiredDrafts(storage, NOW);
    clearForeignDrafts(storage, null);
    writeDraftSeconds(storage, SCOPE, 'reading', 5, NOW);
  }
  assert.equal(put(store(), { r1: 'x' }, { scope: { ...SCOPE, accountId: null } }), 'failed');
});
