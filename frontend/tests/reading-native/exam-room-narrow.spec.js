// EXAMREAD-0067 H64 (b): the Reading exam room (flag `reading` on) must not scroll sideways at 390px.
// QA H53b measured scrollWidth 423 inside the room while the prestart screen and its boxes were 390.
// The spec names the elements that stick out, so a regression says where, not only that.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const ROOM_API = 'https://reading-room.fixture.invalid';

async function openRoom(page, { width, height = 844, theme = 'light', fullTest = false }) {
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme: theme });
  await page.route('http://localhost:3211/js/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase: ROOM_API, examRoomSurfaces: ['reading'] })});`,
  }));
  await installReadingHarness(page, {
    apiBase: ROOM_API,
    inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] },
    handleApi: async ({ route, url }) => {
      if (url.pathname.endsWith('/boot') && fullTest) {
        await route.fulfill({ headers: cors, json: { test: { test_id: 'RD-NATIVE-1', title: 'Cambridge IELTS 19 Academic Reading Test 3', test_type: 'full', time_limit_minutes: 60, total_questions: 3,
          passages: [{ id: 'p1', passage_order: 1, title: 'A short passage', body_markdown: 'Paragraph A.' }],
          questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'What idea is explained?' }, { q_num: 2, passage_order: 1, question_type: 'true_false_not_given', prompt: 'The passage has an idea.' }, { q_num: 3, passage_order: 1, question_type: 'short_answer', prompt: 'Name it.' }] },
        in_progress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] } } });
        return true;
      }
      return false;
    },
  });
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.locator('[data-exam-room]').first()).toBeVisible();
}

/** Elements whose right edge is beyond the viewport, so the failure names them. */
async function overflow(page) {
  return page.evaluate(() => {
    const limit = document.documentElement.clientWidth;
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      const box = el.getBoundingClientRect();
      if (box.width > 0 && box.right > limit + 0.5) {
        out.push(`${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''} right=${Math.round(box.right)} left=${Math.round(box.left)} "${(el.textContent || '').trim().slice(0, 30)}"`);
      }
    }
    return { scrollWidth: document.documentElement.scrollWidth, clientWidth: limit, out: out.slice(0, 40) };
  });
}

for (const theme of ['light', 'dark']) {
  for (const fullTest of [false, true]) {
    test(`room at 390px does not scroll sideways (${theme}, ${fullTest ? 'full test' : 'mini test'})`, async ({ page }, testInfo) => {
      await openRoom(page, { width: 390, theme, fullTest });
      const measured = await overflow(page);
      await page.screenshot({ path: testInfo.outputPath(`room-390-${theme}-${fullTest ? 'full' : 'mini'}.png`) });
      expect(measured.scrollWidth, JSON.stringify(measured)).toBeLessThanOrEqual(390);
    });
  }
}

test('room at 1280px keeps the top bar on one line', async ({ page }, testInfo) => {
  await openRoom(page, { width: 1280, height: 800 });
  expect((await overflow(page)).scrollWidth).toBeLessThanOrEqual(1280);
  await page.screenshot({ path: testInfo.outputPath('room-1280.png') });
});
