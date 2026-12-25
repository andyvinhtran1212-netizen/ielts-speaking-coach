// Mục 988 REVIEW-TABLE-NARROW-1: a wide table on a review card keeps its words whole and scrolls in its own frame.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

// Invented tables, for this test only.
const WIDE = {
  headers: ['Year', 'Machine and where it stood', 'Purpose of the machine', 'Reason for removal', 'Notes'],
  rows: [['1901', 'Steam press {{1}}', 'Pressing sheets', 'Too loud for the neighbourhood', 'Sold'],
    ['1925', 'Electric cutter', 'Cutting paper into even strips', 'Replaced', 'Kept in a museum']],
};
const NARROW = { headers: ['Day', 'Plan'], rows: [['Friday', 'Tour {{2}}'], ['Sunday', 'Rest']] };
const question = (q_num, template) => ({
  q_num, passage_order: 1, section: 'Section 1', correct: false, user_answer: '', expected: 'x', question_type: 'table_completion',
  prompt: `Row ${q_num}`, question_context: { template }, solution: null,
});
const review = {
  attempt_id: ATTEMPT, test_id: 'T-988', title: 'Wide table', status: 'submitted', score: 0, max_score: 2, band_estimate: null, skill_breakdown: {},
  passages: [{ passage_order: 1, title: 'P', body_markdown: 'Source paragraph.' }], sections: [{ section_num: 1, theme: 'S', transcript: 'Hello.' }],
  audio_url: '', audio_duration: 0, review: [question(1, WIDE), question(2, NARROW)],
};
const me = {
  id: '00000000-0000-4000-8000-0000000000bb', email: 'reading-native@test.local', display_name: 'Học viên thử', avatar_url: null, role: 'user',
  is_active: true, onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false, flashcard_enabled: false, vocab_curated_enabled: false,
};

/** The frame around a card's table, and the words of the table that run over more than one line. */
const measure = (page, card) => page.locator(`${card} .review-context-template table`).evaluate((table) => {
  const broken = [];
  const walk = document.createTreeWalker(table, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    for (const match of walk.currentNode.data.matchAll(/\S+/g)) {
      const range = document.createRange();
      range.setStart(walk.currentNode, match.index);
      range.setEnd(walk.currentNode, match.index + match[0].length);
      if (new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size > 1) broken.push(match[0]);
    }
  }
  const frame = table.parentElement;
  return { broken, hidden: frame.scrollWidth - frame.clientWidth, page: document.documentElement.scrollWidth - document.documentElement.clientWidth };
});

for (const skill of ['reading', 'listening']) {
  for (const learnerV2 of [false, true]) {
    for (const width of [390, 1280]) {
      test(`${skill} review, ${learnerV2 ? 'new' : 'old'} page, ${width} px: whole words, and only the table scrolls`, async ({ page }) => {
        await page.setViewportSize({ width, height: 844 });
        await installReadingHarness(page, {
          route: `/${skill}/review?attempt_id=${ATTEMPT}`,
          handleApi: async ({ route, url }) => {
            const json = url.pathname === '/auth/me' ? { ...me, learner_v2_enabled: learnerV2 }
              : url.pathname.endsWith(`/attempts/${ATTEMPT}/review`) ? review : null;
            if (!json) return false;
            await route.fulfill({ json, headers: cors });
            return true;
          },
        });
        const wideCard = `#${skill}-review-q-1`;
        await expect(page.locator(`${wideCard} table`)).toBeVisible();
        const wide = await measure(page, wideCard);
        expect(wide.broken).toEqual([]);
        expect(wide.page).toBeLessThanOrEqual(0);
        const narrow = await measure(page, `#${skill}-review-q-2`);
        expect(narrow.broken).toEqual([]);
        expect(narrow.hidden).toBeLessThanOrEqual(0);

        if (width === 390) expect(wide.hidden).toBeGreaterThan(0);
        if (wide.hidden <= 0) return;
        // The last column is reached with the keyboard alone: Tab stops at the frame, the arrow keys move it.
        const last = page.locator(`${wideCard} th`).last();
        const onFrame = () => page.evaluate((card) => document.activeElement === document.querySelector(`${card} .review-context-template table`).parentElement, wideCard);
        for (let tabs = 0; tabs < 60 && !await onFrame(); tabs += 1) await page.keyboard.press('Tab');
        expect(await onFrame()).toBe(true);
        for (let presses = 0; presses < 40; presses += 1) await page.keyboard.press('ArrowRight');
        await expect.poll(() => last.evaluate((cell) => {
          const box = cell.closest('table').parentElement.getBoundingClientRect();
          return Math.round(cell.getBoundingClientRect().right - box.right);
        })).toBeLessThanOrEqual(1);
      });
    }
  }
}
