import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

const css = read('frontend/public/css/reading-vocab.css');
const pages = [
  ['vocab', read('frontend/public/pages/reading-vocab-passage.html')],
  ['skill', read('frontend/public/pages/reading-skill-exercise.html')],
];

describe('Reading passage workspace redesign', () => {
  test('both detail pages expose the same orientation, metadata, reader, and question surfaces', () => {
    for (const [name, html] of pages) {
      for (const hook of ['rv-detail__header', 'rv-detail__facts', 'rv-difficulty',
        'rv-estimated-time', 'rv-word-count', 'rv-topic-tags', 'rv-reader', 'rv-questions']) {
        assert.match(html, new RegExp(`(?:class|id)="[^"]*${hook}`), `${name}: missing ${hook}`);
      }
      assert.doesNotMatch(html, /style="color:\s*var\(--av-text-secondary\)/,
        `${name}: back-link appearance belongs in shared CSS`);
    }
  });

  // LEGACYJS-0075 W6: reading-vocab-passage.js, reading-skill-exercise.js, and
  // components/reading-questions.js retired in favour of Next `ReadingDetail`
  // (`reading-detail-next-behavior.test.mjs`, `reading-detail-next-model.test.mjs`,
  // `tests/react/reading-practice-support.test.tsx`).

  test('CSS keeps reading-only reader collapse rule', () => {
    assert.match(css, /\.rv-passage-layout--reading-only\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/);
  });

  test('workspace is split-scroll on desktop and normal document flow on mobile', () => {
    assert.match(css, /\.rv-detail\s*\{[\s\S]{0,180}height:\s*calc\(100dvh/);
    assert.match(css, /\.rv-reader,[\s\S]{0,220}overflow-y:\s*auto/);
    assert.match(css, /@media \(max-width: 860px\)[\s\S]{0,420}\.rv-detail \{[^}]*height:\s*auto/);
    assert.match(css, /@media \(max-width: 860px\)[\s\S]{0,700}overflow-y:\s*visible/);
  });

  test('interactive reading controls retain visible keyboard focus', () => {
    for (const selector of ['rv-back', 'rv-panes__btn', 'rq-option', 'rq-input', 'rq-check']) {
      assert.match(css, new RegExp(`\\.${selector}(?::focus-visible|:focus-within)[^{]*\\{[^}]*outline`),
        `missing keyboard focus treatment for ${selector}`);
    }
  });

  test('RD-INPUT-OVERFLOW-1: .rq-input uses border-box and stays bounded inside question cards', () => {
    const match = css.match(/\.rq-input\s*\{([^}]*)\}/);
    assert.ok(match, 'missing .rq-input rule in reading-vocab.css');
    assert.match(match[1], /box-sizing:\s*border-box/);
    assert.match(match[1], /max-width:\s*100%/);
    assert.match(match[1], /min-width:\s*0/);
  });
});
