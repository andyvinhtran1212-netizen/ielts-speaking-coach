// EXAMREAD-0067 / H74: the room-mode counterpart of "reading full test: parts, answers,
// review and layout" in exam-ui-layout.spec.js (that case measures the old player's Part
// palette and regions, so it runs only with the `reading` exam-room flag off).
// Run with READING_EXAM_ROOM_FLAG=on; with the flag off the room does not exist and this file skips.
const { test, expect } = require('@playwright/test');
const { ROOM_ON, cors, installReadingHarness, showQuestion } = require('./reading-native-harness');

const standfirst = 'Between two dates, the sisters assembled a substantial collection of paintings that would later become an important public collection for people throughout their country.';
const paragraphs = ['A', 'B', 'C', 'D', 'E', 'F'].map((label) => `${label} This paragraph discusses the collection and its history. ` + 'The evidence is available in the text. '.repeat(12)).join('\n\n');
const reading = {
  test_id: 'RD-NATIVE-1', title: 'Full Reading layout', time_limit_minutes: 60, total_questions: 40,
  passages: [1, 2, 3].map((part) => ({ passage_order: part, title: `Passage title ${part}`, body_markdown: part === 1 ? `*${standfirst}* The opening paragraph begins here.\n\n${paragraphs}` : paragraphs })),
  questions: Array.from({ length: 40 }, (_, i) => ({ q_num: i + 1, passage_order: i < 13 ? 1 : i < 26 ? 2 : 3, question_type: 'short_answer', prompt: `Answer question ${i + 1}.` })),
};

test.skip(!ROOM_ON, 'Room-mode layout case: needs READING_EXAM_ROOM_FLAG=on.');

for (const width of [1440, 1180, 820, 390]) {
  test(`room: three passages, answers kept across passages, review mark and layout at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : width === 1180 ? 768 : 900 });
    const calls = [];
    page.on('request', (request) => calls.push({ method: request.method(), path: new URL(request.url()).pathname }));
    await installReadingHarness(page, {
      realMarkdown: true, bundle: reading,
      route: '/reading/exam/session?test_id=RD-NATIVE-1&admin_preview=1',
      handleApi: async ({ route, url }) => {
        if (url.pathname === '/admin/reading/content/tests/RD-NATIVE-1') { await route.fulfill({ json: reading, headers: cors }); return true; }
        return false;
      },
    });
    await page.addStyleTag({ content: 'nextjs-portal { display: none; }' });
    await expect(page.locator('[data-exam-room-surface="reading"]')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByText('Passage 1 of 3')).toBeVisible();
    await expect(page.getByText(standfirst)).toBeVisible();
    // Reach the last question, answer it, mark it for review.
    await showQuestion(page, width, 3, 40);
    await expect(page.getByText('Passage 3 of 3')).toBeVisible();
    const answer = page.getByRole('textbox', { name: 'Answer 40', exact: true });
    await answer.fill('gallery');
    await page.getByRole('button', { name: /^(Flag|Mark) question 40 for review$/ }).click();
    await expect(page.getByRole('button', { name: /^(Remove flag|Unmark question 40)/ }).first()).toBeVisible();
    // Switch to the first passage and back: the answer is kept.
    await showQuestion(page, width, 1, 1);
    await expect(page.getByText('Passage 1 of 3')).toBeVisible();
    await showQuestion(page, width, 3, 40);
    await expect(answer).toHaveValue('gallery');
    await expect(answer).toBeInViewport();
    const bounds = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth > innerWidth + 1,
      bar: document.querySelector('[data-exam-room] header')?.getBoundingClientRect().toJSON() ?? null,
    }));
    expect(bounds.overflow).toBe(false);
    expect(await page.locator('body').innerText()).not.toMatch(/[À-ỹ]/);
    // Admin preview writes nothing.
    expect(calls.filter((call) => !['GET', 'OPTIONS'].includes(call.method) && call.path !== '/api/analytics/events')).toEqual([]);
  });
}
