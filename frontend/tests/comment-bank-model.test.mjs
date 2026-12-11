import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COMMENT_BANK_LOCAL_NOTICE,
  COMMENT_BANK_TOO_LONG_ERROR,
  addCommentItem,
  commentBankStorageKey,
  exportCommentBankJson,
  extractSelectionOrValue,
  filterComments,
  importCommentBankJson,
  insertCommentAtCursor,
  normalizeCommentList,
  parseStoredCommentBank,
} from '../lib/comment-bank-model.mjs';

test('commentBankStorageKey — isolates banks by accountId and scope', () => {
  const k1 = commentBankStorageKey('admin-1', 'writing-note');
  const k2 = commentBankStorageKey('admin-2', 'writing-note');
  const k3 = commentBankStorageKey('admin-1', 'mock-speaking');
  assert.equal(k1, 'aver.commentBank.admin-1.writing-note');
  assert.equal(k2, 'aver.commentBank.admin-2.writing-note');
  assert.equal(k3, 'aver.commentBank.admin-1.mock-speaking');
  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);
  assert.match(COMMENT_BANK_LOCAL_NOTICE, /Không lưu tên học viên/);
});

test('insertCommentAtCursor — inserts at exact cursor and rejects without truncating when exceeding maxLength', () => {
  const inserted = insertCommentAtCursor({
    currentValue: 'Mở đầu kết.',
    insertText: ' cần rõ ý hơn',
    selectionStart: 6,
    selectionEnd: 6,
    maxLength: 5000,
  });
  assert.equal(inserted.ok, true);
  assert.equal(inserted.nextValue, 'Mở đầu cần rõ ý hơn kết.');
  assert.equal(inserted.nextCursor, 19);

  // Replace highlighted range
  const replaced = insertCommentAtCursor({
    currentValue: 'abc XYZ def',
    insertText: '1234',
    selectionStart: 4,
    selectionEnd: 7,
    maxLength: 1000,
  });
  assert.equal(replaced.ok, true);
  assert.equal(replaced.nextValue, 'abc 1234 def');
  assert.equal(replaced.nextCursor, 8);

  // Overflow over maxLength=1000: must reject without truncating
  const base990 = 'x'.repeat(990);
  const overflow = insertCommentAtCursor({
    currentValue: base990,
    insertText: 'y'.repeat(15),
    selectionStart: 990,
    selectionEnd: 990,
    maxLength: 1000,
  });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.error, COMMENT_BANK_TOO_LONG_ERROR);
  assert.equal(overflow.nextValue, base990);
  assert.equal(overflow.nextValue.length, 990);
});

test('importCommentBankJson — merges and deduplicates while malformed JSON fails cleanly and keeps existing items', () => {
  const existing = ['Câu A', 'Câu B'];
  const exported = exportCommentBankJson(existing);
  assert.deepEqual(parseStoredCommentBank(exported), ['Câu A', 'Câu B']);

  // Merge + dedupe
  const incoming = JSON.stringify(['Câu B', '  Câu C  ', 'Câu A', 'Câu D', '']);
  const merged = importCommentBankJson(existing, incoming);
  assert.equal(merged.ok, true);
  assert.equal(merged.addedCount, 2);
  assert.deepEqual(merged.items, ['Câu A', 'Câu B', 'Câu C', 'Câu D']);

  // Malformed JSON -> Vietnamese error + existing preserved
  const badSyntax = importCommentBankJson(existing, '{not-valid-json');
  assert.equal(badSyntax.ok, false);
  assert.match(badSyntax.error, /JSON/);
  assert.deepEqual(badSyntax.items, existing);

  // Wrong JSON shape -> Vietnamese error + existing preserved
  const wrongShape = importCommentBankJson(existing, JSON.stringify({ hello: 'world' }));
  assert.equal(wrongShape.ok, false);
  assert.match(wrongShape.error, /JSON/);
  assert.deepEqual(wrongShape.items, existing);
});

test('filterComments, addCommentItem, extractSelectionOrValue, normalizeCommentList', () => {
  assert.deepEqual(normalizeCommentList([' a ', '', 'a', 123, 'b']), ['a', 'b']);
  assert.equal(extractSelectionOrValue('Hello world!', 6, 11), 'world');
  assert.equal(extractSelectionOrValue('  Full text  ', 3, 3), 'Full text');

  const added = addCommentItem(['One'], 'Two');
  assert.equal(added.added, true);
  assert.deepEqual(added.items, ['One', 'Two']);

  const dup = addCommentItem(added.items, 'Two');
  assert.equal(dup.added, false);
  assert.equal(dup.error, '');

  assert.deepEqual(filterComments(['Task achievement good', 'Grammar variety'], 'gram'), ['Grammar variety']);
});
