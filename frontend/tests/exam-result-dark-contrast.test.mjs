import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const tokensCss = readFileSync(fileURLToPath(new URL('../public/css/aver-design/tokens.css', import.meta.url)), 'utf8');
const mockupCss = readFileSync(fileURLToPath(new URL('../public/css/reading-exam-mockup.css', import.meta.url)), 'utf8');
const examCss = readFileSync(fileURLToPath(new URL('../public/css/reading-exam.css', import.meta.url)), 'utf8');
const listeningUiCss = readFileSync(fileURLToPath(new URL('../public/css/listening-test-ui.css', import.meta.url)), 'utf8');
const resultCss = readFileSync(fileURLToPath(new URL('../public/css/exam-result-next.css', import.meta.url)), 'utf8');

function parseColor(value, fallbackBg = [0, 0, 0]) {
  const s = value.trim();
  const hex = s.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const rgba = s.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/i);
  assert.ok(rgba, `unexpected color value: ${value}`);
  const r = Number(rgba[1]);
  const g = Number(rgba[2]);
  const b = Number(rgba[3]);
  const a = rgba[4] == null ? 1 : Number(rgba[4]);
  return [
    Math.round(r * a + fallbackBg[0] * (1 - a)),
    Math.round(g * a + fallbackBg[1] * (1 - a)),
    Math.round(b * a + fallbackBg[2] * (1 - a)),
  ];
}

function resolveColorMix(expr, resolveToken, fallbackBg) {
  const m = expr.match(/^color-mix\(in srgb,\s*(.+?)\s+(\d+)%,\s*(.+)\)$/i);
  if (!m) return parseColor(expr, fallbackBg);
  const pct = Number(m[2]) / 100;
  const c2 = parseColor(resolveToken(m[3].trim()), fallbackBg);
  const c1 = parseColor(resolveToken(m[1].trim()), c2);
  return [
    Math.round(c1[0] * pct + c2[0] * (1 - pct)),
    Math.round(c1[1] * pct + c2[1] * (1 - pct)),
    Math.round(c1[2] * pct + c2[2] * (1 - pct)),
  ];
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

function resolveVar(getComputedStyle, el, raw, seen = new Set()) {
  const trimmed = raw.trim();
  const m = trimmed.match(/^var\((--[^,\s)]+)(?:,\s*([^)]+))?\)$/);
  if (!m) return trimmed;
  if (seen.has(m[1])) return m[2]?.trim() || trimmed;
  seen.add(m[1]);
  let val = '';
  for (let cur = el; cur; cur = cur.parentElement) {
    val = getComputedStyle(cur).getPropertyValue(m[1]).trim();
    if (val) break;
  }
  val = val || m[2]?.trim() || '';
  return resolveVar(getComputedStyle, el, val, seen);
}

function getEffectiveProp(getComputedStyle, el, prop) {
  for (let cur = el; cur; cur = cur.parentElement) {
    const st = getComputedStyle(cur);
    const val = prop === 'background'
      ? ((st.backgroundColor && !/^rgba\(0,\s*0,\s*0,\s*0\)$/.test(st.backgroundColor) && st.backgroundColor !== 'transparent')
        ? st.backgroundColor
        : (st.background || '')).trim()
      : (st[prop] || '').trim();
    if (val && val !== 'inherit' && val !== 'transparent' && val !== 'none' && !/^rgba\(0,\s*0,\s*0,\s*0\)$/.test(val)) return val;
  }
  return '';
}

function resolveRgb(getComputedStyle, el, raw, fallbackBg = [0, 0, 0]) {
  const resolved = resolveVar(getComputedStyle, el, raw);
  if (/^color-mix\(/i.test(resolved)) {
    return resolveColorMix(resolved, (tok) => resolveVar(getComputedStyle, el, tok), fallbackBg);
  }
  return parseColor(resolved, fallbackBg);
}

describe('K-70 exam-result-next dark mode & action-pill contrast (Reading & Listening)', () => {
  for (const appTheme of ['light', 'dark']) {
    for (const examTheme of ['default', 'cream', 'dark', 'yellow-on-blue']) {
      test(`Reading & Listening "Làm gì tiếp" block and action pills keep >= 4.5:1 contrast (${appTheme} app, ${examTheme} exam)`, () => {
        const dom = new JSDOM(`
          <html data-theme="${appTheme}">
            <head><style>${tokensCss}\n${mockupCss}\n${examCss}\n${listeningUiCss}\n${resultCss}</style></head>
            <body class="exam-chrome" data-exam-theme="${examTheme}">
              <main class="exam-result-shell">
                <header class="exam-result-heading">
                  <div><p class="exam-result-eyebrow">READING · HOÀN THÀNH</p><h1>Kết quả</h1></div>
                  <span class="exam-result-status">Đã nộp</span>
                </header>
                <div class="exam-result-question-map">
                  <span class="is-correct">1</span>
                  <span class="is-wrong">2</span>
                </div>
                <section class="exam-result-next-step">
                  <div>
                    <p class="exam-result-eyebrow">BƯỚC TIẾP THEO</p>
                    <h2>Làm gì tiếp</h2>
                    <p>So sánh bài đọc, đáp án và giải thích chi tiết từng câu.</p>
                  </div>
                  <div class="exam-result-actions">
                    <a class="exam-btn exam-btn--primary" href="/reading/review">Xem lại đáp án →</a>
                    <button class="exam-btn" type="button">Làm lại đề này</button>
                    <a class="ft-control-btn" href="/listening/review">Xem lại đáp án →</a>
                    <button class="ft-control-btn ghost" type="button">Làm lại đề này</button>
                  </div>
                </section>
              </main>
            </body>
          </html>
        `);
        try {
          const { document, getComputedStyle } = dom.window;
          const shell = document.querySelector('.exam-result-shell');
          const pageBg = resolveRgb(getComputedStyle, shell, getEffectiveProp(getComputedStyle, shell, 'background'));

          const nextBox = document.querySelector('.exam-result-next-step');
          const nextBg = resolveRgb(getComputedStyle, nextBox, getEffectiveProp(getComputedStyle, nextBox, 'background'), pageBg);

          if (examTheme === 'yellow-on-blue') {
            // Accessibility preset stays yellow-on-blue even when app is dark
            const heading = nextBox.querySelector('h2');
            const headingFg = resolveRgb(getComputedStyle, heading, getEffectiveProp(getComputedStyle, heading, 'color'), nextBg);
            assert.deepEqual(headingFg, [255, 233, 107], 'yellow-on-blue preserves #ffe96b text');
            assert.deepEqual(pageBg, [10, 42, 90], 'yellow-on-blue preserves #0a2a5a page surface');
          } else if (examTheme === 'dark' || appTheme === 'dark' && examTheme === 'default') {
            // Never stay on the light mint #DDEDEB (rgb 221, 237, 235) in dark contexts
            assert.ok(nextBg[0] < 100 && nextBg[1] < 100 && nextBg[2] < 100,
              `expected dark surface for Làm gì tiếp in (${appTheme}, ${examTheme}), got rgb(${nextBg.join(',')})`);
          }

          const eyebrow = nextBox.querySelector('.exam-result-eyebrow');
          const heading = nextBox.querySelector('h2');
          const copy = nextBox.querySelector('div > p:last-child');
          for (const [label, el] of [['eyebrow', eyebrow], ['heading', heading], ['copy', copy]]) {
            const fg = resolveRgb(getComputedStyle, el, getEffectiveProp(getComputedStyle, el, 'color'), nextBg);
            const ratio = contrastRatio(fg, nextBg);
            assert.ok(ratio >= 4.5, `${label} contrast ${ratio.toFixed(2)} < 4.5 in (${appTheme}, ${examTheme})`);
          }

          const statusPill = document.querySelector('.exam-result-status');
          const statusBg = resolveRgb(getComputedStyle, statusPill, getEffectiveProp(getComputedStyle, statusPill, 'background'), pageBg);
          const statusFg = resolveRgb(getComputedStyle, statusPill, getEffectiveProp(getComputedStyle, statusPill, 'color'), statusBg);
          assert.ok(contrastRatio(statusFg, statusBg) >= 4.5,
            `status pill contrast ${contrastRatio(statusFg, statusBg).toFixed(2)} < 4.5 in (${appTheme}, ${examTheme})`);

          for (const selector of ['.exam-btn--primary', '.exam-btn:not(.exam-btn--primary)', '.ft-control-btn:not(.ghost)', '.ft-control-btn.ghost']) {
            const btn = nextBox.querySelector(selector);
            const bg = resolveRgb(getComputedStyle, btn, getEffectiveProp(getComputedStyle, btn, 'background'), nextBg);
            const fg = resolveRgb(getComputedStyle, btn, getEffectiveProp(getComputedStyle, btn, 'color'), bg);
            const ratio = contrastRatio(fg, bg);
            assert.ok(ratio >= 4.5, `${selector} contrast ${ratio.toFixed(2)} < 4.5 in (${appTheme}, ${examTheme})`);
          }
        } finally {
          dom.window.close();
        }
      });
    }
  }

  test('exam-result-next.css includes @media (prefers-color-scheme: dark) fallback with zero raw hex literals', () => {
    assert.match(resultCss, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme\]\)\s+body:not\(\[data-exam-theme="cream"\]\):not\(\[data-exam-theme="dark"\]\):not\(\[data-exam-theme="yellow-on-blue"\]\)\s+\.exam-result-shell/);
    assert.doesNotMatch(resultCss, /#[0-9a-fA-F]{3,8}\b/);
  });
});
