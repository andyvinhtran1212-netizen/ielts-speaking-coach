/**
 * sentence-split-no-lookbehind.test.mjs — DEBT-2026-07-29-K, review #882 vòng 6.
 *
 * LEGACYJS-0075 retired listening-test-player.js (and W1 retired
 * admin-listening-segments.js). Keep testing the exact Next sentence-splitting
 * contract exported by lib/listening-test-controller.mjs against the
 * equivalent lookbehind regex over the shared corpus.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { listeningInstructionParts } from '../lib/listening-test-controller.mjs';

const CORPUS = [
  'Write NO MORE THAN TWO WORDS. Answer all questions.',
  'One sentence only',
  'A. B. C.',
  'Đọc kỹ. Sau đó trả lời. OK?',
  'Multiple   spaces. Then text.',
  'Ends with period.',
  '',
  'Câu hỏi? Trả lời! Xong.',
  'no capital after. lowercase stays joined',
  'Dr. Smith went home. He slept.',
];

const referenceSplit = (raw) =>
  String(raw).split(/(?<=[.?!])\s+(?=[A-Z])/).map((s) => s.trim()).filter(Boolean);

describe('tách câu không dùng lookbehind (DEBT-2026-07-29-K)', () => {
  test('lib/listening-test-controller.mjs listeningInstructionParts: kết quả GIỐNG HỆT bản lookbehind cũ', () => {
    for (const input of CORPUS) {
      assert.deepEqual(
        listeningInstructionParts(input).map((part) => part.text),
        referenceSplit(input),
        `khác nhau ở: ${JSON.stringify(input)}`,
      );
    }
  });
});
