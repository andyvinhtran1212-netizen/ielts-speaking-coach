/**
 * Reading library redesign — shared hierarchy and interaction contracts.
 * The four legacy pages and their Next shells intentionally share one CSS and
 * one controller per library; these sentinels keep the redesign coherent.
 */

import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...rel) => readFileSync(join(__dirname, '..', ...rel), 'utf8');

const PAGE_NAMES = ['reading-vocab', 'reading-skill', 'reading-test', 'reading-mini-test'];
const PAGES = PAGE_NAMES.map((name) => read('pages', `${name}.html`));
// LEGACYJS-0075 W6: reading-vocab.js, reading-skill.js, reading-test.js, and
// reading-mini-test.js retired in favour of Next Reading library routes.
const ROUTES = ['/reading/vocab', '/reading/skill', '/reading/test', '/reading/mini-test'];
const ACTIVE_LABELS = ['Vocab Reading', 'Skill Practice', 'Full Tests', 'Mini Tests'];
const NEXT_SHELLS = ['vocab', 'skill', 'test', 'mini-test'].map((name) =>
  read('app', '(authed-reading)', 'reading', name, 'page-shell.tsx'));
const READING_VOCAB_BEHAVIOR = read(
  'app', '(authed-reading)', 'reading', 'vocab', 'reading-vocab-behavior.tsx');
const READING_SKILL_BEHAVIOR = read(
  'app', '(authed-reading)', 'reading', 'skill', 'reading-skill-behavior.tsx');
const READING_TEST_BEHAVIOR = read(
  'app', '(authed-reading)', 'reading', 'test', 'reading-test-behavior.tsx');
const READING_MINI_TEST_BEHAVIOR = read(
  'app', '(authed-reading)', 'reading', 'mini-test', 'reading-mini-test-behavior.tsx');
const NEXT_BEHAVIORS = [
  READING_VOCAB_BEHAVIOR,
  READING_SKILL_BEHAVIOR,
  READING_TEST_BEHAVIOR,
  READING_MINI_TEST_BEHAVIOR,
];
const NEXT_SURFACES = NEXT_SHELLS.map((shell, index) =>
  `${shell}\n${NEXT_BEHAVIORS[index]}`);
const CSS = read('css', 'reading-vocab.css');

describe('Reading libraries — shared information hierarchy', () => {
  it('gives every library a summary hero, result toolbar, and clear-filter action', () => {
    for (const [index, html] of PAGES.entries()) {
      assert.match(html, /class="rv-header rv-header--/,
        `${PAGE_NAMES[index]} missing redesigned hero`);
      assert.match(html, /class="rv-header__stats"/,
        `${PAGE_NAMES[index]} missing truthful summary facts`);
      assert.match(html, /id="rv-total-count"/,
        `${PAGE_NAMES[index]} missing live item count`);
      assert.match(html, /class="rv-library__toolbar"/,
        `${PAGE_NAMES[index]} missing library toolbar`);
      assert.match(html, /id="rv-result-count"[^>]*aria-live="polite"/,
        `${PAGE_NAMES[index]} missing accessible result count`);
      assert.match(html, /id="clear-filters"[^>]*hidden/,
        `${PAGE_NAMES[index]} missing clear-filter action`);
    }
  });

  it('keeps all four canonical Reading routes in every switcher', () => {
    for (const [pageIndex, html] of PAGES.entries()) {
      assert.match(html, new RegExp(`is-active" aria-current="page">${ACTIVE_LABELS[pageIndex]}</a>`));
      for (const [routeIndex, path] of ROUTES.entries()) {
        if (routeIndex !== pageIndex) assert.ok(html.includes(`href="${path}"`));
      }
    }
  });

  it('keeps the Next shells aligned with the legacy DOM hooks', () => {
    for (const [index, surface] of NEXT_SURFACES.entries()) {
      assert.match(surface, /className="rv-header rv-header--/);
      assert.match(surface, /id="rv-total-count"/);
      assert.match(surface, /id="rv-result-count"/);
      assert.match(surface, /id="clear-filters"/);
    }
  });
});

// LEGACYJS-0075 W6: controller regex checks over deleted reading-{vocab,skill,test,mini-test}.js
// retired; card CTAs, aria-label, result totals (`total > shown`), reset filters, and mini-test
// non-fabricated defaults live in Next Reading library behaviors (`reading-w6-behavior.test.tsx`,
// `reading-test-meta-s072.test.tsx`, `reading-libraries-and-search-labels.test.tsx`).

describe('Reading libraries — responsive and accessible styling', () => {
  // RD-LIBNAV-390-1 (D-091): narrow screens switch `.rv-libnav` from horizontal snap scroll
  // to a 2x2 grid inside `@media (max-width: 620px)` so all 4 library links stay visible.
  it('provides touch targets, 2-column mobile grid tabs, and reduced motion', () => {
    assert.match(CSS, /\.rv-filters select[\s\S]*min-height: 44px/);
    assert.match(
      CSS,
      /@media \(max-width: 620px\)[\s\S]*\.rv-libnav\s*\{[\s\S]*display:\s*grid;[\s\S]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
    );
    assert.match(CSS, /@media \(prefers-reduced-motion: reduce\)/);
  });
});
