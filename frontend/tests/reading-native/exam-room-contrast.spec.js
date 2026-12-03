// EXAMREAD-0067 H80: in the Reading exam room the passage title and the Options button must stay legible in dark mode.
// Before the fix the "default" Options palette kept the legacy `--exam-text-*` light values while the bars and panes
// followed the app theme, so in dark mode the title was dark on dark (1.05:1) and Options was white on the cream bar (1.24:1).
// Instruction blocks and answered cards are measured too: they sit on surfaces the same tokens colour.
// The ratio is computed from the colours the browser resolved (text colour over the first opaque background above it),
// not read from the CSS, so it fails for any rule that brings the problem back. Axe is not a dependency of this suite.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, installReadingHarness } = require('./reading-native-harness');

const ROOM = '/reading/exam/session?test_id=RD-NATIVE-1&exam_room=on';
const AA = 4.5;

/** WCAG contrast of the element's text colour against what is behind it, measured in the page. */
function measure(selector) {
  return (page) => page.evaluate((sel) => {
    const parse = (value) => (value.match(/[\d.]+/g) || []).map(Number);
    const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    const over = (top, under) => { const a = top[3] ?? 1; return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)); };
    const el = document.querySelector(sel);
    if (!el) return null;
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c.length >= 3 && (c[3] ?? 1) > 0) { layers.push(c); if ((c[3] ?? 1) >= 1) break; }
    }
    let bg = [255, 255, 255];
    for (const layer of layers.reverse()) bg = over(layer, bg);
    const fgRaw = parse(getComputedStyle(el).color);
    const fg = over(fgRaw, bg);
    const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return { ratio: (hi + 0.05) / (lo + 0.05), fg, bg };
  }, selector);
}

const TARGETS = {
  'passage title': '.reading-room-palette .exam-passage__title',
  'Options button': 'button.exam-tool',
};
// Surfaces the default palette's tokens colour; the other three palettes keep their own answered-card colour (follow-up).
const DEFAULT_ONLY = {
  'instruction block': '.exam-questions__instructions',
  'answered question card': '.exam-q.is-answered',
  'typed short answer': '.exam-q.is-answered input',
};

for (const width of [1280, 390]) {
  for (const scheme of ['light', 'dark']) {
    for (const palette of ['default', 'cream', 'dark', 'yellow-on-blue']) {
      test(`${width}px, ${scheme} mode, "${palette}" palette: title, Options, instructions and an answered card reach AA`, async ({ page }) => {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme: scheme });
        await page.addInitScript((value) => localStorage.setItem('ielts-exam-theme', value), palette);
        await installReadingHarness(page, {
          route: ROOM,
          inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [{ q_num: 1, user_answer: 'kept' }] },
        });
        await page.getByRole('button', { name: 'Continue' }).click();
        await expect(page.locator('[data-exam-room]').first()).toBeVisible();
        // Keyboard focus ring of Options (WCAG 1.4.11, 3:1): the ring colour over the bar behind it.
        await page.locator('button.exam-tool').focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        const ring = await page.evaluate(() => {
          const el = document.querySelector('button.exam-tool');
          const parse = (v) => (v.match(/[\d.]+/g) || []).map(Number);
          const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
          const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
          let bg = [255, 255, 255];
          for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c.length >= 3 && (c[3] ?? 1) >= 1) { bg = c; break; } }
          const ringColour = parse(getComputedStyle(el).outlineColor);
          const [hi, lo] = [lum(ringColour), lum(bg)].sort((x, y) => y - x);
          return { focused: document.activeElement === el, ratio: (hi + 0.05) / (lo + 0.05), ringColour, bg };
        });
        expect(ring.focused, 'Options has keyboard focus').toBe(true);
        expect(ring.ratio, `Options focus ring ${JSON.stringify(ring.ringColour)} on ${JSON.stringify(ring.bg)}`).toBeGreaterThanOrEqual(3);
        for (const [name, selector] of Object.entries(palette === 'default' ? { ...TARGETS, ...DEFAULT_ONLY } : TARGETS)) {
          const m = await measure(selector)(page);
          expect(m, `${name} is on the page`).not.toBeNull();
          expect(m.ratio, `${name}: text ${JSON.stringify(m.fg.map(Math.round))} on ${JSON.stringify(m.bg.map(Math.round))}`).toBeGreaterThanOrEqual(AA);
        }
      });
    }
  }
}
