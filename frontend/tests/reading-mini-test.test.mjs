/**
 * reading-mini-test.test.mjs — Reading MINI TEST mode (Phase B).
 *
 * A mini = a full reading test with 1 passage, flagged metadata.test_type='mini'.
 * It REUSES the full-test taking (reading-exam) + review (reading-review) pages
 * AS-IS; only the list page + a 4th library tab + the admin import toggle + two
 * param-ized display strings are new. These sentinels pin that wiring.
 */
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...rel) => readFileSync(join(__dirname, '..', ...rel), 'utf8');

const MINI_HTML = read('pages', 'reading-mini-test.html');
// LEGACYJS-0075 W6: reading-mini-test.js & reading-test.js retired in favour
// of Next ReadingMiniTestBehavior & ReadingTestBehavior.
const EXAM_HTML = read('pages', 'reading-exam.html');
const EXAM_JS   = read('js', 'reading-exam.js');
const ADMIN_HTML = read('pages', 'admin', 'reading', 'content.html');
const ADMIN_JS   = read('js', 'admin-reading.js');


describe('Mini test — student list page reuses the full-test exam', () => {
  it('mini HTML fixture retains legacy reading-mini-test.js script ref', () => {
    assert.match(MINI_HTML, /src="\/js\/reading-mini-test\.js"/);
  });
});


describe('Mini test — 2-way library segregation in the UI', () => {
  // LEGACYJS-0075 W6: test_type=full / test_type=mini queries & shared /reading/exam
  // routing live in ReadingTestBehavior / ReadingMiniTestBehavior and are verified
  // behaviorally in tests/react/reading-w6-behavior.test.tsx.
  it('all four library tabs link to the mini page', () => {
    for (const f of ['reading-vocab.html', 'reading-skill.html', 'reading-test.html']) {
      const html = read('pages', f);
      assert.match(html, /href="\/reading\/mini-test">Mini Tests<\/a>/,
        `${f} missing Mini Tests tab`);
    }
    // The mini page marks its own tab active.
    assert.match(MINI_HTML, /is-active[^>]*>Mini Tests|Mini Tests<\/a>/);
  });
});


describe('Mini test — reading-exam display strings are param-ized (no hardcoded 3/40)', () => {
  it('prestart rule + results header carry IDs (set dynamically)', () => {
    assert.match(EXAM_HTML, /id="prestart-rule-nav"/);
    assert.match(EXAM_HTML, /id="results-by-part-title"/);
    // The literal "3 đoạn và 40 câu hỏi" / "(3 parts)" must be gone from markup.
    assert.doesNotMatch(EXAM_HTML, /3 đoạn và 40 câu hỏi/);
    assert.doesNotMatch(EXAM_HTML, /Theo đoạn \(3 parts\)/);
  });
  it('exam JS sets the rule line from the test passage_count/total_questions', () => {
    assert.match(EXAM_JS, /prestart-rule-nav/);
    assert.match(EXAM_JS, /pCount\s*\+\s*' đoạn và '\s*\+\s*qCount\s*\+\s*' câu hỏi/);
  });
  it('results by-part iterates ACTUAL parts, not a hardcoded p1/p2/p3', () => {
    assert.doesNotMatch(EXAM_JS, /\['p1',\s*'p2',\s*'p3'\]/);
    assert.match(EXAM_JS, /Object\.keys\(result\.by_part/);
    assert.match(EXAM_JS, /results-by-part-title/);
  });
});


describe('Mini test — admin import toggle', () => {
  it('bundle import form has a Mini-test checkbox', () => {
    assert.match(ADMIN_HTML, /id="ar-bundle-mini"/);
  });
  it('commit passes mini=true when checked (else full via backend default)', () => {
    assert.match(ADMIN_JS, /ar-bundle-mini/);
    assert.match(ADMIN_JS, /'&mini=true'/);
  });
});
