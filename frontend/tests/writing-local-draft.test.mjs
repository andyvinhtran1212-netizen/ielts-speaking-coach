import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LOCAL_DRAFT_MAX_AGE_MS,
  LOCAL_DRAFT_MAX_CHARS,
  clearForeignLocalDrafts,
  clearLocalDraft,
  clearOwnerLocalDrafts,
  keepLocalDraft,
  listLocalDrafts,
  localDraftDecision,
  readLocalDraft,
  settleLocalDraft,
  settleSubmittedLocalDraft,
} from '../lib/writing-local-draft.mjs';

// R119 (ENROLL-0060 FR-052 follow-up): the tab-local copy of Writing text
// the server has not acknowledged yet.

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    get size() { return map.size; },
    get length() { return map.size; },
    key: (i) => Array.from(map.keys())[i] ?? null,
  };
}

test('keeps, reads and clears a copy keyed by account and assignment', () => {
  const s = memoryStorage();
  assert.equal(keepLocalDraft(s, { accountId: 'u1', assignmentId: 'a1', text: 'Hello', base: 't0', now: 1000 }), true);
  assert.deepEqual(readLocalDraft(s, 'u1', 'a1', 2000), { text: 'Hello', base: 't0', savedAt: 1000 });
  assert.equal(readLocalDraft(s, 'u2', 'a1', 2000), null, 'another account never reads it');
  assert.equal(readLocalDraft(s, 'u1', 'a2', 2000), null);
  clearLocalDraft(s, 'u1', 'a1');
  assert.equal(readLocalDraft(s, 'u1', 'a1', 2000), null);
});

test('keeps nothing for blank text, missing ids, too-long text or a refusing storage', () => {
  const s = memoryStorage();
  assert.equal(keepLocalDraft(s, { accountId: 'u1', assignmentId: 'a1', text: '   ' }), false);
  assert.equal(keepLocalDraft(s, { accountId: null, assignmentId: 'a1', text: 'x' }), false);
  assert.equal(keepLocalDraft(s, { accountId: 'u1', assignmentId: 'a1', text: 'x'.repeat(LOCAL_DRAFT_MAX_CHARS + 1) }), false);
  assert.equal(s.size, 0);
  const refusing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('quota'); }, removeItem: () => { throw new Error('denied'); } };
  assert.equal(keepLocalDraft(refusing, { accountId: 'u1', assignmentId: 'a1', text: 'x' }), false);
  assert.equal(readLocalDraft(refusing, 'u1', 'a1'), null);
  assert.doesNotThrow(() => clearLocalDraft(refusing, 'u1', 'a1'));
});

test('drops a copy older than a day or malformed', () => {
  const s = memoryStorage();
  keepLocalDraft(s, { accountId: 'u1', assignmentId: 'a1', text: 'old', now: 0 });
  assert.equal(readLocalDraft(s, 'u1', 'a1', LOCAL_DRAFT_MAX_AGE_MS + 1), null);
  assert.equal(s.size, 0, 'the expired copy is removed');
  s.setItem('aver:writing-local-draft:v1:u1:a1', '{not json');
  assert.equal(readLocalDraft(s, 'u1', 'a1'), null);
  assert.equal(s.size, 0);
});

test('settle drops the copy only when the server acknowledged exactly its text', () => {
  const s = memoryStorage();
  keepLocalDraft(s, { accountId: 'u1', assignmentId: 'a1', text: 'abc def' });
  settleLocalDraft(s, 'u1', 'a1', 'abc');
  assert.equal(readLocalDraft(s, 'u1', 'a1').text, 'abc def', 'a keystroke typed during the save stays');
  settleLocalDraft(s, 'u1', 'a1', 'abc def');
  assert.equal(readLocalDraft(s, 'u1', 'a1'), null);
});

test('decision: restore only on the same server version, otherwise offer', () => {
  const local = { text: 'local text', base: '2026-11-23T10:00:00Z', savedAt: 1 };
  assert.equal(localDraftDecision(null, 'server', 'x'), 'none');
  assert.equal(localDraftDecision(local, 'local text', 'other'), 'none', 'same text: nothing to restore');
  assert.equal(localDraftDecision(local, 'server', '2026-11-23T10:00:00Z'), 'restore');
  assert.equal(localDraftDecision(local, 'server newer', '2026-11-23T10:05:00Z'), 'offer');
  const fresh = { text: 'typed before any save', base: null, savedAt: 1 };
  assert.equal(localDraftDecision(fresh, null, null), 'restore', 'no server draft yet');
  assert.equal(localDraftDecision(fresh, 'saved elsewhere', '2026-11-23T10:05:00Z'), 'offer');
});

test('listLocalDrafts lists only this account, newest first, skipping expired or malformed copies', () => {
  const storage = memoryStorage();
  const now = Date.now();
  keepLocalDraft(storage, { accountId: 'u-1', assignmentId: 'a:1', text: 'older', base: null, now: now - 2000 });
  keepLocalDraft(storage, { accountId: 'u-1', assignmentId: 'a-2', text: 'newer', base: null, now: now - 1000 });
  keepLocalDraft(storage, { accountId: 'u-1x', assignmentId: 'a-3', text: 'other account', base: null, now });
  keepLocalDraft(storage, { accountId: 'u-1', assignmentId: 'a-4', text: 'expired', base: null, now: now - LOCAL_DRAFT_MAX_AGE_MS - 1000 });
  storage.setItem('aver:writing-local-draft:v1:u-1:a-5', '{not json');

  assert.deepEqual(listLocalDrafts(storage, 'u-1', now).map((c) => [c.assignmentId, c.text]), [['a-2', 'newer'], ['a:1', 'older']]);
  assert.deepEqual(listLocalDrafts(storage, 'u-2', now), []);
  assert.deepEqual(listLocalDrafts(null, 'u-1', now), []);
});

test('settleSubmittedLocalDraft drops only an exact match and reports a kept difference', () => {
  const storage = memoryStorage();
  keepLocalDraft(storage, { accountId: 'u-1', assignmentId: 'a-1', text: 'sent', base: null });
  assert.equal(settleSubmittedLocalDraft(storage, 'u-1', 'a-1', 'sent'), false);
  assert.equal(readLocalDraft(storage, 'u-1', 'a-1'), null);
  keepLocalDraft(storage, { accountId: 'u-1', assignmentId: 'a-1', text: 'sent more', base: null });
  assert.equal(settleSubmittedLocalDraft(storage, 'u-1', 'a-1', 'sent'), true);
  assert.equal(readLocalDraft(storage, 'u-1', 'a-1')?.text, 'sent more');
});

test('clearOwnerLocalDrafts and clearForeignLocalDrafts drop scoped writing keys without reading values', () => {
  const map = new Map();
  let getCalls = 0;
  const storage = {
    getItem: (k) => { getCalls += 1; return map.has(k) ? map.get(k) : null; },
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    get length() { return map.size; },
    key: (i) => Array.from(map.keys())[i] ?? null,
  };
  keepLocalDraft(storage, { accountId: 'u-1', assignmentId: 'a-1', text: 'draft one' });
  keepLocalDraft(storage, { accountId: 'u-1', assignmentId: 'a-2', text: 'draft two' });
  keepLocalDraft(storage, { accountId: 'u-1x', assignmentId: 'a-3', text: 'prefix neighbor' });
  storage.setItem('unrelated-tab-key', 'keep');

  clearOwnerLocalDrafts(storage, 'u-1');
  assert.equal(getCalls, 0);
  assert.equal(map.has('aver:writing-local-draft:v1:u-1:a-1'), false);
  assert.equal(map.has('aver:writing-local-draft:v1:u-1:a-2'), false);
  assert.equal(map.has('aver:writing-local-draft:v1:u-1x:a-3'), true);
  assert.equal(map.get('unrelated-tab-key'), 'keep');

  keepLocalDraft(storage, { accountId: 'u-1', assignmentId: 'a-1', text: 'draft one again' });
  clearForeignLocalDrafts(storage, 'u-1x');
  assert.equal(getCalls, 0);
  assert.equal(map.has('aver:writing-local-draft:v1:u-1:a-1'), false);
  assert.equal(map.has('aver:writing-local-draft:v1:u-1x:a-3'), true);
  assert.equal(map.get('unrelated-tab-key'), 'keep');

  clearForeignLocalDrafts(storage, null);
  assert.equal(map.has('aver:writing-local-draft:v1:u-1x:a-3'), false);
  assert.equal(map.get('unrelated-tab-key'), 'keep');
});
