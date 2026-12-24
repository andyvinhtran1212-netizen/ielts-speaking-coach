/**
 * SERVERCHECK-0108 T002: JS parity runner for `backend/tests/fixtures/quiz_grader_parity.json`.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { gradeQuestion, gradeText, normalizeText } from '../js/quiz-engine.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'backend', 'tests', 'fixtures', 'quiz_grader_parity.json'), 'utf8'),
);

describe('quiz_grader_parity.json — normalizeText', () => {
  for (const c of FIXTURE.normalize) {
    test(c.name, () => {
      assert.equal(normalizeText(c.input), c.expected);
    });
  }
});

describe('quiz_grader_parity.json — gradeQuestion / gradeText', () => {
  for (const c of FIXTURE.cases) {
    test(c.name, () => {
      const ok = gradeQuestion(c.question, c.js_answer, c.text_match_mode);
      assert.equal(ok, c.expected_correct);
      if (c.question.input === 'text') {
        const detail = gradeText(c.question, c.js_answer, c.text_match_mode);
        const corrected = detail.correct && !detail.exact ? detail.canonical : null;
        assert.equal(corrected, c.expected_corrected);
      }
    });
  }
});

describe('quiz_grader_parity.json — documented raw-helper divergences', () => {
  for (const c of FIXTURE.documented_divergences) {
    test(c.name, () => {
      const ok = gradeQuestion(c.question, c.js_answer, c.text_match_mode);
      assert.equal(ok, c.js_expected_correct);
    });
  }
});
