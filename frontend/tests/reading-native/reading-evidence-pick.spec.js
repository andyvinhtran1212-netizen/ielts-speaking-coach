// READING-EVIDENCE-TOUCH-1 (item 589, D-698): on the Reading review, evidence in the passage can be saved with a finger
// or the keyboard. The browser cannot imitate holding a finger on text, so the selection itself is made by script.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const line = (n) => `Paragraph ${n}. The workshop opened in spring and the makers shared one long room, one kiln and one set of tools, and they divided the rent between them.`;
const review = {
  attempt_id: ATTEMPT, test_id: 'RD-PICK', title: 'Hand-made goods', status: 'submitted', score: 0, max_score: 13, band_estimate: 4, skill_breakdown: {},
  passages: [{ passage_order: 1, title: 'A shared room', body_markdown: Array.from({ length: 16 }, (_, n) => line(n + 1)).join('\n\n') }],
  review: Array.from({ length: 13 }, (_, n) => ({
    q_num: n + 1, passage_order: 1, correct: false, question_type: 'short_answer', prompt: `Question ${n + 1}: what did the makers share?`,
    user_answer: 'homes', expected: 'room',
    web_explanation_object: { item: { answer: { canonical: 'room' } }, explanation: { why_correct: 'Câu gốc nói họ dùng chung một phòng.' }, correction_flow: {} },
  })),
};
const me = {
  id: '00000000-0000-4000-8000-0000000000bb', email: 'reading-native@test.local', display_name: 'Học viên thử', avatar_url: null, role: 'user',
  is_active: true, onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false, flashcard_enabled: false, vocab_curated_enabled: false,
};

async function open(page, learnerV2, size) {
  await page.setViewportSize(size);
  await installReadingHarness(page, {
    route: `/reading/review?attempt_id=${ATTEMPT}`, realMarkdown: true,
    handleApi: async ({ route, request, url }) => {
      const json = url.pathname === '/auth/me' ? { ...me, learner_v2_enabled: learnerV2 }
        : url.pathname.endsWith(`/attempts/${ATTEMPT}/review`) ? review
          : url.pathname === '/api/review-notes' ? { notes: [] }
            : url.pathname.includes('/api/mock-corrections/') ? { state: request.postDataJSON().event_name === 'evidence_attempt_submitted' ? 'EVIDENCE_ATTEMPTED' : 'RESULT_ONLY' } : null;
      if (!json) return false;
      await route.fulfill({ json, headers: cors });
      return true;
    },
  });
  const card = page.locator('#reading-review-q-6');
  await card.locator('.rr-card__top').click();
  await expect(card.locator('.wex-panel')).toBeVisible();
  await expect(page.locator('.rr-passage__body p')).toHaveCount(16);
  return card;
}

/** Top edge in the window once nothing moves any more. */
const top = (locator) => locator.evaluate(async (el) => {
  let last;
  for (let still = 0; still < 6;) {
    await new Promise(requestAnimationFrame);
    const now = el.getBoundingClientRect().top;
    still = now === last ? still + 1 : 0; last = now;
  }
  return last;
});
const select = (page, n) => page.locator('.rr-passage__body p').nth(n - 1).evaluate((el) => {
  window.getSelection().selectAllChildren(el);
});
const onTop = (locator) => locator.evaluate((el) => {
  const box = el.getBoundingClientRect();
  return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
});

for (const learnerV2 of [false, true]) {
  const name = learnerV2 ? 'new page' : 'old page';

  test.describe(`${name}, finger`, () => {
    test.use({ hasTouch: true });
    for (const size of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
      test(`${size.width}x${size.height}, question 6: to the passage, "Dùng đoạn này", back to the evidence`, async ({ page }) => {
        const card = await open(page, learnerV2, size);
        await card.getByRole('button', { name: 'Bôi chọn trong bài đọc' }).tap();

        // The start of the passage is on screen, not covered by a top bar.
        const title = page.locator('.rr-passage__title');
        expect(await top(title)).toBeGreaterThanOrEqual(0);
        await expect(title).toBeInViewport({ ratio: 1 });
        expect(await onTop(title)).toBe(true);
        const first = page.locator('.rr-passage__body p').first();
        await expect(first).toBeInViewport();
        const use = page.getByRole('button', { name: 'Dùng đoạn này' });
        await expect(use).toBeDisabled();

        // Selecting does not move the text under the finger.
        const before = await top(first);
        await select(page, 1);
        await expect(use).toBeEnabled();
        expect(await top(first)).toBe(before);
        await expect(use).toBeInViewport({ ratio: 1 });
        expect(await onTop(use)).toBe(true);
        expect((await use.boundingBox()).height).toBeGreaterThanOrEqual(44);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(size.width);

        // Further down the passage the strip is still at hand.
        await page.locator('.rr-passage__body p').nth(9).evaluate((el) => el.scrollIntoView({ behavior: 'instant', block: 'center' }));
        const tenth = page.locator('.rr-passage__body p').nth(9);
        const held = await top(tenth);
        await select(page, 10);
        await expect(page.locator('#rr-evidence-excerpt')).toContainText('Paragraph 10.');
        expect(await top(tenth)).toBe(held);
        await expect(use).toBeInViewport({ ratio: 1 });
        expect(await onTop(use)).toBe(true);

        await use.tap();
        const evidence = card.locator('.wex-selection');
        await expect(evidence).toContainText('đoạn 10');
        await top(evidence);
        await expect(evidence).toBeInViewport({ ratio: 1 });
        const next = card.getByRole('button', { name: 'Chốt và tiếp tục' });
        await expect(next).toBeInViewport({ ratio: 1 });
        await next.tap();
        await expect(card.getByRole('button', { name: 'Xem vị trí nguồn' })).toBeVisible();
      });
    }
  });

  test(`${name}, 1280 with a mouse: letting go saves, the button works after letting go outside, the page stays`, async ({ page }) => {
    const card = await open(page, learnerV2, { width: 1280, height: 800 });
    const start = card.getByRole('button', { name: 'Bôi chọn trong bài đọc' });
    await start.click();
    const at = await top(card);
    const first = page.locator('.rr-passage__body p').nth(1);
    const box = await first.boundingBox();
    await page.mouse.move(box.x + 4, box.y + 14);
    await page.mouse.down();
    await page.mouse.move(box.x + 200, box.y + 14, { steps: 4 });
    await expect(page.getByRole('button', { name: 'Dùng đoạn này' })).toBeDisabled();
    await page.mouse.up();
    await expect(card.locator('.wex-selection')).toContainText('đoạn 2');
    expect(await top(card)).toBe(at);

    // Second try, let go over the questions: the text that can be used is offered.
    await start.click();
    await expect(page.getByRole('button', { name: 'Dùng đoạn này' })).toBeDisabled();
    await page.mouse.move(box.x + 4, box.y + 14);
    await page.mouse.down();
    await page.mouse.move(box.x + 200, box.y + 14, { steps: 4 });
    await select(page, 3);
    await page.evaluate(() => document.body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })));
    await expect(page.getByRole('button', { name: 'Dùng đoạn này' })).toBeEnabled();
    await page.mouse.up();
  });
}
