// EXAMWRITE-0068 T001 (FR-008, FR-009): pure draft-recovery decisions.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { applyChoice, countWords, decideRecovery, isUsableCopy, verifyLocalCopy } from '../lib/writing-draft-recovery.mjs';

const copy = (text, baseText, extra = {}) => ({ text, baseText, savedAt: 1000, ...extra });

test('copy equal to the server draft: server text, copy removed', () => {
  const d = decideRecovery({ serverText: 'Same words here', copy: copy('Same words here', 'older') });
  assert.deepEqual(d, { action: 'use-server', text: 'Same words here', clearCopy: true, reason: 'same-text' });
});

test('server unchanged since the base (e.g. only paste-log moved updated_at): copy used without asking, then uploaded', () => {
  const d = decideRecovery({ serverText: 'draft v1', serverSavedAt: 5, copy: copy('draft v1 plus more typed offline', 'draft v1') });
  assert.equal(d.action, 'use-local');
  assert.equal(d.text, 'draft v1 plus more typed offline');
  assert.equal(d.upload, true);
  assert.equal(d.clearCopy, false, 'copy stays until PATCH /draft acks');
});

test('server newer than the base (written elsewhere): ask, never overwrite either side', () => {
  const d = decideRecovery({ serverText: 'written on phone', serverSavedAt: 9, copy: copy('written on laptop', 'draft v1', { savedAt: 7 }) });
  assert.equal(d.action, 'ask');
  assert.deepEqual(d.local, { text: 'written on laptop', wordCount: 3, savedAt: 7 });
  assert.deepEqual(d.server, { text: 'written on phone', wordCount: 3, savedAt: 9 });
});

test('server older than the copy but base differs from server (rolled back or other source): ask', () => {
  const d = decideRecovery({ serverText: 'old', copy: copy('new text', 'something else') });
  assert.equal(d.action, 'ask');
});

test('server empty and base empty: copy used (first words typed offline)', () => {
  assert.equal(decideRecovery({ serverText: '', copy: copy('first words', '') }).action, 'use-local');
  assert.equal(decideRecovery({ serverText: null, copy: copy('first words', '') }).action, 'use-local');
});

test('copy of unknown base is never applied on its own', () => {
  const noBase = { text: 'typed text', savedAt: 1 };
  assert.equal(decideRecovery({ serverText: 'server text', copy: noBase }).action, 'ask');
  assert.equal(decideRecovery({ serverText: 'server text', copy: copy('typed text', null) }).action, 'ask');
  // unknown base against an empty server is still not "server unchanged"
  assert.equal(decideRecovery({ serverText: '', copy: noBase }).action, 'ask');
});

test('empty copy is a valid edit: server unchanged since base → use the empty copy and upload it', () => {
  const d = decideRecovery({ serverText: 'learner deleted all of this offline', copy: copy('', 'learner deleted all of this offline') });
  assert.equal(d.action, 'use-local');
  assert.equal(d.text, '');
  assert.equal(d.upload, true);
  assert.equal(d.clearCopy, false);
});

test('empty copy: server changed since base, or base unknown → ask, never silently restore or overwrite', () => {
  const changed = decideRecovery({ serverText: 'written on phone', copy: copy('', 'older text') });
  assert.equal(changed.action, 'ask');
  assert.deepEqual(changed.local, { text: '', wordCount: 0, savedAt: 1000 });
  assert.equal(changed.server.text, 'written on phone');
  assert.equal(decideRecovery({ serverText: 'server text', copy: { text: '', savedAt: 1 } }).action, 'ask');
  assert.equal(decideRecovery({ serverText: 'server text', copy: copy('', null) }).action, 'ask');
});

test('empty copy equal to an empty server draft: same text, copy removed', () => {
  assert.equal(decideRecovery({ serverText: '', copy: copy('', '') }).reason, 'same-text');
  assert.equal(decideRecovery({ serverText: null, copy: copy('', 'x') }).reason, 'same-text');
});

test('applyChoice with an empty local copy uploads the empty text', () => {
  const ask = decideRecovery({ serverText: 'S', copy: copy('', 'base') });
  assert.deepEqual(applyChoice(ask, 'local'), { text: '', upload: true, clearCopy: false });
});

test('missing, corrupt or wrong-typed copy: server draft, as today', () => {
  for (const bad of [null, undefined, {}, 'text', 42, [], { text: 5 }, { text: 'x', baseText: 5 }]) {
    const d = decideRecovery({ serverText: 'server', copy: bad });
    assert.deepEqual(d, { action: 'use-server', text: 'server', clearCopy: false, reason: 'no-copy' }, JSON.stringify(bad));
  }
});

test('unconfirmed submit receipt wins over any copy', () => {
  const d = decideRecovery({ receipt: { request_id: 'r1' }, serverText: 'a', copy: copy('b', 'a') });
  assert.deepEqual(d, { action: 'receipt' });
});

test('read-only (archived) work: no question, copy not used or touched', () => {
  const d = decideRecovery({ readOnly: true, serverText: 'archived', copy: copy('other', 'archived') });
  assert.deepEqual(d, { action: 'use-server', text: 'archived', clearCopy: false, reason: 'read-only' });
});

test('texts compare exactly: a trailing space is a difference, not trimmed away', () => {
  assert.equal(decideRecovery({ serverText: 'abc', copy: copy('abc ', 'abc') }).action, 'use-local');
  assert.equal(decideRecovery({ serverText: 'abc', copy: copy('abc', 'abc') }).reason, 'same-text');
});

test('applyChoice: local uploads and keeps the copy until ack; server drops the copy', () => {
  const ask = decideRecovery({ serverText: 'S text', copy: copy('L text', 'base') });
  assert.deepEqual(applyChoice(ask, 'local'), { text: 'L text', upload: true, clearCopy: false });
  assert.deepEqual(applyChoice(ask, 'server'), { text: 'S text', upload: false, clearCopy: true });
  assert.throws(() => applyChoice(ask, 'both'));
  assert.throws(() => applyChoice({ action: 'use-server', text: '', clearCopy: false, reason: 'x' }, 'local'));
});

test('verifyLocalCopy: kept only when the read-back equals the input box exactly', () => {
  assert.deepEqual(verifyLocalCopy({ inputText: 'hello world', readBack: copy('hello world', 'h') }), { kept: true, via: 'local' });
  // different length / content
  assert.equal(verifyLocalCopy({ inputText: 'hello world', readBack: copy('hello worl', 'h') }).kept, false);
  assert.equal(verifyLocalCopy({ inputText: 'hello world', readBack: copy('hello world ', 'h') }).kept, false);
  // write failed: nothing read back
  assert.equal(verifyLocalCopy({ inputText: 'hello world', readBack: null }).kept, false);
  assert.equal(verifyLocalCopy({ inputText: 'hello world' }).kept, false);
  // corrupt record
  assert.equal(verifyLocalCopy({ inputText: 'hello world', readBack: { text: 7 } }).kept, false);
});

test('verifyLocalCopy: the server having acked exactly this text also counts as kept', () => {
  assert.deepEqual(verifyLocalCopy({ inputText: 'saved text', readBack: null, ackedText: 'saved text' }), { kept: true, via: 'server' });
  assert.equal(verifyLocalCopy({ inputText: 'saved text more', readBack: null, ackedText: 'saved text' }).kept, false);
});

test('countWords matches the editor counter', () => {
  assert.equal(countWords(''), 0);
  assert.equal(countWords('  \n '), 0);
  assert.equal(countWords(' one  two\nthree '), 3);
  assert.equal(countWords(null), 0);
});

test('isUsableCopy', () => {
  assert.equal(isUsableCopy({ text: '' }), true);
  assert.equal(isUsableCopy({ text: 'a', baseText: null }), true);
  assert.equal(isUsableCopy({ text: 'a', baseText: 3 }), false);
  assert.equal(isUsableCopy(null), false);
});

test('pure module: no DOM, storage, network or timers', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../lib/writing-draft-recovery.mjs', import.meta.url), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  for (const word of ['document', 'window', 'localStorage', 'sessionStorage', 'fetch(', 'setTimeout', 'Date.now', 'import ']) {
    assert.ok(!src.includes(word), `uses ${word}`);
  }
});
