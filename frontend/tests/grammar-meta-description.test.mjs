import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  defaultGrammarMetaDescription,
  grammarMetaDescription,
} from '../lib/grammar-meta-description.mjs';

describe('grammarMetaDescription', () => {
  const title = 'Past Perfect — Thì quá khứ hoàn thành';

  test('keeps short summaries (<= 160 chars) intact without ellipsis', () => {
    const summary = 'Dùng để diễn tả hành động xảy ra trước một mốc thời gian hoặc hành động khác trong quá khứ.';
    assert.ok(summary.length <= 160);
    assert.equal(grammarMetaDescription(summary, title), summary);

    const exact160 = 'a'.repeat(160);
    assert.equal(grammarMetaDescription(exact160, title), exact160);
    assert.equal(grammarMetaDescription(exact160, title).endsWith('…'), false);
  });

  test('truncates long summaries at word boundary <= 159, strips trailing space/punctuation, and appends ellipsis', () => {
    const base =
      'Thì quá khứ hoàn thành giúp người viết mô tả trình tự sự kiện rõ ràng trong bài Task 1 biểu đồ lịch sử, kết hợp mệnh đề before và after, tránh nhầm lẫn mốc thời gian';
    assert.ok(base.length > 160);
    const result = grammarMetaDescription(base, title);
    assert.ok(result.length <= 160, `expected <= 160, got ${result.length}`);
    assert.ok(result.endsWith('…'));
    assert.equal(result.endsWith(' …'), false);
    assert.equal(result.endsWith(',…'), false);
    const body = result.slice(0, -1);
    assert.equal(base.startsWith(body), true);
    // Word right after body must start with whitespace or punctuation in source, never mid-word.
    assert.match(base.slice(body.length), /^[\s,;:.!?–—\-]/);

    // Explicitly verify comma right before cut is stripped before "…".
    const commaBeforeCut = `${'từ '.repeat(51)}ngắn, dài thêm nữa để vượt ngưỡng một trăm sáu mươi ký tự`;
    const commaResult = grammarMetaDescription(commaBeforeCut, title);
    assert.ok(commaResult.length <= 160);
    assert.ok(commaResult.endsWith('ngắn…'), `got: ${commaResult}`);
  });

  test('collapses multi-line and repeated whitespace into a single line', () => {
    const multiline = '  Thì hiện tại\n  hoàn thành   dùng để\r\n\tnối quá khứ với hiện tại.  ';
    const result = grammarMetaDescription(multiline, title);
    assert.equal(result, 'Thì hiện tại hoàn thành dùng để nối quá khứ với hiện tại.');
    assert.doesNotMatch(result, /[\r\n\t]/);
    assert.doesNotMatch(result, /\s{2,}/);
  });

  test('preserves Vietnamese diacritics without breaking Unicode characters', () => {
    const nfd =
      'Cách dùng mạo từ và lượng từ trong câu học thuật tiếng Việt có dấu chuẩn xác để đạt band điểm cao ở tiêu chí ngữ pháp của IELTS Writing Task 2 và Speaking Part 3.'.normalize('NFD');
    const result = grammarMetaDescription(nfd, title);
    assert.ok(result.length <= 160);
    assert.equal(result, result.normalize('NFC'));
    assert.doesNotMatch(result, /[\uFFFD\uD800-\uDFFF]/);
  });

  test('falls back to legacy template on empty, whitespace-only, undefined, null, or non-string summary', () => {
    const expected = defaultGrammarMetaDescription(title);
    assert.equal(
      expected,
      `Học ${title} để cải thiện IELTS Speaking và Writing. Ví dụ thực tế, bài tập, và lời giải thích dễ hiểu.`,
    );
    for (const empty of ['', '   \n\t  ', undefined, null, 123]) {
      assert.equal(grammarMetaDescription(empty, title), expected);
    }
  });

  test('hard-cuts a single token longer than 160 chars to <= 160 with ellipsis', () => {
    const singleWord = 'x'.repeat(210);
    const result = grammarMetaDescription(singleWord, title);
    assert.equal(result.length, 160);
    assert.equal(result, `${'x'.repeat(159)}…`);
  });
});
