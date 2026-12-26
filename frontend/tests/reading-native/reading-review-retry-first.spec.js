// READING-REVIEW-RETRY-FIRST-1 (D-751), what the stylesheet decides: after a try the answer is on screen beside the
// outcome that points at it (the new page closes unopened rows), and the controls fit a phone at full size.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const me = {
  id: '00000000-0000-4000-8000-0000000000bb', email: 'reading-native@test.local', display_name: 'Học viên thử', avatar_url: null, role: 'user',
  is_active: true, onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false, flashcard_enabled: false, vocab_curated_enabled: false,
};
const row = (q_num, over) => ({ q_num, passage_order: 1, correct: false, user_answer: 'A', prompt: `Question ${q_num}`, solution: { steps: 'Đọc lại đoạn đầu.' }, ...over });
const review = {
  attempt_id: ATTEMPT, test_id: 'RD-1', title: 'Reading Test 1', status: 'submitted', score: 0, max_score: 2, skill_breakdown: {}, retry_allowed: true,
  passages: [{ passage_order: 1, title: 'Libraries', body_markdown: 'Demand fell.' }],
  review: [
    row(1, { question_type: 'short_answer', user_answer: 'rose', expected: 'fell' }),
    row(2, { question_type: 'mcq_single', expected: 'B', question_context: { options: [
      { label: 'A', text: 'The reading room was moved to a larger building near the station.' },
      { label: 'B', text: 'Fewer people borrowed books than in the year before.' }] } }),
  ],
};

for (const v2 of [false, true]) {
  test(`${v2 ? 'new' : 'old'} page at 390px: controls fit, and a tried question shows its answer`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installReadingHarness(page, {
      route: `/reading/review?attempt_id=${ATTEMPT}`,
      handleApi: async ({ route, request, url }) => {
        if (url.pathname.endsWith('/auth/me')) {
          await route.fulfill({ json: { ...me, learner_v2_enabled: v2 }, headers: cors });
          return true;
        }
        if (request.method() === 'POST' && url.pathname.endsWith('/questions/2/recheck')) {
          await route.fulfill({ json: { q_num: 2, correct: false }, headers: cors });
          return true;
        }
        if (!url.pathname.endsWith(`/attempts/${ATTEMPT}/review`)) return false;
        await route.fulfill({ json: review, headers: cors });
        return true;
      },
    });
    const toggle = page.getByRole('button', { name: 'Thử lại câu sai trước' });
    await toggle.click();
    await expect(page.locator('.rv2-root')).toHaveCount(v2 ? 1 : 0);
    const card = page.locator('#reading-review-q-2'); // not the selected card
    await expect(card.getByText('Đáp án', { exact: true })).toHaveCount(0);
    for (const control of [toggle, card.getByRole('button', { name: 'Kiểm tra' }), ...(await card.locator('.rr-retry__choice').all())]) {
      const box = await control.boundingBox();
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    await card.getByLabel(/^A The reading room/).check();
    await card.getByRole('button', { name: 'Kiểm tra' }).click();
    await expect(card.getByText('Đọc lại: ✗ Vẫn chưa đúng. Xem đáp án bên dưới.')).toBeVisible();
    await expect(card.locator('.rr-card__ans.is-correct code')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
}
