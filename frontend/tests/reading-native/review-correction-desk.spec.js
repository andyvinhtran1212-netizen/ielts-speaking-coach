const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const explanation = (skill) => ({
  item: {
    options: [
      { label: 'A', text: 'A change in public policy' },
      { label: 'B', text: 'A decline in local demand' },
      { label: 'C', text: 'An unexpected research result' },
    ],
    answer: { canonical: 'B' },
  },
  explanation: {
    answer_summary: 'B. A decline in local demand',
    source_evidence: skill === 'reading'
      ? [{ location: 'Passage 1, paragraph 2', quote: 'Demand fell sharply after the first quarter.', relation: '“decline” paraphrases “fell sharply”.' }]
      : [{ location: 'Section 1', timestamp: '42-49s', quote: 'Actually, demand dropped after March.', relation: 'The speaker corrects the earlier estimate.' }],
    decisive_word_or_paraphrase: '**decline** = *fell sharply*',
    why_correct: 'The statement matches both the direction of change and the period described in the source.',
    why_other_answers_fail: 'A mentions policy, which is discussed later but does not explain this result. C reverses the cause and effect.',
    paraphrase: 'decline → fall sharply\nlocal demand → demand in the area',
    trap: 'Do not select an option merely because it repeats a nearby noun.',
    vocabulary: '`decline` — sự suy giảm',
  },
  remediation: { candidate_error_subtypes: [skill === 'reading' ? 'R07-DISTRACTOR' : 'L07-MISSED_CORRECTION'] },
  correction_flow: { same_source_repair: { prompt_vi: 'Chỉ ra từ nào phủ định phương án A.', pass_rule: 'Nêu đúng cụm quyết định.' } },
});

const readingReview = {
  attempt_id: ATTEMPT,
  test_id: 'CAMBRIDGE-18-R1',
  title: 'Cambridge IELTS 18 · Reading Test 1',
  status: 'submitted', score: 31, max_score: 40, band_estimate: 7,
  skill_breakdown: { inference: { correct: 6, total: 10 }, detail: { correct: 9, total: 10 } },
  passages: [{
    passage_order: 1,
    title: 'The changing role of public libraries',
    body_markdown: 'Public libraries have changed considerably over the past decade.\n\nDemand fell sharply after the first quarter, although visits for community events continued to rise.\n\nResearchers later found that residents valued access to quiet study areas more than expected.',
    translation_vi: 'Thư viện công cộng đã thay đổi đáng kể trong thập kỷ qua.',
  }],
  review: [
    { q_num: 1, passage_order: 1, correct: false, question_type: 'multiple choice', prompt: 'What was the main reason for the change described in paragraph 2?', user_answer: 'A', expected: 'B', web_explanation_object: explanation('reading') },
    { q_num: 2, passage_order: 1, correct: true, question_type: 'true / false / not given', prompt: 'Community-event visits continued to increase.', user_answer: 'TRUE', expected: 'TRUE', web_explanation_object: explanation('reading') },
  ],
};

const listeningReview = {
  attempt_id: ATTEMPT,
  test_id: 'CAMBRIDGE-18-L1',
  title: 'Cambridge IELTS 18 · Listening Test 1',
  status: 'submitted', score: 32, max_score: 40, band_estimate: 7.5,
  audio_url: 'https://audio.test/cambridge.mp3', audio_duration: 1800,
  sections: [{ section_num: 1, theme: 'Market research', transcript: '**Interviewer:** Was policy the main reason?\n\n**Researcher:** We thought so at first. Actually, demand dropped after March, while attendance at community events increased.\n\n**Interviewer:** That is useful to know.' }],
  review: [
    { q_num: 1, section: 'Section 1', correct: false, question_type: 'multiple choice', prompt: 'What caused the change?', user_answer: 'A', expected: 'B', transcript_anchor: 1, audio_window: { start: 42, end: 49, section: 'Section 1' }, solution: { skills: 'K2, K4' }, web_explanation_object: explanation('listening') },
    { q_num: 2, section: 'Section 1', correct: true, question_type: 'sentence completion', prompt: 'Attendance increased at community _____.', user_answer: 'events', expected: 'events', transcript_anchor: 1, audio_window: { start: 47, end: 52, section: 'Section 1' }, solution: { skills: 'K2' }, web_explanation_object: explanation('listening') },
  ],
};

async function apiReview({ route, request, url }) {
  if (url.pathname.endsWith(`/attempts/${ATTEMPT}/review`)) {
    await route.fulfill({ json: url.pathname.includes('/reading/') ? readingReview : listeningReview, headers: cors });
    return true;
  }
  if (request.method() === 'POST' && url.pathname.includes('/api/mock-corrections/')) {
    const event = request.postDataJSON()?.event_name;
    const states = {
      correction_result_seen: 'RESULT_ONLY', evidence_attempt_submitted: 'EVIDENCE_ATTEMPTED',
      hint_revealed: request.postDataJSON()?.payload?.hint_type === 'decisive' ? 'DECISIVE_HINT_SEEN' : 'LOCATION_HINT_SEEN',
      full_explanation_opened: 'FULL_EXPLANATION_SEEN', correction_output_submitted: 'CORRECTION_OUTPUT_SUBMITTED',
    };
    await route.fulfill({ json: { state: states[event] }, headers: cors });
    return true;
  }
  return false;
}

test('Reading review presents the guided correction desk in both themes', async ({ page }) => {
  await installReadingHarness(page, { route: `/reading/review?attempt_id=${ATTEMPT}`, handleApi: apiReview });
  await expect(page.getByRole('heading', { name: 'Hiểu lỗi, sửa đúng cách' })).toBeVisible();
  await page.getByText('Câu 1', { exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Tìm bằng chứng, thử lại, rồi mới mở lời giải' })).toBeVisible();
  await expect(page.locator('.wex-progress')).toBeVisible();
  await expect(page.locator('.rr-card.is-current')).toHaveCount(1);
  await page.screenshot({ path: '/tmp/reading-review-correction-desk-light.png', fullPage: false });
  await page.locator('.wex-panel').screenshot({ path: '/tmp/reading-review-explanation-light.png' });
  await page.getByRole('button', { name: 'Tôi chưa tìm được' }).click();
  await page.getByRole('button', { name: 'Chốt và tiếp tục' }).click();
  await page.getByRole('button', { name: 'Xem vị trí nguồn' }).click();
  await page.getByRole('button', { name: 'Mở gợi ý quyết định' }).click();
  await page.getByRole('button', { name: 'Mở lời giải đầy đủ' }).click();
  await expect(page.getByText('Đáp án chuẩn')).toBeVisible();
  await page.locator('.wex-panel').screenshot({ path: '/tmp/reading-review-explanation-full-light.png' });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.screenshot({ path: '/tmp/reading-review-correction-desk-dark.png', fullPage: false });
  await page.locator('.wex-panel').screenshot({ path: '/tmp/reading-review-explanation-dark.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'light');
    window.scrollTo(0, 0);
  });
  await expect(page.locator('.rr-card.is-current')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: '/tmp/reading-review-correction-desk-mobile.png', fullPage: false });
  await page.locator('.rr-card.is-current').scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/reading-review-correction-card-mobile.png', fullPage: false });
});

test('Listening review keeps transcript, audio context and correction steps together', async ({ page }) => {
  await installReadingHarness(page, { route: `/listening/review?attempt_id=${ATTEMPT}`, handleApi: apiReview });
  await expect(page.getByRole('heading', { name: 'Nghe lại, nhận ra tín hiệu' })).toBeVisible();
  await page.getByText('Câu 1', { exact: true }).first().click();
  await expect(page.getByRole('button', { name: /Nghe đoạn Section 1/ })).toBeVisible();
  await expect(page.locator('.wex-progress')).toBeVisible();
  await expect(page.locator('.lr-card.is-current')).toHaveCount(1);
  await page.screenshot({ path: '/tmp/listening-review-correction-desk-light.png', fullPage: false });
  await page.locator('.wex-panel').screenshot({ path: '/tmp/listening-review-explanation-light.png' });
  await page.getByRole('button', { name: 'Tôi chưa tìm được' }).click();
  await page.getByRole('button', { name: 'Chốt và tiếp tục' }).click();
  await page.getByRole('button', { name: 'Xem vị trí nguồn' }).click();
  await page.getByRole('button', { name: 'Mở gợi ý quyết định' }).click();
  await page.getByRole('button', { name: 'Mở lời giải đầy đủ' }).click();
  await expect(page.getByText('Đáp án chuẩn')).toBeVisible();
  await page.locator('.wex-panel').screenshot({ path: '/tmp/listening-review-explanation-full-light.png' });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.screenshot({ path: '/tmp/listening-review-correction-desk-dark.png', fullPage: false });
  await page.locator('.wex-panel').screenshot({ path: '/tmp/listening-review-explanation-dark.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'light');
    window.scrollTo(0, 0);
  });
  await expect(page.locator('.lr-card.is-current')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: '/tmp/listening-review-correction-desk-mobile.png', fullPage: false });
  await page.locator('.lr-card.is-current').scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/listening-review-correction-card-mobile.png', fullPage: false });
});

// Item 477 (REVIEW-V2-FONT-MISSING-1): with the learner_v2 frame, the review pages drew in the browser's default Times.
async function apiReviewFor(learnerV2, args) {
  if (args.url.pathname === '/auth/me') {
    await args.route.fulfill({
      json: {
        id: '00000000-0000-4000-8000-0000000000bb', email: 'reading-native@test.local', display_name: 'Học viên thử', avatar_url: null, role: 'user',
        is_active: true, onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
        vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false, flashcard_enabled: false, vocab_curated_enabled: false,
        learner_v2_enabled: learnerV2,
      },
      headers: cors,
    });
    return true;
  }
  return apiReview(args);
}

async function fontReport(page) {
  await page.evaluate(() => document.fonts.ready);
  return page.evaluate(() => {
    const family = (el) => getComputedStyle(el).fontFamily;
    const drawn = [...document.body.querySelectorAll('*')].filter((el) => el.getClientRects().length
      && [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim()));
    const nav = document.querySelector('.av2-root nav a');
    return {
      body: family(document.body),
      nav: nav ? family(nav) : null,
      times: drawn.filter((el) => /^"?Times/i.test(family(el))).length,
      drawn: drawn.length,
      sansLoaded: [...document.fonts].some((face) => /Source Sans 3/.test(face.family) && !/Fallback/.test(face.family) && face.status === 'loaded'),
      width: document.documentElement.scrollWidth,
    };
  });
}

for (const [skill, heading] of [['reading', 'Hiểu lỗi, sửa đúng cách'], ['listening', 'Nghe lại, nhận ra tín hiệu']]) {
  test(`${skill} review, learner_v2 on: menu and content use the site fonts, not Times`, async ({ page }) => {
    await installReadingHarness(page, { route: `/${skill}/review?attempt_id=${ATTEMPT}`, handleApi: (args) => apiReviewFor(true, args) });
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.locator('.av2-root nav a').first()).toBeVisible();
    const fonts = await fontReport(page);
    expect(fonts.drawn).toBeGreaterThan(10);
    expect(fonts.times, JSON.stringify(fonts)).toBe(0);
    expect(fonts.body).not.toMatch(/^"?Times/i);
    expect(fonts.nav).toMatch(/Source Sans 3/);
    await page.setViewportSize({ width: 390, height: 844 });
    expect((await fontReport(page)).width).toBeLessThanOrEqual(390);
  });

  test(`${skill} review, learner_v2 off: the old frame keeps its font and never loads the new one`, async ({ page }) => {
    await installReadingHarness(page, { route: `/${skill}/review?attempt_id=${ATTEMPT}`, handleApi: (args) => apiReviewFor(false, args) });
    await expect(page.getByRole('heading', { name: heading })).toBeVisible();
    const fonts = await fontReport(page);
    expect(fonts.nav).toBeNull();
    expect(fonts.times, JSON.stringify(fonts)).toBe(0);
    expect(fonts.sansLoaded).toBe(false);
  });
}

// Item 598 (READING-REVIEW-OLD-IPAD-1): on an upright tablet the old review pages gave the number strip the row meant for the questions.
for (const { skill, width, strip, question } of [
  { skill: 'reading', width: 820, strip: '.exam-palette', question: '.rr-card.is-current' },
  { skill: 'listening', width: 834, strip: '.lr-bottombar', question: '.lr-card.is-current' },
]) {
  test(`${skill} review, old page, ${width}px wide: the number strip is as low as on a wide window and the questions get the room`, async ({ page }) => {
    const review = skill === 'reading' ? readingReview : listeningReview;
    const full = { ...review, review: Array.from({ length: 40 }, (_, i) => ({ ...review.review[i % 2], q_num: i + 1 })) };
    await page.setViewportSize({ width: 901, height: 1180 });
    await installReadingHarness(page, {
      route: `/${skill}/review?attempt_id=${ATTEMPT}`,
      handleApi: async (call) => {
        if (!call.url.pathname.endsWith(`/attempts/${ATTEMPT}/review`)) return apiReview(call);
        await call.route.fulfill({ json: full, headers: cors });
        return true;
      },
    });
    await page.getByText('Câu 1', { exact: true }).first().click();
    const heights = () => page.evaluate((selector) => ({
      strip: document.querySelector(selector).getBoundingClientRect().height,
      split: document.querySelector('.exam-split').getBoundingClientRect().height,
      columns: [...document.querySelectorAll('.exam-split > :is(.exam-passage, .exam-questions, .lr-review-pane)')].map((el) => el.getBoundingClientRect().height),
    }), strip);
    const wide = await heights();

    await page.setViewportSize({ width, height: 1180 });
    const tablet = await heights();
    expect(tablet.strip).toBeLessThanOrEqual(wide.strip + 1);
    expect(tablet.columns).toHaveLength(2);
    for (const column of tablet.columns) expect(column).toBeGreaterThanOrEqual(tablet.split - 1);

    await expect(page.locator(question)).toBeVisible();
    await page.getByRole('button', { name: 'Tôi chưa tìm được' }).click();
    const next = page.getByRole('button', { name: 'Chốt và tiếp tục' });
    await next.scrollIntoViewIfNeeded();
    const button = await next.boundingBox();
    const bar = await page.locator(strip).boundingBox();
    expect(button.y + button.height).toBeLessThanOrEqual(bar.y);
  });
}
