import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const css = ['reading-exam-mockup.css', 'reading-exam.css', 'reading-exam-next.css']
  .map(name => readFileSync(fileURLToPath(new URL(`../public/css/${name}`, import.meta.url)), 'utf8'));

// Apply the real stylesheet cascade at each viewport. JSDOM does not evaluate
// media queries, so select only their matching width branches before computing
// layout declarations. Actual hit testing is covered by the native browser sweep.
function stylesAtWidth(width) {
  const parser = new JSDOM(css.map(text => `<style>${text}</style>`).join(''));
  function applicable(rules) {
    return [...rules].flatMap(rule => {
      if (!rule.media) return rule.cssRules ? [] : [rule.cssText];
      const query = rule.media.mediaText;
      if (/prefers-|print|orientation/.test(query)) return [];
      const max = query.match(/max-width:\s*(\d+)px/);
      const min = query.match(/min-width:\s*(\d+)px/);
      return (!max || width <= Number(max[1])) && (!min || width >= Number(min[1]))
        ? applicable(rule.cssRules) : [];
    });
  }
  const selected = [...parser.window.document.styleSheets].flatMap(sheet => applicable(sheet.cssRules)).join('\n');
  parser.window.close();
  return selected;
}

describe('native Reading palette expands the active part with stable question targets', () => {
  for (const width of [1180, 1280, 390, 375]) {
    test(`effective cascade at ${width}px preserves nonshrinking groups and button targets`, () => {
      let qNum = 0;
      const groups = [13, 13, 14].map((count, index) => `<div class="exam-palette__group${index === 0 ? ' is-active' : ''}"><button class="exam-palette__group-label">Part ${index + 1}</button><div class="exam-palette__group-btns" ${index ? 'hidden' : ''}>${Array.from({ length: count }, () => `<button class="exam-palette__q" data-q="${++qNum}">${qNum}</button>`).join('')}</div></div>`).join('');
      const dom = new JSDOM(`<style>${stylesAtWidth(width)}</style><div class="exam-chrome reading-next-player-page"><footer class="exam-palette"><div class="exam-palette__grid">${groups}</div><div class="exam-palette__actions"></div></footer></div>`);
      try {
        const { document, getComputedStyle } = dom.window;
        const grid = getComputedStyle(document.querySelector('.exam-palette__grid'));
        assert.equal(grid.display, 'flex');
        assert.equal(grid.flexWrap, width <= 760 ? 'wrap' : 'nowrap');
        assert.equal(grid.overflow, 'visible');
        assert.equal(grid.minWidth, '0');
        for (const group of document.querySelectorAll('.exam-palette__group')) {
          const style = getComputedStyle(group);
          assert.equal(style.display, width <= 760 ? 'contents' : 'flex');
          assert.equal(style.flexShrink, group.classList.contains('is-active') ? '1' : '0');
          assert.equal(style.flexGrow, group.classList.contains('is-active') ? '1' : '0');
          assert.equal(style.flexBasis, 'auto');
          assert.equal(style.flexDirection, 'row');
          const buttons = getComputedStyle(group.querySelector('.exam-palette__group-btns'));
          assert.equal(buttons.display, group.classList.contains('is-active') ? 'flex' : 'none');
          assert.equal(buttons.overflowX, 'auto');
        }
        for (const button of document.querySelectorAll('.exam-palette__q')) {
          const style = getComputedStyle(button);
          assert.equal(style.width, width <= 760 ? '44px' : '32px');
          assert.equal(style.height, width <= 760 ? '44px' : '34px');
          assert.equal(style.flexShrink, '0');
        }
        assert.deepEqual([...document.querySelectorAll('.exam-palette__q')].map(button => Number(button.dataset.q)), Array.from({ length: 40 }, (_, i) => i + 1));
      } finally { dom.window.close(); }
    });
  }
});

describe('native Reading existing exam themes keep text and surfaces paired', () => {
  for (const theme of ['dark', 'yellow-on-blue']) {
    test(`${theme} uses exam surface and foreground tokens for questions, banks and answer controls`, () => {
      const dom = new JSDOM(`<style>${stylesAtWidth(390)}</style><body class="exam-chrome reading-next-player-page" data-exam-theme="${theme}"><section class="exam-questions"><div class="exam-questions__part-heading"><strong>2</strong></div><div class="exam-gap-box"><span class="exam-summary__gnum">20</span></div><div class="exam-diagram-container"></div><strong class="exam-headings-box__roman">i</strong><strong class="exam-features-box__roman">A</strong><strong class="exam-endings-box__roman">B</strong><strong class="exam-word-bank-box__roman">C</strong><span class="exam-q__option-prefix">A</span><select class="exam-q__select"><option>A</option></select><input class="exam-q__gap exam-q__gap--inline"><button class="reading-next-flow-flag" aria-pressed="false">Flag</button><button class="reading-next-flow-flag" aria-pressed="true">Flag</button></section></body>`);
      try {
        const { document, getComputedStyle } = dom.window;
        assert.equal(getComputedStyle(document.body).getPropertyValue('--exam-surface-page').trim(), 'var(--exam-surface-sunken)');
        assert.equal(getComputedStyle(document.body).getPropertyValue('--exam-border-default').trim(), 'var(--exam-border-strong)');
        for (const element of document.querySelectorAll('.exam-gap-box,.exam-diagram-container')) {
          assert.equal(getComputedStyle(element).background, 'var(--exam-surface-sunken)');
        }
        for (const element of document.querySelectorAll('strong,.exam-summary__gnum,select,.exam-q__option-prefix,input')) {
          assert.equal(getComputedStyle(element).color, 'var(--exam-text-primary)');
        }
        assert.equal(getComputedStyle(document.querySelector('input')).borderBottomColor, 'var(--exam-text-primary)');
        assert.equal(getComputedStyle(document.querySelector('button[aria-pressed="false"]')).color, 'var(--exam-text-muted)');
        assert.equal(getComputedStyle(document.querySelector('button[aria-pressed="true"]')).color, 'var(--av-warning)');
        // JSDOM caches a previously computed normal-state style across focus.
        // Read a fresh focused control; the native browser checks transitions.
        const input = document.createElement('input');
        input.className = 'exam-q__gap exam-q__gap--inline';
        document.querySelector('section').append(input);
        input.focus();
        assert.equal(getComputedStyle(input).outlineColor, 'var(--ielts-current-ring)');
      } finally { dom.window.close(); }
    });
  }

  for (const examTheme of ['default', 'cream', 'dark', 'yellow-on-blue']) {
    test(`bottom-bar Review toggle stays light on navy across app dark mode and ${examTheme} exam theme`, () => {
      const tokensCss = readFileSync(fileURLToPath(new URL('../public/css/aver-design/tokens.css', import.meta.url)), 'utf8');
      const dom = new JSDOM(
        `<html data-theme="dark"><head><style>${tokensCss}\n${stylesAtWidth(1280)}</style></head><body class="exam-chrome reading-next-player-page" data-exam-theme="${examTheme}"><footer class="exam-palette"><div class="exam-palette__actions"><label class="reading-next-review-toggle"><input type="checkbox" /> Review</label></div></footer></body></html>`,
      );
      try {
        const { document, getComputedStyle } = dom.window;
        const toggle = document.querySelector('.reading-next-review-toggle');
        const palette = document.querySelector('.exam-palette');
        assert.equal(getComputedStyle(palette).background, 'var(--ielts-navy)');
        const toggleColor = getComputedStyle(toggle).color;
        assert.notEqual(toggleColor, 'var(--av-text-on-primary)');
        assert.equal(toggleColor, 'rgb(255, 255, 255)');
      } finally { dom.window.close(); }
    });
  }

  function parseRgb(value) {
    const hex = value.trim().match(/^#([0-9a-f]{6})$/i);
    if (hex) {
      const n = parseInt(hex[1], 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    const rgb = value.trim().match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
    assert.ok(rgb, `unexpected color string: ${value}`);
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }

  function contrastRatio(fg, bg) {
    const lum = ([r, g, b]) => [r, g, b].reduce((acc, ch, i) => {
      const c = ch / 255;
      const lin = c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      return acc + lin * [0.2126, 0.7152, 0.0722][i];
    }, 0);
    const l1 = lum(fg);
    const l2 = lum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  const tokensCss = readFileSync(fileURLToPath(new URL('../public/css/aver-design/tokens.css', import.meta.url)), 'utf8');
  for (const appTheme of ['light', 'dark']) {
    for (const examTheme of ['default', 'cream', 'dark', 'yellow-on-blue']) {
      test(`selection-tools buttons keep >= 4.5:1 contrast on navy-2 in ${appTheme} app mode and ${examTheme} exam theme`, () => {
        const dom = new JSDOM(
          `<html data-theme="${appTheme}"><head><style>${tokensCss}\n${stylesAtWidth(1280)}</style></head><body class="exam-chrome reading-next-player-page" data-exam-theme="${examTheme}"><div class="reading-next-selection-tools" role="toolbar"><button type="button">Highlight</button><button type="button">Clear all</button></div></body></html>`,
        );
        try {
          const { document, getComputedStyle } = dom.window;
          const tools = document.querySelector('.reading-next-selection-tools');
          const buttons = [...document.querySelectorAll('.reading-next-selection-tools button')];
          assert.equal(getComputedStyle(tools).background, 'var(--ielts-navy-2)');
          const bgHex = getComputedStyle(document.body).getPropertyValue('--ielts-navy-2').trim();
          assert.equal(bgHex.toLowerCase(), '#2a2a55');
          for (const btn of buttons) {
            const btnColor = getComputedStyle(btn).color;
            assert.notEqual(btnColor, 'var(--av-text-on-primary)');
            assert.equal(btnColor, 'rgb(255, 255, 255)');
            assert.ok(contrastRatio(parseRgb(btnColor), parseRgb(bgHex)) >= 4.5);
          }
        } finally { dom.window.close(); }
      });
    }
  }
});
