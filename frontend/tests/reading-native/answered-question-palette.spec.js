// EXAM-ANSWERED-CARD-PALETTE-1. An answered question gets its own card colour. With the dark and yellow-on-blue
// colours from Options that card stayed near white under light text, so an answer made its own question unreadable.
// Measured from the colours the browser resolved. All questions here are invented.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, installReadingHarness, testBundle } = require('./reading-native-harness');

const ROOMS = [['the player used today', false], ['the new room', true]];

for (const [where, room] of ROOMS) for (const palette of ['default', 'cream', 'dark', 'yellow-on-blue']) {
  test(`Reading, ${where}, "${palette}" colours: an answered question stays readable`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.addInitScript((value) => localStorage.setItem('ielts-exam-theme', value), palette);
    await installReadingHarness(page, {
      examRooms: room ? ['reading'] : [], bundle: testBundle(),
      inProgress: {
        attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next',
        answers: [{ q_num: 1, user_answer: 'lamp' }, { q_num: 3, user_answer: 'A' }],
      },
    });
    await page.getByRole('button', { name: room ? 'Continue' : 'Resume test', exact: true }).click();
    const cards = page.locator('.exam-q.is-answered');
    await expect(cards).toHaveCount(2);
    // The new room locks its fields for a moment, and a locked field has other colours.
    await expect(cards.locator('input').first()).toBeEnabled();
    // The page fades from one set of colours to the next: measure when that is over.
    await page.evaluate(() => Promise.allSettled(document.body.getAnimations().map((animation) => animation.finished)));
    const texts = await cards.evaluateAll((roots) => {
      const parse = (value) => { const n = (value.match(/[\d.]+/g) || []).map(Number); return value.startsWith('color(srgb') ? [...n.slice(0, 3).map((v) => v * 255), n[3] ?? 1] : [...n.slice(0, 3), n[3] ?? 1]; };
      const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
      const lin = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      const ratio = (el) => {
        const layers = [];
        for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c[3] > 0) layers.push(c); if (c[3] >= 1) break; }
        const bg = layers.reverse().reduce((under, layer) => over(layer, under), [255, 255, 255]);
        const [hi, lo] = [lum(over(parse(getComputedStyle(el).color), bg)), lum(bg)].sort((x, y) => y - x);
        return Number(((hi + 0.05) / (lo + 0.05)).toFixed(2));
      };
      return roots.flatMap((root) => [root, ...root.querySelectorAll('*')])
        .filter((el) => el.matches('input[type="text"], input:not([type])') || [...el.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim()))
        .filter((el) => el.checkVisibility()).map((el) => ({ el: `${el.tagName}.${el.className}`, ratio: ratio(el) }));
    });
    expect(texts.length).toBeGreaterThan(3);
    expect(texts.filter(({ ratio }) => ratio < 4.5)).toEqual([]);
  });
}
