// Mục 608 (READING-REVIEW-ERROR-COPY-1): the wrong question's number on the review map and the result band's small line
// reach AA, and "Thử lại" on the old review pages is a full-size target clear of the way back.
// Ratios come from the colours (and opacity) the browser resolved, not from the stylesheet text.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness, resumeTest, submitAnswers } = require('./reading-native-harness');

const AA = 4.5;
const useTheme = (page, theme, palette = null) => page.addInitScript(([t, p]) => {
  localStorage.setItem('av-theme', t);
  if (p) localStorage.setItem('ielts-exam-theme', p);
}, [theme, palette]);

/** Text colour, faded by every opacity above it, over the first opaque background. */
const contrast = (locator) => locator.evaluate((el) => {
  const parse = (value) => {
    const nums = (value.match(/[\d.]+/g) || []).map(Number);
    return value.startsWith('color(srgb') ? [...nums.slice(0, 3).map((n) => n * 255), nums[3] ?? 1] : [...nums.slice(0, 3), nums[3] ?? 1];
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
  const lin = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const layers = [];
  for (let e = el; e; e = e.parentElement) {
    const c = parse(getComputedStyle(e).backgroundColor);
    if (c[3] > 0) layers.push(c);
    if (c[3] >= 1) break;
  }
  const bg = layers.reverse().reduce((under, layer) => over(layer, under), [255, 255, 255]);
  const text = parse(getComputedStyle(el).color);
  for (let e = el; e; e = e.parentElement) text[3] *= Number(getComputedStyle(e).opacity);
  const fg = over(text, bg);
  const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
  return { ratio: Number(((hi + 0.05) / (lo + 0.05)).toFixed(2)), fg: fg.map(Math.round), bg: bg.map(Math.round) };
});

async function expectReadable(locator, name) {
  await expect(locator, name).toBeVisible();
  const measured = await contrast(locator);
  expect(measured.ratio, `${name}: ${JSON.stringify(measured)}`).toBeGreaterThanOrEqual(AA);
}

const review = {
  attempt_id: ATTEMPT, test_id: 'RD-1', title: 'Reading Test 1', status: 'submitted', score: 1, max_score: 3, skill_breakdown: {},
  passages: [{ passage_order: 1, title: 'Libraries', body_markdown: 'Demand fell.' }],
  review: [1, 2, 3].map((n) => ({ q_num: n, passage_order: 1, correct: n === 3, prompt: `Question ${n}`, user_answer: n === 3 ? 'B' : 'A', expected: 'B', solution: {} })),
};
const reviewApi = (reply) => async ({ route, url }) => {
  if (!url.pathname.endsWith(`/attempts/${ATTEMPT}/review`)) return false;
  await route.fulfill({ ...reply, headers: cors });
  return true;
};

for (const theme of ['light', 'dark']) {
  test(`Reading review, ${theme}: the numbers of wrong questions reach AA, chosen or not`, async ({ page }) => {
    await useTheme(page, theme);
    await installReadingHarness(page, { route: `/reading/review?attempt_id=${ATTEMPT}`, handleApi: reviewApi({ json: review }) });
    await expectReadable(page.locator('.rr-nav-q.is-incorrect.is-current'), `${theme}, chosen`);
    await expectReadable(page.locator('.rr-nav-q.is-incorrect:not(.is-current)'), `${theme}, not chosen`);
  });

  for (const palette of ['default', 'cream', 'dark', 'yellow-on-blue']) {
    test(`Reading result, ${theme}, "${palette}" palette: every line of the band reaches AA`, async ({ page }) => {
      await useTheme(page, theme, palette);
      await installReadingHarness(page, {
        inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] },
        handleApi: async ({ route, request, url }) => {
          if (request.method() !== 'POST' || !url.pathname.endsWith('/submit')) return false;
          await route.fulfill({ json: { attempt_id: ATTEMPT, score: 2, max_score: 3, band_estimate: 6.5, per_question: [1, 2, 3].map((n) => ({ q_num: n, user_answer: 'A', correct: n < 3 })) }, headers: cors });
          return true;
        },
      });
      await resumeTest(page);
      await submitAnswers(page);
      const band = page.locator('.exam-result-band');
      await expectReadable(band.locator('small'), `${theme} ${palette}, small line`);
      await expectReadable(band.locator('> span'), `${theme} ${palette}, heading`);
    });
  }
}

for (const skill of ['reading', 'listening']) {
  test(`${skill} review, old page at 390px: "Thử lại" is 44px high and clear of the way back`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installReadingHarness(page, { route: `/${skill}/review?attempt_id=${ATTEMPT}`, handleApi: reviewApi({ status: 500, json: { detail: 'boom' } }) });
    const alert = page.locator(`.${skill}-review-next-error`);
    const button = await alert.getByRole('button', { name: 'Thử lại' }).boundingBox();
    const link = await alert.getByRole('link').boundingBox();
    expect(button.height).toBeGreaterThanOrEqual(44);
    expect(link.y - (button.y + button.height)).toBeGreaterThanOrEqual(8);
    expect(button.x).toBeGreaterThanOrEqual(16);
    expect(button.x + button.width).toBeLessThanOrEqual(374);
  });
}
