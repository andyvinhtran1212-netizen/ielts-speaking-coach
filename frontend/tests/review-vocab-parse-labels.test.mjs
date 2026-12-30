// Item 638: the word saved from a review page carries neither its pronunciation nor a Vietnamese word-class label.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseReviewVocabEntry, splitReviewVocabRows } from '../lib/review-vocab-save.mjs';

const headword = (row) => parseReviewVocabEntry(row).headword;

/** Every vocabulary row in a JSON fixture, wherever the field sits. */
function fixtureHeadwords(url) {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (['vocab_focus', 'vocab', 'vocabulary'].includes(key) && (typeof value === 'string' || (Array.isArray(value) && value.every((v) => typeof v === 'string')))) {
        found.push(...splitReviewVocabRows(value).map(headword));
      } else walk(value);
    }
  };
  walk(JSON.parse(readFileSync(new URL(url, import.meta.url), 'utf8')));
  return found;
}

describe('parseReviewVocabEntry: pronunciation and word-class labels', () => {
  test('rows of the Listening map review that had no save button', () => {
    // Invented words in the row format of the Listening map reviews: bold word, pronunciation, "(cụm)", meaning.
    const rows = [
      '- **stone bridge** /ˌstəʊn ˈbrɪdʒ/ (n.) — cầu đá',
      '- **far bank** /ˌfɑː ˈbæŋk/ (cụm) — bờ bên kia',
      '- **along the whole wall** /əˈlɒŋ ðə həʊl wɔːl/ (cụm) — dọc hết bức tường',
      '- **set back from** /set ˈbæk frɒm/ (cụm) — lùi vào so với',
    ].join('\n');
    assert.deepEqual(splitReviewVocabRows(rows).map(headword), ['stone bridge', 'far bank', 'along the whole wall', 'set back from']);
  });

  test('the row that was saved under a broken name', () => {
    const words = fixtureHeadwords('../../backend/tests/fixtures/cambridge_batch_a_pre_prod_20261116_2159.json');
    assert.ok(words.includes('roughly / approx'));
    assert.deepEqual(words.filter((word) => word.includes('ˈ')), []);
  });

  test('pronunciations with and without spaces inside the slashes', () => {
    assert.equal(headword('roughly / approx. /ˈrʌf.li/ (adv) = khoảng'), 'roughly / approx');
    assert.equal(headword('cat / kæt / (n) = mèo'), 'cat');
    assert.equal(headword('member /mem.ber/ (n) = thành viên'), 'member');
  });

  test('each Vietnamese word-class label is dropped, in any letter case', () => {
    for (const label of ['cụm', 'cụm từ', 'Cụm danh từ', 'cụm động từ', 'cụm tính từ', 'cụm trạng từ', 'cụm giới từ', 'Danh từ',
      'động từ', 'tính từ', 'trạng từ', 'giới từ', 'liên từ', 'đại từ', 'thành ngữ', 'số ít', 'số nhiều']) {
      assert.deepEqual(parseReviewVocabEntry(`dead centre (${label}) — chính giữa`),
        { raw: `dead centre (${label}) — chính giữa`, headword: 'dead centre', definitionVi: 'chính giữa' });
    }
  });

  test('Vietnamese notes still give no word', () => {
    for (const note of ['(cụm) — ghi chú', 'Lưu ý: đọc kỹ câu hỏi', 'dead centre (cụm này hay gặp) — chính giữa']) {
      assert.equal(headword(note), '', note);
    }
  });
});
