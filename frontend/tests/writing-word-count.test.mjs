import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { normalizeExtractAck, wordCount as adminWordCount } from '../lib/admin-writing-new-model.mjs';
import { mockWordCount } from '../lib/mock-exam-model.mjs';
import { countWords as recoveryCountWords } from '../lib/writing-draft-recovery.mjs';
import { readWritingCopy, writeWritingCopy } from '../lib/writing-exam-room-model.mjs';
import { countWritingWords } from '../lib/writing-result-model.mjs';
import { countWords } from '../lib/writing-word-count.mjs';

const casesUrl = new URL('../../backend/data/writing_word_count_cases.json', import.meta.url);
const cases = JSON.parse(fs.readFileSync(fileURLToPath(casesUrl), 'utf8'));

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

describe('WR-WORD-COUNT-RULE-1 shared IELTS Writing word-count rule', () => {
  for (const c of cases) {
    test(`matches shared fixture case: ${c.name}`, () => {
      assert.equal(countWords(c.text), c.expected);
      assert.equal(recoveryCountWords(c.text), c.expected);
      assert.equal(mockWordCount(c.text), c.expected);
      assert.equal(countWritingWords(c.text), c.expected);
      assert.equal(adminWordCount(c.text), c.expected);

      const storage = makeMemoryStorage();
      assert.equal(
        writeWritingCopy(storage, {
          ownerKey: 'u-1',
          assignmentId: 'a-1',
          text: c.text,
          baseText: '',
          now: 1_700_000_000_000,
        }),
        true,
      );
      assert.equal(readWritingCopy(storage, { ownerKey: 'u-1', assignmentId: 'a-1' })?.wordCount, c.expected);
    });
  }

  test('returns 0 for null, undefined, and non-string inputs', () => {
    for (const bad of [null, undefined, 0, 42, {}, []]) {
      assert.equal(countWords(bad), 0);
      assert.equal(recoveryCountWords(bad), 0);
      assert.equal(adminWordCount(bad), 0);
    }
    assert.equal(mockWordCount(null), 0);
    assert.equal(mockWordCount(undefined), 0);
    assert.equal(countWritingWords(null), 0);
    assert.equal(countWritingWords(undefined), 0);
  });

  test('normalizeExtractAck accepts punctuation-only extracted text with word_count 0 and rejects negative counts', () => {
    assert.deepEqual(
      normalizeExtractAck({
        extracted_text: '...',
        word_count: 0,
        warnings: ['Chỉ có dấu câu'],
        file_metadata: { filename: 'dots.txt' },
      }),
      {
        text: '...',
        wordCount: 0,
        warnings: ['Chỉ có dấu câu'],
        filename: 'dots.txt',
      },
    );
    assert.equal(
      normalizeExtractAck({
        extracted_text: '...',
        word_count: -1,
        warnings: [],
        file_metadata: { filename: 'dots.txt' },
      }),
      null,
    );
  });
});
