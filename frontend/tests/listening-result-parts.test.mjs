import { test } from 'node:test';
import assert from 'node:assert/strict';

import { listeningResultParts } from '../lib/listening-result-parts.mjs';

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const section = (section_num, qNums) => ({ section_num, qNums });
const questionsOf = ({ qNums }) => (qNums || []).map((q_num) => ({ q_num }));
const rows = (qNums, extra = {}) => qNums.map((q_num) => ({ q_num, correct: Number(q_num) % 2 === 0, ...extra }));
const parts = (perQuestion, sections) => listeningResultParts(perQuestion, sections, questionsOf);

test('each real part gives one line, whatever its length', () => {
  assert.deepEqual(parts(rows(range(1, 21)), [section(1, range(1, 21))]), [{ part: 1, correct: 10, total: 21 }]);
  assert.deepEqual(parts(rows(range(1, 12)), [section(1, range(1, 12))]), [{ part: 1, correct: 6, total: 12 }]);
  assert.deepEqual(parts(rows(range(1, 20)), [section(1, range(1, 7)), section(2, range(8, 20))]),
    [{ part: 1, correct: 3, total: 7 }, { part: 2, correct: 7, total: 13 }]);
  assert.deepEqual(parts(rows([3, 4]), [section(2, [3, 4])]), [{ part: 2, correct: 1, total: 2 }]);
});

test('a full paper keeps four parts of ten that add up to the score', () => {
  const perQuestion = rows(range(1, 40));
  const result = parts(perQuestion, [4, 2, 1, 3].map((n) => section(n, range(n * 10 - 9, n * 10))));
  assert.deepEqual(result.map(({ part, total }) => [part, total]), [[1, 10], [2, 10], [3, 10], [4, 10]]);
  assert.equal(result.reduce((sum, { correct }) => sum + correct, 0), perQuestion.filter((row) => row.correct).length);
});

test('self-check questions do not count, and a part with only those has no line', () => {
  assert.deepEqual(parts([...rows([1, 2]), ...rows([3, 4], { self_check: true, correct: null })], [section(1, [1, 2, 3]), section(2, [4])]),
    [{ part: 1, correct: 1, total: 2 }]);
});

test('question numbers match across text and number, and non-numbers in a part are ignored', () => {
  assert.deepEqual(parts(rows(['1', 2]), [section('1', [1, '2', null, 'x', ''])]), [{ part: 1, correct: 1, total: 2 }]);
});

test('no lines when the parts cannot be trusted', () => {
  const cases = {
    'question in no part': [rows([1, 2]), [section(1, [1])]],
    'scored row without a number': [[...rows([1]), { q_num: 'x', correct: true }], [section(1, [1])]],
    'same question in two parts': [rows([1, 2]), [section(1, [1, 2]), section(2, [2])]],
    'two parts with one number': [rows([1, 2]), [section(1, [1]), section(1, [2])]],
    'no question list': [rows([1, 2]), [section(1), section(2)]],
    'no parts': [rows([1, 2]), undefined],
    'no rows': [undefined, [section(1, [1])]],
  };
  for (const [name, [perQuestion, sections]] of Object.entries(cases)) assert.deepEqual(parts(perQuestion, sections), [], name);
});
