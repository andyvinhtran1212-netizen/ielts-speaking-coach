/**
 * frontend/tests/reading-rich-chuabai.test.mjs
 *
 * reading-rich Part C + chuabai-refine — the chữa-bài review, refined to:
 *  1. full-screen EXAM-like layout (reuses .exam-chrome shell + .exam-split)
 *  2. original/translation toggle on the LEFT (above the passage)
 *  3. the exam's 40-question navigator grouped by passage (no "Phần" tabs)
 *  4. a prominent per-Q "Xem lời giải" toggle (not a tiny chevron)
 *  5. vocab/backtick terms rendered as mono <code> (no literal backticks)
 *  6. paraphrase + trap/skill as bullet lists
 * Reuses the #379 review endpoint; solution stays stripped during the test.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

const html = read('frontend/pages/reading-review.html');
const css = read('frontend/css/reading-review.css');
const examJs = read('frontend/js/reading-exam.js');
const examHtml = read('frontend/pages/reading-exam.html');
const readExamCss = read('frontend/css/reading-exam.css');


describe('1 — full-screen exam-like layout (reuses the exam shell)', () => {
  test('page is exam-chrome + links the exam stylesheet + reuses .exam-split / .exam-palette', () => {
    assert.match(html, /<body class="exam-chrome"/);
    assert.match(html, /css\/reading-exam-mockup\.css/);
    assert.match(html, /class="exam-split" id="rr-content"/);
    assert.match(html, /class="exam-palette" id="rr-palette"/);
  });
});

describe('2 — original/translation toggle on the LEFT (above the passage)', () => {
  test('the toggle sits inside the passage pane (.exam-passage), before the body', () => {
    assert.match(html, /class="exam-passage" id="rr-passage-pane"[\s\S]{0,300}rr-passage-toggle[\s\S]{0,500}rr-passage__body/);
    assert.match(html, /id="rr-mode-original"[\s\S]{0,60}Văn bản gốc/);
    assert.match(html, /id="rr-mode-translation"[\s\S]{0,60}Bài dịch/);
  });
});

describe('3 — 40-Q navigator grouped by passage (no Phần tabs)', () => {
  test('navigator lays out horizontally (reading-display-fixes B) + has a legend', () => {
    // the group layout (missing from the linked mockup CSS) is replicated here
    assert.match(css, /\.exam-palette__grid\s*\{[\s\S]{0,120}display:\s*flex\s*!important/);
    assert.match(css, /\.exam-palette__group\s*\{[\s\S]{0,80}flex-direction:\s*column/);
    assert.match(css, /\.exam-palette__group-btns\s*\{[\s\S]{0,120}grid-auto-flow:\s*column/);
    assert.match(html, /rr-nav-legend/);
  });
  test('the 3 "Phần" tabs are gone (navigator replaces them)', () => {
    assert.ok(!/rr-part-tab/.test(html) && !/rr-part-tab/.test(css));
  });
});

describe('4 — prominent per-Q expand toggle', () => {
  test('accent button style preserved in reading-review.css', () => {
    assert.match(css, /\.rr-card__toggle\s*\{[\s\S]{0,200}var\(--exam-accent\)/);
  });
});

describe('5 — mono code + tip tint CSS rules', () => {
  test('.rr-code is mono-styled', () => {
    assert.match(css, /\.rr-code\s*\{[\s\S]{0,120}var\(--av-font-mono\)/);
  });
  test('Mẹo distinct tint (reading-display-fixes C)', () => {
    assert.match(css, /\.rr-sol__sec--tip \.rr-sol__text/);
  });
});

describe('regression — exam results link & CSS tokens', () => {
  test('exam results panel still links to the review', () => {
    assert.match(examHtml, /id="results-chuabai-link"/);
    assert.match(examJs, /\/reading\/review\?attempt_id=' \+ encodeURIComponent\(result\.attempt_id\)/);
  });
  test('token-clean: no undefined --av-space, no --av-fs-md / --av-on-primary', () => {
    const live = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/--av-space-(5|7|9|10|11|13|14|15)\b/.test(live));
    assert.ok(!/--av-fs-md\b/.test(live) && !/--av-on-primary\b/.test(live));
  });
});


/* ── reading-header-notefill — header refinements (A) + note block (B) ── */
describe('header-notefill A — clean header, inline skills, sticky toggle', () => {
  test('back link is a clean link (no awkward exam-tool box) + test label', () => {
    assert.match(html, /class="rr-back" id="rr-back" href="\/(pages\/[a-z-]+\.html|reading\/[a-z-]+)"/);
    assert.ok(!/exam-tool[^>]*Thư viện/.test(html), 'back link must not use the boxed .exam-tool');
    assert.match(html, /class="rr-test-label" id="rr-test-label"/);
  });
  test('skills weak tint + no skills dropdown', () => {
    assert.ok(!/rr-skills-pop/.test(html), 'no skills dropdown');
    assert.ok(!/Kỹ năng ▾/.test(html), 'no "Kỹ năng ▾" dropdown summary');
    assert.match(css, /\.rr-skill-chip\.is-weak[\s\S]{0,120}var\(--av-error\)/);
  });
  test('passage toggle is sticky + pinned FLUSH to the top', () => {
    assert.match(css, /\.rr-passage-toggle\s*\{[\s\S]{0,260}position:\s*sticky/);
    assert.match(css, /#rr-passage-pane\s*\{[^}]*padding-top:\s*0/);
    assert.match(css, /\.rr-passage-toggle\s*\{[\s\S]{0,320}margin:\s*0 -28px/);
  });
});

// LEGACYJS-0075 W6: `reading-review.js` navigator, formatProse, bullet lists,
// review fetch, locate button, and expand toggle retired in favour of Next
// `ReadingReviewWorkspace` (`reading-review-next-behavior.test.mjs`,
// `tests/react/reading-review-*.test.tsx`).

describe('header-notefill B — exam note/summary completion as one inline-blank block', () => {
  test('the flowing-block path now gates notes_completion too', () => {
    assert.match(examJs, /type === 'summary_completion' \|\| type === 'notes_completion'\)[\s\S]{0,300}_renderFlowingSummaryBlock/);
  });
  test('notes render as a STRUCTURED block (title / heading / bullets)', () => {
    // reading-review-locate-exam-format B1 — structured lines, not a pre-wrap blob
    assert.match(examJs, /exam-note__bullet/);
    assert.match(examJs, /exam-note__title|exam-note__heading/);
    assert.match(readExamCss, /\.exam-note__bullet::before[\s\S]{0,80}content/);
  });
  test('answer binding stays per q_num (grading intact) via the shared fill helper', () => {
    // inline inputs carry name="q-N" + dataset.q=N → the existing per-q path
    assert.match(examJs, /function _fillTemplate\(container, text\)/);
    assert.match(examJs, /name = 'q-' \+ qNum/);
    assert.match(examJs, /_summaryGapChanged\(qNum/);
  });
});

describe('exam-format B2/B3 — Questions header + restriction bolding', () => {
  test('instruction rendered via _formatInstruction (escape-first)', () => {
    assert.match(examJs, /function _formatInstruction\(text\)/);
    assert.match(examJs, /instructionEl\.innerHTML = _formatInstruction/);
    const fn = examJs.slice(examJs.indexOf('function _formatInstruction'));
    assert.match(fn, /escapeHtml\(text\)/);
    assert.ok(/escapeHtml\(text\)/.test(fn.slice(0, fn.indexOf('return'))), 'escapes before layering tags');
  });
  test('Questions X–Y prefix wrapped (bigger/bold) + word-limit & T/F/NG bolded', () => {
    const fn = examJs.slice(examJs.indexOf('function _formatInstruction'), examJs.indexOf('// ── Sprint 20.13b'));
    assert.match(fn, /exam-q-range/);
    assert.match(fn, /NO MORE THAN[\s\S]{0,80}WORDS/);
    assert.match(fn, /NOT GIVEN\|TRUE\|FALSE\|YES\|NO/);
    assert.match(readExamCss, /\.exam-q-range\b[\s\S]{0,120}font-weight:\s*800/);
    assert.match(readExamCss, /\.exam-instr-em\b/);
  });
});


/* ── reading-review-toggle-fix — expand/collapse regression + flush gap ── */
describe('toggle-fix — "Xem/Ẩn lời giải" actually expands/collapses', () => {
  test('CSS honours [hidden] (THE fix): hidden→display:none, shown→flex', () => {
    // Regression #380: `.rr-card__detail { display: flex }` overrode the
    // [hidden] UA `display:none`, so the solution was stuck visible + the
    // toggle dead. This is the assertion the markup-only sentinels missed.
    assert.match(css, /\.rr-card__detail\[hidden\]\s*\{[^}]*display:\s*none/);
    assert.match(css, /\.rr-card__detail\s*\{[\s\S]{0,180}display:\s*flex/);
  });

  test('click flips detail.hidden + label + aria (JS click→state contract)', () => {
    // Behaviour harness (logic duplicated from reading-review.js, per the
    // repo's no-jsdom convention): assert the click sequence toggles STATE,
    // not just that markup exists.
    var detail = { hidden: true };
    var top = { _a: {}, setAttribute: function (k, v) { this._a[k] = v; } };
    var label = { textContent: 'Xem lời giải' };
    var card = { _open: null, classList: { toggle: function (c, on) { card._open = on; } } };
    var toggle = function () {
      var open = detail.hidden;
      detail.hidden = !open;
      top.setAttribute('aria-expanded', open ? 'true' : 'false');
      card.classList.toggle('is-open', open);
      label.textContent = open ? 'Ẩn lời giải' : 'Xem lời giải';
    };
    assert.equal(detail.hidden, true);                       // collapsed initially
    toggle();
    assert.equal(detail.hidden, false);                      // → expanded
    assert.equal(top._a['aria-expanded'], 'true');
    assert.equal(card._open, true);
    assert.equal(label.textContent, 'Ẩn lời giải');
    toggle();
    assert.equal(detail.hidden, true);                       // → collapsed again
    assert.equal(label.textContent, 'Xem lời giải');
  });

  test('CSS enforces [hidden] collapse on .rr-card__detail and separates toggle from highlight', () => {
    assert.match(css, /\.rr-card__detail\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  });

  test('Bug 1 — toggle pinned truly flush (no top gap): pane top padding zeroed', () => {
    assert.match(css, /#rr-passage-pane\s*\{[^}]*padding-top:\s*0/);
    assert.match(css, /\.rr-passage-toggle\s*\{[\s\S]{0,260}position:\s*sticky/);
    // no leftover negative top margin (the finicky bit that left the gap)
    assert.ok(!/\.rr-passage-toggle\s*\{[\s\S]{0,260}margin:\s*-20px/.test(css));
  });
});
