import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  normalizeTextSize,
  TEXT_SIZE_STORAGE_KEY,
  TEXT_SIZES,
} from '../lib/listening-text-size.mjs';

const CSS = ['reading-exam-mockup.css', 'ielts-test-paper.css', 'listening-test-next.css']
  .map((name) => readFileSync(new URL(`../public/css/${name}`, import.meta.url), 'utf8'));

function stylesAtWidth(width) {
  const parser = new JSDOM(CSS.map((text) => `<style>${text}</style>`).join(''));
  function applicable(rules) {
    return [...rules].flatMap((rule) => {
      if (!rule.media) return rule.cssRules ? [] : [rule.cssText];
      const query = rule.media.mediaText;
      if (/prefers-|print|orientation/.test(query)) return [];
      const max = query.match(/max-width:\s*(\d+)px/);
      const min = query.match(/min-width:\s*(\d+)px/);
      return (!max || width <= Number(max[1])) && (!min || width >= Number(min[1]))
        ? applicable(rule.cssRules) : [];
    });
  }
  const selected = [...parser.window.document.styleSheets]
    .flatMap((sheet) => applicable(sheet.cssRules)).join('\n');
  parser.window.close();
  return selected;
}

function resolveFontPx(el, getComputedStyle) {
  let factor = 1;
  let cur = el;
  while (cur && cur.nodeType === 1) {
    const fs = getComputedStyle(cur).fontSize;
    if (!fs) { cur = cur.parentElement; continue; }
    if (fs.endsWith('px')) return Number.parseFloat(fs) * factor;
    if (fs.endsWith('em') && !fs.endsWith('rem')) factor *= Number.parseFloat(fs);
    else return Number.NaN;
    cur = cur.parentElement;
  }
  return 16 * factor;
}

test('shares the Reading localStorage key and exposes frozen size options', () => {
  assert.equal(TEXT_SIZE_STORAGE_KEY, 'ielts-text-size');
  assert.deepEqual(TEXT_SIZES, ['small', 'medium', 'large']);
  assert.equal(Object.isFrozen(TEXT_SIZES), true);
});

test('normalizeTextSize accepts only small, medium, and large', () => {
  assert.equal(normalizeTextSize('small'), 'small');
  assert.equal(normalizeTextSize('medium'), 'medium');
  assert.equal(normalizeTextSize('large'), 'large');
});

test('normalizeTextSize defaults any missing or invalid value to medium', () => {
  for (const invalid of [undefined, null, '', 'xl', 'LARGE', ' small ', '18px', 16, {}]) {
    assert.equal(normalizeTextSize(invalid), 'medium');
  }
});

test('listening-next-shell cascade preserves Medium px parity and scales cleanly at 1280px and 390px', () => {
  const fixture = (width, size) => new JSDOM(`
    <style>${stylesAtWidth(width)}</style>
    <body class="exam-chrome" data-text-size="${size}">
      <main class="listening-next-shell is-testing">
        <article class="ielts-test-paper">
          <section class="ielts-section">
            <div class="ielts-section-label">PART 1</div>
            <h2 class="ielts-section-title">Questions 1-10</h2>
            <section class="ielts-question-block">
              <div class="ielts-block-header">Questions 1-5</div>
              <div class="ielts-instruction">Complete the table.</div>
              <span class="ielts-question-num" id="plain-num">1</span>
              <input class="ielts-gap-input" id="plain-gap" />
              <table class="ielts-table">
                <tbody><tr><td><span class="ielts-question-num" id="td-num">2</span><input class="ielts-gap-input" id="td-gap" /></td></tr></tbody>
              </table>
              <table class="listening-next-match-table"><thead><tr><th>Item</th></tr></thead></table>
              <div class="listening-next-flow-chart"><h3>Steps</h3></div>
            </section>
          </section>
        </article>
      </main>
    </body>
  `);

  for (const [size, paperPx] of [['small', 15], ['medium', 16], ['large', 18]]) {
    const desktop = fixture(1280, size);
    try {
      const { document, getComputedStyle } = desktop.window;
      const px = (sel) => resolveFontPx(document.querySelector(sel), getComputedStyle);
      assert.equal(px('.ielts-test-paper'), paperPx);
      assert.ok(Math.abs(px('.ielts-section-label') - paperPx * 0.75) < 0.05);
      assert.ok(Math.abs(px('.ielts-section-title') - paperPx * 1.3125) < 0.05);
      assert.ok(Math.abs(px('.ielts-block-header') - paperPx) < 0.05);
      assert.ok(Math.abs(px('.ielts-instruction') - paperPx * 0.9375) < 0.05);
      assert.ok(Math.abs(px('#plain-num') - paperPx * 0.8125) < 0.05);
      assert.ok(Math.abs(px('#plain-gap') - paperPx * 0.9375) < 0.05);
      assert.ok(Math.abs(px('.listening-next-match-table thead th') - paperPx * 0.8125) < 0.05);
      assert.ok(Math.abs(px('.listening-next-flow-chart h3') - paperPx * 1.125) < 0.05);
    } finally { desktop.window.close(); }

    const mobile = fixture(390, size);
    try {
      const { document, getComputedStyle } = mobile.window;
      const px = (sel) => resolveFontPx(document.querySelector(sel), getComputedStyle);
      assert.equal(px('.ielts-test-paper'), paperPx);
      assert.ok(Math.abs(px('.ielts-table td') - paperPx * 0.875) < 0.05);
      assert.ok(Math.abs(px('#td-gap') - paperPx * 0.9375) < 0.05);
      assert.ok(Math.abs(px('#td-num') - paperPx * 0.8125) < 0.05);
    } finally { mobile.window.close(); }
  }
});
