/**
 * frontend/tests/reading-l1l2-grammar-toggle.test.mjs
 *
 * reading-l1l2-grammar-toggle — the L1/L2 reading window gets a 3-toggle bar
 * (Văn bản gốc / Bài dịch / Phân tích grammar) above the passage that swaps the
 * pane between the English original, the VI translation (translation_vi), and
 * the grammar analysis (grammar_focus, NEW). Shared module covers BOTH pages.
 *
 * BEHAVIOUR test (Lesson 20): the shared module is evaluated in a node:vm
 * sandbox with a minimal DOM shim and the pane switch is actually exercised —
 * asserting the active pane changes, not merely that buttons exist. Plus static
 * sentinels for wiring, the bold formatter, graceful absence, token-clean CSS,
 * and the backend parser/storage cross-refs.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

// LEGACYJS-0075 W6: components/reading-passage-panes.js, reading-vocab-passage.js,
// and reading-skill-exercise.js retired in favour of Next ReadingDetail (`reading-detail.tsx`);
// see `reading-detail-next-behavior.test.mjs`, `tests/react/reading-practice-support.test.tsx`.
const vocabHtml = read('frontend/pages/reading-vocab-passage.html');
const skillHtml = read('frontend/pages/reading-skill-exercise.html');
const css = read('frontend/css/reading-vocab.css');
const parser = read('backend/services/content_import_service.py');
const studentRouter = read('backend/routers/reading_student.py');
const nextDetail = read('frontend/app/(authed-reading)/reading/reading-detail.tsx');


// LEGACYJS-0075 W6: VM DOM-shim harness for deleted `components/reading-passage-panes.js`
// retired; Next `ReadingDetail` owns the 3-toggle pane bar, InlineStrong bolding,
// XSS-safe prose rendering, and graceful absence (`reading-detail-next-behavior.test.mjs`,
// `reading-detail-next-model.test.mjs`, `tests/react/reading-practice-support.test.tsx`).

describe('wiring — retired HTML fixtures kept script tags; Next ReadingDetail owns runtime', () => {
  for (const [name, html] of [['vocab', vocabHtml], ['skill', skillHtml]]) {
    test(`${name} fixture retains legacy panes script ref (ADR-005)`, () => {
      assert.match(html, /src="\/js\/components\/reading-passage-panes\.js"/);
    });
  }
  test('the three Vietnamese toggle labels live in Next ReadingDetail', () => {
    assert.match(nextDetail, /Văn bản gốc/);
    assert.match(nextDetail, /Bài dịch/);
    assert.match(nextDetail, /Phân tích grammar/);
  });
});


describe('CSS — token-clean, responsive', () => {
  test('toggle bar + panes + grammar cards styled with --av-* tokens', () => {
    assert.match(css, /\.rv-panes\s*\{/);
    assert.match(css, /\.rv-panes__btn\.is-active\s*\{[\s\S]{0,200}var\(--av-/);
    assert.match(css, /\.rv-pane--grammar\s*\{/);
    assert.match(css, /\.rv-gpoint__example\s+strong\s*\{[\s\S]{0,80}var\(--av-/);
  });
  test('responsive: three view choices stay in one compact mobile row', () => {
    assert.match(css, /\.rv-panes\s*\{[\s\S]{0,120}grid-template-columns:\s*repeat\(3/);
    assert.match(css, /@media \(max-width: 620px\)[\s\S]{0,900}\.rv-panes__btn/);
  });
  test('two available panes fill the segmented control without an empty column', () => {
    assert.match(nextDetail, /data-count=\{tabs\.length\}/);
    assert.match(css, /\.rv-panes\[data-count="2"\][^{]*\{[^}]*repeat\(2/);
  });
  test('no hardcoded hex in the new pane block', () => {
    const block = css.slice(css.indexOf('.rv-panes'), css.indexOf('.rv-questions'));
    assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(block), 'pane CSS must use tokens, not hex');
  });
});


describe('backend cross-ref — parser ingests + surfaces grammar_focus', () => {
  test('parser coerces grammar_focus + merges it into metadata (Pattern #15)', () => {
    assert.match(parser, /grammar_focus\s*=\s*_as_grammar_focus\(fm\.get\("grammar_focus"\)\)/);
    assert.match(parser, /def _as_grammar_focus/);
    assert.match(parser, /metadata\["grammar_focus"\]\s*=\s*p\.grammar_focus/);
  });
  test('student fetch surfaces grammar_focus as a top-level field', () => {
    assert.match(studentRouter, /row\["grammar_focus"\]\s*=\s*meta\.get\("grammar_focus"\)/);
  });
});
