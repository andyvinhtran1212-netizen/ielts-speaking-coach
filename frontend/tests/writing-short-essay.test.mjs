import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countWords } from '../lib/writing-word-count.mjs';
import { MIN_GRADED_WORDS, serverWordCount, ungradedEssayWarning } from '../lib/writing-short-essay.mjs';

const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

// The backend half of this contract is backend/tests/test_spam_detector.py:
// 99 words are flagged too_short_words, 100 are graded.
test('99 words are announced as not graded, 100 are not', () => {
  assert.equal(MIN_GRADED_WORDS, 100);
  assert.deepEqual(ungradedEssayWarning(words(99)), {
    title: 'Bài mới có 99 từ',
    body: 'Bài dưới 100 từ sẽ không được chấm, và nộp rồi thì không sửa được.',
    question: 'Bài mới có 99 từ. Bài dưới 100 từ sẽ không được chấm, và nộp rồi thì không sửa được.\nBạn vẫn muốn nộp?',
  });
  assert.equal(ungradedEssayWarning(words(100)), null);
});

test('a lone dash is a word for the server: 98 words and 2 dashes are graded', () => {
  const text = `${words(98)} - -`;
  assert.equal(countWords(text), 98);
  assert.equal(serverWordCount(text), 100);
  assert.equal(ungradedEssayWarning(text), null);
});

test('words glued by an em dash: the screen shows 101, the server counts 99, so no number is named', () => {
  const text = `${words(97)} city\u2014life work\u2014play`;
  assert.equal(countWords(text), 101);
  assert.equal(serverWordCount(text), 99);
  const warning = ungradedEssayWarning(text);
  assert.equal(warning?.title, 'Bài này dưới 100 từ');
  assert.equal(warning?.body, 'Bài này dưới 100 từ theo cách đếm của máy chủ. Bài sẽ không được chấm, và nộp rồi thì không sửa được.');
  assert.doesNotMatch(warning.question, /99|101/);
});

test('blank text counts as 0 words', () => {
  assert.equal(serverWordCount(''), 0);
  assert.equal(serverWordCount(' \n\t '), 0);
  assert.equal(serverWordCount(`\n${words(3)}\n\n`), 3);
});
