// LIS-REVIEW-PHONE-JUMP-1 (item 536): "Nghe đoạn" moves the transcript inside its own box; the question in hand stays put.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const LINES = { 1: 40, 2: 1, 3: 40 }; // Section 2 is shorter than its box.
const sectionOf = (q) => (q <= 10 ? 1 : q <= 20 ? 2 : 3);
const review = {
  retry_allowed: true, attempt_id: ATTEMPT, test_id: 'LIS-LONG', title: 'Museum briefing', status: 'submitted', score: 15, max_score: 30, band_estimate: 6,
  audio_url: 'https://audio.test/long.mp3', audio_duration: 1800,
  sections: [1, 2, 3].map((section) => ({
    section_num: section, theme: `Theme ${section}`,
    transcript: Array.from({ length: LINES[section] }, (_, n) => `**Guide:** Section ${section} line ${n + 1}. We moved the tour to Friday, so please bring your badge.`).join('\n\n'),
  })),
  review: Array.from({ length: 30 }, (_, n) => ({
    q_num: n + 1, section: `Section ${sectionOf(n + 1)}`, correct: false, question_type: 'form_completion',
    prompt: `Question ${n + 1}: the tour is on ____.`, user_answer: 'Thursday', expected: 'Friday',
    transcript_anchor: sectionOf(n + 1) === 2 ? 0 : 30,
    audio_window: { start: 10 * n, end: 10 * n + 6, section: `Section ${sectionOf(n + 1)}` }, solution: { why_correct: 'Người nói đổi ngày.' },
  })),
};
const me = {
  id: '00000000-0000-4000-8000-0000000000bb', email: 'reading-native@test.local', display_name: 'Học viên thử', avatar_url: null, role: 'user',
  is_active: true, onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false, flashcard_enabled: false, vocab_curated_enabled: false,
};

async function open(page, size, learnerV2) {
  await page.setViewportSize(size);
  await installReadingHarness(page, {
    route: `/listening/review?attempt_id=${ATTEMPT}`, realMarkdown: true,
    handleApi: async ({ route, url }) => {
      const json = url.pathname === '/auth/me' ? { ...me, learner_v2_enabled: learnerV2 }
        : url.pathname.endsWith(`/attempts/${ATTEMPT}/review`) ? review : null;
      if (!json) return false;
      await route.fulfill({ json, headers: cors });
      return true;
    },
  });
  await expect(page.locator('#listening-review-q-1')).toBeAttached();
  await expect(page.locator('.av2-root')).toHaveCount(learnerV2 ? 1 : 0);
}

/** Top of the element once the page and the transcript box have come to rest. */
const restingTop = (page, selector) => page.locator(selector).first().evaluate(async (el) => {
  const pane = document.querySelector('#lr-transcript-pane');
  let last = '';
  for (let still = 0; still < 8;) {
    await new Promise(requestAnimationFrame);
    const now = [el.getBoundingClientRect().top, window.scrollY, pane.scrollTop].join();
    still = now === last ? still + 1 : 0; last = now;
  }
  return el.getBoundingClientRect().top;
});

async function pressAndCompare(page, question, name) {
  const card = `#listening-review-q-${question}`;
  const toggle = page.locator(`${card} .lr-card__top`);
  if (!await page.locator(`${card}.is-open`).count()) await toggle.click();
  const button = page.locator(card).getByRole('button', { name }).first();
  // Clear of the bars at both ends, so that the click itself never scrolls.
  await button.evaluate((el) => el.scrollIntoView({ behavior: 'instant', block: 'center' }));
  const before = await restingTop(page, card);
  await button.click();
  await expect(page.locator('.lr-src-hl')).toContainText(`Section ${sectionOf(question)} line`);
  expect(Math.abs(await restingTop(page, card) - before), `question ${question}`).toBeLessThanOrEqual(2);
  // The line is inside the transcript's box.
  expect(await page.evaluate(() => {
    const line = document.querySelector('.lr-src-hl').getBoundingClientRect();
    const pane = document.querySelector('#lr-transcript-pane').getBoundingClientRect();
    return line.top >= pane.top - 1 && line.bottom <= pane.bottom + 1;
  })).toBe(true);
}

for (const learnerV2 of [false, true]) {
  const tree = learnerV2 ? 'learner_v2' : 'old page';
  for (const size of learnerV2 ? [{ width: 390, height: 664 }, { width: 1280, height: 800 }] : [{ width: 390, height: 664 }]) {
    test(`${tree} ${size.width}: "Nghe đoạn" and "Nghe tiếp từ" leave the question where it is, also across sections`, async ({ page }) => {
      await open(page, size, learnerV2);
      // Older Safari has no scroll anchoring to hide a change of height above the question.
      await page.addStyleTag({ content: '* { overflow-anchor: none !important; }' });
      await pressAndCompare(page, 25, /Nghe đoạn/);
      await pressAndCompare(page, 15, /Nghe đoạn/);
      await pressAndCompare(page, 28, /Nghe tiếp từ/);
      await pressAndCompare(page, 5, /Nghe tiếp từ/);
    });
  }

  test(`${tree} 390: at the end of the page the bar covers no button`, async ({ page }) => {
    await open(page, { width: 390, height: 664 }, learnerV2);
    // "Làm gì tiếp" grows when its suggestions answer (this fixture has none); only then is the end of the page final.
    await expect(page.locator('.lr-next').getByRole('button', { name: 'Thử lại' })).toBeVisible();
    await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
    const last = page.locator('.lr-review-pane, .exam-questions').first().locator('a:visible, button:visible').last();
    await restingTop(page, '.lr-next');
    const [button, bar] = [await last.boundingBox(), await page.locator('.lr-bottombar').boundingBox()];
    expect(button.y + button.height).toBeLessThanOrEqual(bar.y);
  });
}

test('reduced motion: the transcript goes to the line at once', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, { width: 390, height: 664 }, false);
  await page.locator('#listening-review-q-5 .lr-card__top').click();
  const positions = await page.locator('#listening-review-q-5').getByRole('button', { name: /Nghe đoạn/ }).first().evaluate(async (el) => {
    const pane = document.querySelector('#lr-transcript-pane'); const seen = new Set();
    el.click();
    for (let frame = 0; frame < 30; frame += 1) { await new Promise(requestAnimationFrame); seen.add(pane.scrollTop); }
    return [...seen].filter((top) => top > 0).length;
  });
  expect(positions).toBe(1);
});

test('a folded transcript takes only its own height, and opens at the line of the question', async ({ page }) => {
  await open(page, { width: 390, height: 664 }, false);
  await page.getByRole('button', { name: 'Thử lại câu sai trước' }).click();
  const pane = page.locator('#lr-transcript-pane');
  expect((await pane.boundingBox()).height).toBeLessThan(664 * 0.46);
  await page.getByRole('button', { name: 'Hiện transcript' }).click();
  expect(Math.round((await pane.boundingBox()).height)).toBe(Math.round(664 * 0.46));
});
