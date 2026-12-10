/**
 * frontend/tests/reading-translation-vi.test.mjs
 *
 * Display Passage Translation (translation_vi) — the full Vietnamese translation
 * carried in a reading passage's MD frontmatter is surfaced on BOTH page types
 * (vocab-reading + skill-practice).
 *
 * reading-l1l2-grammar-toggle UPDATE: the standalone "Xem bản dịch" collapsible
 * panel was subsumed into the shared 3-toggle pane swapper (Gốc / Dịch /
 * Grammar) — the translation is now the "Bài dịch" pane of that bar. This file
 * keeps the translation_vi contract (both pages surface it; XSS-safe; graceful
 * absence; token-driven styles); the full toggle BEHAVIOUR is covered in
 * reading-l1l2-grammar-toggle.test.mjs.
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

let css;
before(() => {
  css     = read('frontend/css/reading-vocab.css');
});

const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

// LEGACYJS-0075 W6: reading-vocab-passage.js, reading-skill-exercise.js, and
// components/reading-passage-panes.js retired; Next `ReadingDetail` owns
// translation_vi tabs, XSS-safe paragraph rendering, and graceful absence
// (`reading-detail-next-behavior.test.mjs`, `tests/react/reading-practice-support.test.tsx`).

describe('C — token-driven, theme-aware styles', () => {
  test('VI pane styles exist and use design tokens', () => {
    const c = stripComments(css);
    assert.match(c, /\.rv-pane--vi\s*\{[\s\S]{0,400}var\(--av-/);
  });
  test('no undefined --av-space tokens (scale skips 5/7/9/…)', () => {
    const block = stripComments(css).match(/\.rv-panes[\s\S]*?(?=\n\.rv-questions)/);
    assert.ok(block, 'pane block present');
    assert.ok(!/--av-space-(5|7|9|10|11|13|14|15)\b/.test(block[0]),
      'pane styles must not reference undefined spacing tokens');
  });
});
