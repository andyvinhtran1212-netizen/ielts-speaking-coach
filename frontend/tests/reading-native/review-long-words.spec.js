// Mục 1067 phần C REVIEW-LONG-WORD-OVERFLOW-1: one long unbroken string on a review page wraps; the page never slides sideways.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const LONG = `https://example.org/${'unbrokenarchivepath'.repeat(4)}`.slice(0, 85);
const TABLE = `| Year | Machine | Purpose of the machine | Reason for removal |\n|---|---|---|---|\n| 1901 | ${LONG} | Pressing sheets | Too loud |`;
const question = (q_num, extra) => ({
  q_num, passage_order: 1, section: 'Section 1', correct: false, user_answer: 'A', expected: LONG, question_type: 'mcq_single',
  prompt: `${LONG} ${q_num}`, question_context: { options: [{ label: 'A', text: LONG }] }, solution: null, ...extra,
});
const review = {
  attempt_id: ATTEMPT, test_id: 'T-1067', title: LONG, status: 'submitted', score: 0, max_score: 2, band_estimate: null, skill_breakdown: {},
  passages: [{ passage_order: 1, title: LONG, body_markdown: `See ${LONG} here.\n\n${TABLE}` }],
  sections: [{ section_num: 1, theme: LONG, transcript: `A: See ${LONG} here.` }], audio_url: '', audio_duration: 0,
  review: [
    question(1, { solution: {
      steps: LONG, source_excerpt: LONG, vocab: [`${LONG} = ${LONG}`], paraphrase: LONG, trap_analysis: LONG, tips: LONG,
      script: LONG, trap: LONG, translation_vi: LONG,
    } }),
    question(2, { question_type: 'table_completion', question_context: { template: { headers: ['Year', 'Machine'], rows: [['1901', LONG]] } } }),
  ],
};
const me = {
  id: '00000000-0000-4000-8000-0000000000bb', email: 'reading-native@test.local', display_name: 'Học viên thử', avatar_url: null, role: 'user',
  is_active: true, onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false, flashcard_enabled: false, vocab_curated_enabled: false,
};

/** Long strings shown now: how many, and which run past their card, pane or window. A table must scroll in a frame instead. */
const measure = (page) => page.evaluate(() => {
  const past = [];
  let shown = 0;
  const walk = document.createTreeWalker(document.querySelector('main') || document.body, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const node = walk.currentNode;
    const at = node.data.indexOf('https://example.org');
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, node.length);
    const rects = [...range.getClientRects()].filter((rect) => rect.width);
    if (!rects.length) continue;
    shown += 1;
    let box = node.parentElement.closest('article, section.exam-passage') || document.documentElement;
    const table = node.parentElement.closest('table');
    if (table) {
      let frame = table.parentElement;
      while (frame && getComputedStyle(frame).overflowX !== 'auto') frame = frame.parentElement;
      if (!frame || frame.scrollWidth <= frame.clientWidth) past.push('a table without its own scroll frame');
      box = frame;
    }
    const right = table ? box?.getBoundingClientRect().right : Math.max(...rects.map((rect) => rect.right));
    const limit = table ? innerWidth : Math.min(innerWidth, box.getBoundingClientRect().right);
    if (right > limit + 1) past.push(node.parentElement.closest('[class]').className);
  }
  return { shown, past, page: document.documentElement.scrollWidth - document.documentElement.clientWidth };
});

for (const skill of ['reading', 'listening']) {
  for (const learnerV2 of [false, true]) {
    for (const width of [390, 1280]) {
      test(`${skill} review, ${learnerV2 ? 'new' : 'old'} page, ${width} px: a long string wraps and the page stays put`, async ({ page }) => {
        await page.setViewportSize({ width, height: 844 });
        await installReadingHarness(page, {
          route: `/${skill}/review?attempt_id=${ATTEMPT}`,
          realMarkdown: true,
          handleApi: async ({ route, url }) => {
            const json = url.pathname === '/auth/me' ? { ...me, learner_v2_enabled: learnerV2 }
              : url.pathname.endsWith(`/attempts/${ATTEMPT}/review`) ? review : null;
            if (!json) return false;
            await route.fulfill({ json, headers: cors });
            return true;
          },
        });
        const card = page.locator(`#${skill}-review-q-1`);
        await expect(card).toBeVisible();
        const detail = card.locator('.rr-card__detail, .lr-card__detail');
        // The first wrong card may open by itself just after the page draws.
        await expect(async () => {
          if (!await detail.isVisible()) await card.locator('.rr-card__toggle, .lr-card__top').first().click();
          await expect(detail).toBeVisible({ timeout: 500 });
        }).toPass();

        const cards = await measure(page);
        expect(cards.shown).toBeGreaterThan(8);
        expect(cards).toMatchObject({ past: [], page: 0 });

        // The new page shows one pane at a time on a phone.
        const source = page.locator('.rv-panes button').last();
        if (learnerV2 && width === 390) await source.click();
        await expect(page.locator('.exam-passage')).toBeVisible();
        const passage = await measure(page);
        expect(passage.shown).toBeGreaterThan(1);
        expect(passage).toMatchObject({ past: [], page: 0 });
      });
    }
  }
}
