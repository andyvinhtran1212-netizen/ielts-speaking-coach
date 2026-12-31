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
for (const [width, height] of [[390, 844], [600, 844], [820, 844], [1024, 844], [1280, 844], [667, 375], [844, 390]]) {
  for (const [name, given] of [['three questions', undefined], ['forty questions', paper]]) {
    test(`Submit stays in its place before, during and after a save: ${name}, ${width}x${height}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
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

// The long reasons of the Listening room use the same line. All questions are invented.
const listening = {
  id: 'LS-UI', test_id: 'LS-UI', title: 'Invented recording', test_type: 'practice', audio_url: 'https://audio.fixture/recording.wav',
  sections: [0, 10, 20, 30].map((from, i) => ({
    section_num: i + 1,
    exercises: [{ id: `gap-${i}`, exercise_type: 'dictation', payload: {
      template_kind: 'form_completion',
      questions: Array.from({ length: 10 }, (_, n) => ({ q_num: from + n + 1, prompt: 'Invented ____' })),
      template: { heading: 'Invented form', rows: Array.from({ length: 10 }, (_, n) => ({ label: `Detail ${from + n + 1}`, q_num: from + n + 1 })) },
    } }],
  })),
};
const LOST = 'Another tab is editing this test. Select “Use this tab” first.';
const UNSAVED = 'Questions 3, 7, 12 are not saved yet. Select “Retry”, then submit again.';

for (const [width, height] of [[600, 844], [820, 844], [1280, 844], [667, 375], [844, 390]]) {
  test(`a long reason is whole, on screen and over nothing: Listening, forty questions, ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.route('https://audio.fixture/**', (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: Buffer.alloc(0) }));
    const root = '/api/listening/tests/LS-UI';
    await installReadingHarness(page, {
      route: '/listening/test/session?id=LS-UI', examRooms: ['listening'],
      handleApi: async ({ route, url, request }) => {
        const reply = (json, status = 200) => route.fulfill({ json, status, headers: cors }).then(() => true);
        if (url.pathname === root) return reply(listening);
        if (url.pathname === `${root}/attempts/in-progress`) {
          return reply({ attempt: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), renderer_affinity: 'next', attempt_purpose: 'practice', write_guarded: true, answers: [] } });
        }
        if (url.pathname.endsWith('/review-flags')) return reply({ attempt_id: ATTEMPT, protocol: 'question-cas-v1', review_flags: [] });
        if (url.pathname.endsWith('/write-lease')) return reply({ lease_token: 'lease-1', expires_in_seconds: 60 });
        if (request.method() === 'PATCH' && url.pathname.endsWith('/answers')) return reply({ detail: { reason: 'lease_lost' } }, 409);
        return false;
      },
    });
    await page.getByRole('button', { name: 'Resume test' }).click();
    const first = page.locator('#listening-paper input').first();
    await expect(first).toBeEditable();
    await first.pressSequentially('made up');
    const button = page.getByRole('button', { name: 'Submit answers', exact: true });
    await expect(button).toHaveAccessibleDescription(LOST);
    for (const words of [LOST, UNSAVED]) {
      const seen = await button.evaluate((node, text) => {
        const line = document.getElementById(node.getAttribute('aria-describedby'));
        line.textContent = text;
        const range = document.createRange(); range.selectNodeContents(line);
        const r = range.getBoundingClientRect();
        const bar = line.parentElement.parentElement;
        const over = [...bar.querySelectorAll('button')].filter((b) => {
          const c = b.getBoundingClientRect();
          return c.width && c.left < r.right && c.right > r.left && c.top < r.bottom && c.bottom > r.top;
        }).map((b) => b.textContent);
        return { over, inside: r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight, wide: document.documentElement.scrollWidth <= window.innerWidth };
      }, words);
      expect(seen).toEqual({ over: [], inside: true, wide: true });
    }
  });
}
