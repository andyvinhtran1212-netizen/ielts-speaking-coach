// Item 1028 PR 2 (D-1330): the last answer is typed, then Submit is pressed at once.
// The save of that answer starts while the button is held down; the press must still count.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const ROOM = '/reading/exam/session?test_id=RD-NATIVE-1&exam_room=on';
const START = '/api/reading/test/RD-NATIVE-1/attempts';
const ANSWERS = `/api/reading/test/attempts/${ATTEMPT}/answers`;

async function enter(page, { saveMs, paper }) {
  const seen = { saves: 0, submits: 0 };
  const handleApi = async ({ route, request, url }) => {
    if (request.method() === 'POST' && url.pathname === START) {
      await route.fulfill({ json: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60 }, headers: cors });
      return true;
    }
    if (request.method() === 'PATCH' && url.pathname === ANSWERS) {
      seen.saves += 1;
      await new Promise((resolve) => { setTimeout(resolve, saveMs); });
      await route.fulfill({ json: { attempt_id: ATTEMPT, answered: 1 }, headers: cors });
      return true;
    }
    if (url.pathname.endsWith('/submit')) seen.submits += 1;
    return false;
  };
  await installReadingHarness(page, { route: ROOM, handleApi, ...(paper ? { bundle: paper } : {}) });
  await page.getByRole('button', { name: 'Start test' }).click();
  if (page.viewportSize().width < 1024) await page.getByRole('tab', { name: 'Questions' }).click();
  await expect(page.getByLabel('Answer 1', { exact: true })).toBeEditable();
  return seen;
}
const submit = (page) => page.getByRole('button', { name: 'Submit', exact: true });
const box = (page) => page.getByRole('alertdialog');

for (const width of [390, 1280]) {
  test.describe(`${width} px`, () => {
    test.use({ viewport: { width, height: 844 } });

    test('Submit pressed during the save opens the box when the save is done, and sends nothing', async ({ page }) => {
      const seen = await enter(page, { saveMs: 1500 });
      await page.getByLabel('Answer 1').pressSequentially('made up');
      await expect.poll(() => seen.saves).toBeGreaterThan(0);
      await expect(submit(page)).toHaveAttribute('aria-disabled', 'true');
      await submit(page).click({ delay: 100, force: true });
      await expect(box(page)).toHaveCount(0);
      await expect(box(page)).toBeVisible();
      expect(seen.submits).toBe(0);
    });

    test('the pointer goes down before the save and up during it: one box, once the save is done', async ({ page }) => {
      const seen = await enter(page, { saveMs: 1500 });
      const idle = await submit(page).boundingBox();
      await page.getByLabel('Answer 1').pressSequentially('made up');
      await page.mouse.move(idle.x + 6, idle.y + idle.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(150);
      await page.mouse.up();
      await expect(submit(page)).toHaveAttribute('aria-disabled', 'true');
      await expect(box(page)).toHaveCount(0);
      await expect(box(page)).toBeVisible();
      await expect(box(page)).toHaveCount(1);
      expect(seen.submits).toBe(0);
    });

    test('typing on after the press keeps the box closed', async ({ page }) => {
      const seen = await enter(page, { saveMs: 1500 });
      await page.getByLabel('Answer 1').pressSequentially('made');
      await expect.poll(() => seen.saves).toBeGreaterThan(0);
      await submit(page).click({ force: true });
      await page.getByLabel('Answer 1').pressSequentially(' up');
      await expect(submit(page)).not.toHaveAttribute('aria-disabled', 'true', { timeout: 8000 });
      await expect(box(page)).toHaveCount(0);
      expect(seen.submits).toBe(0);
    });
  });
}

// A full paper fills the bar, so there is no spare room for the reason to grow into.
const paragraph = 'Invented words fill this paragraph. '.repeat(8);
const paper = {
  test_id: 'RD-NATIVE-1', title: 'Invented full paper', time_limit_minutes: 60, total_questions: 40,
  passages: [1, 2, 3].map((part) => ({ passage_order: part, title: `Invented title ${part}`, body_markdown: paragraph })),
  questions: Array.from({ length: 40 }, (_, i) => ({ q_num: i + 1, passage_order: i < 13 ? 1 : i < 26 ? 2 : 3, question_type: 'short_answer', prompt: `Invented question ${i + 1}.` })),
};
for (const width of [390, 600, 820, 1024, 1280]) {
  for (const [name, given] of [['three questions', undefined], ['forty questions', paper]]) {
    test(`Submit stays in its place before, during and after a save: ${name}, ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await enter(page, { saveMs: 800, paper: given });
      const place = () => submit(page).boundingBox();
      if (given) await expect(page.getByText(/\b(Q1 of 40|Answered 0 of 40|Passage 3 · 0\/14)\b/).first()).toBeVisible();
      const idle = await place();
      await page.getByLabel('Answer 1', { exact: true }).pressSequentially('made up');
      await expect(page.getByText('Saving your answers…')).toBeVisible();
      expect(await place()).toEqual(idle);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await expect(page.getByText('Saving your answers…')).toHaveCount(0);
      expect(await place()).toEqual(idle);
    });
  }
}
