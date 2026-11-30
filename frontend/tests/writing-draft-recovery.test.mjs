// EXAMWRITE-0068 T001: pure Writing draft recovery decisions (FR-008, FR-009).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildWritingCopy, countWords, planDraftRecovery, verifyLocalCopy,
} from '../lib/writing-draft-recovery.mjs';

const NOW = Date.parse('2026-11-30T03:00:00Z');
const scope = { ownerKey: 'user-a', assignmentId: 'as-1', now: NOW };
const mk = (text, baseText, extra = {}) => ({
  ...buildWritingCopy({ ...scope, text, baseText, savedAt: NOW - 1000, expiresAt: NOW + 3600_000 }), ...extra,
});
const plan = (o) => planDraftRecovery({ ...scope, ...o });

test('countWords counts whitespace-separated words', () => {
  assert.equal(countWords('  one two\nthree\t'), 3);
  assert.equal(countWords(''), 0);
  assert.equal(countWords(null), 0);
});

test('receipt wins over everything', () => {
  assert.deepEqual(plan({ receipt: { id: 1 }, copy: mk('local', 'base'), serverText: 'other' }), { action: 'receipt' });
});

test('read-only work never asks and never uses the copy', () => {
  const p = plan({ readOnly: true, copy: mk('local', 'base'), serverText: 'other' });
  assert.deepEqual(p, { action: 'use-server', reason: 'read-only', clearCopy: false });
});

test('copy identical to the server draft: server text, copy cleared', () => {
  const p = plan({ copy: mk('same text', 'older'), serverText: 'same text' });
  assert.deepEqual(p, { action: 'use-server', reason: 'same-text', clearCopy: true });
});

test('copy newer than server (server still equals baseText): use copy silently and upload', () => {
  const p = plan({ copy: mk('base plus more words', 'base'), serverText: 'base' });
  assert.deepEqual(p, { action: 'use-local', text: 'base plus more words', upload: true });
  // paste-log touching updated_at is irrelevant: only text is compared
  assert.equal(plan({ copy: mk('base plus more', 'base'), serverText: 'base', serverSavedAt: 'later' }).action, 'use-local');
});

test('server older than copy base too (empty server, empty base) uses the copy', () => {
  assert.equal(plan({ copy: mk('first words', ''), serverText: '' }).action, 'use-local');
  assert.equal(plan({ copy: mk('first words', ''), serverText: null }).action, 'use-local');
});

test('server moved on elsewhere (differs from base and copy): ask with both sides, overwrite neither', () => {
  const p = plan({ copy: mk('local draft here', 'base'), serverText: 'written elsewhere now', serverSavedAt: '2026-11-30T02:00:00Z' });
  assert.equal(p.action, 'ask');
  assert.deepEqual(p.local, { text: 'local draft here', wordCount: 3, savedAt: NOW - 1000 });
  assert.deepEqual(p.server, { text: 'written elsewhere now', wordCount: 3, savedAt: '2026-11-30T02:00:00Z' });
});

test('copy with unknown baseText cannot prove the server unchanged: ask, never silent overwrite', () => {
  const c = mk('local', null);
  delete c.baseText;
  assert.equal(plan({ copy: c, serverText: 'server' }).action, 'ask');
  assert.equal(plan({ copy: mk('local', null), serverText: 'server' }).action, 'ask');
});

test('missing or broken copy falls back to the server draft', () => {
  for (const copy of [null, undefined, 'garbage', {}, { v: 2 }, { ...mk('x', 'y'), text: 5 }]) {
    assert.deepEqual(plan({ copy, serverText: 'server' }), { action: 'use-server', reason: 'no-copy', clearCopy: false });
  }
});

test('blank copy never erases a saved draft', () => {
  assert.equal(plan({ copy: mk('', 'base'), serverText: 'base' }).reason, 'no-copy');
  assert.equal(plan({ copy: mk('  \n ', 'base'), serverText: 'base' }).reason, 'no-copy');
});

test('foreign account, other assignment and expired copy are ignored', () => {
  assert.equal(plan({ copy: mk('x', 'base'), serverText: 'base', ownerKey: 'user-b' }).reason, 'no-copy');
  assert.equal(plan({ copy: mk('x', 'base'), serverText: 'base', assignmentId: 'as-2' }).reason, 'no-copy');
  assert.equal(plan({ copy: mk('x', 'base'), serverText: 'base', now: NOW + 3600_000 }).reason, 'no-copy');
});

test('verifyLocalCopy: kept only when the read-back equals the box exactly', () => {
  const box = 'My essay text.';
  assert.equal(verifyLocalCopy(mk(box, 'b'), box, scope), true);
  assert.equal(verifyLocalCopy(mk(box.slice(0, -1), 'b'), box, scope), false); // shorter
  assert.equal(verifyLocalCopy(mk(box + ' ', 'b'), box, scope), false); // longer
  assert.equal(verifyLocalCopy(mk('My essay text!', 'b'), box, scope), false); // same length, other text
  assert.equal(verifyLocalCopy(null, box, scope), false); // nothing read back
  assert.equal(verifyLocalCopy(mk(box, 'b'), box, { ...scope, ownerKey: 'user-b' }), false);
  assert.equal(verifyLocalCopy(mk(box, 'b'), '', scope), false); // blank copy is not a kept copy
  assert.equal(verifyLocalCopy(mk(box, 'b'), undefined, scope), false);
});
