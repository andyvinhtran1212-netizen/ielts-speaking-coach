// READING-ROOM-NOTE-1 (EXAMREAD-0067 FR-018): notes on the passage, measured in a real browser.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const API = 'https://reading-room.fixture.invalid';
const LINE = 'Rivers shaped the first towns, and the towns in turn shaped the rivers that fed them. ';
const PAPER = {
  test_id: 'RD-NATIVE-1', title: 'Notes', module: 'academic', test_type: 'mini', time_limit_minutes: 60, total_questions: 1,
  passages: [{ id: 'p1', passage_order: 1, title: 'Rivers and towns', body_markdown: Array.from({ length: 12 }, (_, i) => `<p>Marker${i} ${LINE.repeat(4)}</p>`).join('') }],
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'What shaped the first towns?' }],
};

async function openRoom(page, { width, height = 800, scheme = 'light', palette = 'default', query = '' }) {
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme: scheme });
  await page.addInitScript((value) => localStorage.setItem('ielts-exam-theme', value), palette);
  await page.route('http://localhost:3211/js/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase: API, examRoomSurfaces: ['reading'] })});`,
  }));
  const inProgress = { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] };
  await installReadingHarness(page, {
    apiBase: API, bundle: PAPER, inProgress, route: `/reading/exam/session?test_id=RD-NATIVE-1${query}`,
    handleApi: async ({ route, url }) => {
      if (!url.pathname.endsWith('/boot')) return false;
      await route.fulfill({ headers: cors, json: { test: PAPER, in_progress: inProgress } });
      return true;
    },
  });
  await enter(page);
}

async function enter(page) {
  const go = page.getByRole('button', { name: 'Continue' });
  await expect(go.or(page.locator('[data-exam-room]').first())).toBeVisible();
  if (await go.isVisible()) await go.click();
  await expect(page.locator('.reading-next-passage-body p:not(:empty)').first()).toBeVisible();
  await expect(page.locator('#exam-questions input').first()).toBeEnabled();
}

/** Selects a word with the mouse, the way a learner does. */
async function selectWord(page, word) {
  const box = await page.evaluate((needle) => {
    const walker = document.createTreeWalker(document.querySelector('.reading-room-palette'), NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.indexOf(needle);
      if (at < 0) continue;
      node.parentElement.scrollIntoView({ block: 'center' });
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + needle.length);
      const rect = range.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }
    return null;
  }, word);
  await page.mouse.dblclick(box.x, box.y);
}

async function addNote(page, word, text) {
  await selectWord(page, word);
  await page.getByRole('button', { name: 'Note', exact: true }).click();
  await expect(page.getByLabel('Your note')).toBeFocused();
  await page.getByLabel('Your note').fill(text);
  await page.getByRole('button', { name: 'Save note' }).click();
}

const noSideways = (page) => page.evaluate(() => [document.documentElement, ...document.querySelectorAll('section[tabindex="0"]')]
  .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.id || el.tagName));

for (const [width, scheme] of [[1280, 'light'], [640, 'dark'], [390, 'light'], [320, 'dark']]) {
  test(`${width}px: the number is a 44px target clear of the text and works from the keyboard`, async ({ page }) => {
    await openRoom(page, { width, scheme });
    await selectWord(page, 'Marker1');
    const bar = await page.getByRole('toolbar', { name: 'Selected text tools' }).boundingBox();
    expect(bar.x).toBeGreaterThanOrEqual(0);
    expect(bar.x + bar.width).toBeLessThanOrEqual(width);
    for (const box of await page.locator('[role=toolbar] button').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))) expect(box).toBeGreaterThanOrEqual(44);
    await addNote(page, 'Marker1', 'compare with question 1');
    await addNote(page, 'Marker2', 'second note');

    const number = page.getByRole('button', { name: 'Note 1' });
    await expect(number).toBeVisible();
    const geometry = await page.evaluate(() => {
      const text = document.querySelector('.reading-next-passage-body').getBoundingClientRect();
      return [...document.querySelectorAll('[role=button][aria-label^="Note "]')].map((el) => {
        const r = el.getBoundingClientRect();
        return { width: r.width, height: r.height, clear: r.left >= text.right - 0.5, top: r.top, bottom: r.bottom };
      });
    });
    expect(geometry).toHaveLength(2);
    for (const g of geometry) expect(g).toMatchObject({ width: 44, height: 44, clear: true });
    expect(geometry[1].top).toBeGreaterThanOrEqual(geometry[0].bottom - 0.5);
    expect(await noSideways(page)).toEqual([]);

    await number.focus();
    await page.keyboard.press('Enter');
    const note = page.getByText('compare with question 1');
    await expect(note).toBeInViewport();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: /^Edit note/ })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(note).toHaveCount(0);
    await expect(number).toBeFocused();

    await page.reload();
    await enter(page);
    await page.getByRole('button', { name: 'Note 2' }).click();
    await expect(page.getByText('second note')).toBeVisible();
  });
}

// 768px shows one column at a time, so it is wide enough too.
for (const width of [1720, 768]) test(`${width}px: a wide column puts the notes in the margin, never one over another`, async ({ page }) => {
  await openRoom(page, { width, height: 900 });
  await addNote(page, 'Marker1', 'a long note that takes several lines in the margin '.repeat(5));
  await addNote(page, 'Marker2', 'right below');
  await expect(page.getByRole('button', { name: 'Note 1' })).toHaveCount(0);
  const boxes = await page.locator('[data-note]').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()));
  const text = await page.locator('.reading-next-passage-body').boundingBox();
  expect(boxes).toHaveLength(2);
  expect(boxes[0].left).toBeGreaterThanOrEqual(text.x + text.width);
  expect(boxes[1].top).toBeGreaterThanOrEqual(boxes[0].bottom);
  expect(await noSideways(page)).toEqual([]);
});

test('a reload while a note is being typed keeps the words, on a wide screen and a phone', async ({ page }) => {
  for (const width of [1280, 390]) {
    await openRoom(page, { width });
    await selectWord(page, 'Marker1');
    await page.getByRole('button', { name: 'Note', exact: true }).click();
    await page.getByLabel('Your note').pressSequentially(`draft at ${width}`);
    await page.reload();
    await enter(page);
    await page.getByRole('button', { name: 'Note 1' }).click();
    await expect(page.getByText(`draft at ${width}`)).toBeVisible();
    await page.getByRole('button', { name: /^Delete note/ }).click();
    await expect(page.getByRole('button', { name: 'Note 1' })).toHaveCount(0);
  }
});

test('the numbers follow the text when its size changes', async ({ page }) => {
  await openRoom(page, { width: 1280 });
  await addNote(page, 'Marker3', 'moves along');
  const gap = () => page.evaluate(() => {
    const number = document.querySelector('[role=button][aria-label="Note 1"]').getBoundingClientRect();
    const line = [...document.querySelectorAll('.reading-next-passage-body p')].find((p) => p.textContent.startsWith('Marker3')).getBoundingClientRect();
    return Math.abs((number.top + number.bottom) / 2 - line.top);
  });
  expect(await gap()).toBeLessThan(30);
  const before = await page.getByRole('button', { name: 'Note 1' }).evaluate((el) => el.offsetTop);
  await page.getByRole('button', { name: 'Options' }).click();
  await page.getByLabel('Text size').selectOption('large');
  await expect.poll(() => page.getByRole('button', { name: 'Note 1' }).evaluate((el) => el.offsetTop)).toBeGreaterThan(before + 10);
  expect(await gap()).toBeLessThan(30);
});

test('a finger selection opens the bar below the words, on a phone and in the mock frame', async ({ browser }) => {
  for (const query of ['', '&mock_embed=1']) {
    const context = await browser.newContext({ hasTouch: true, isMobile: true, baseURL: 'http://localhost:3211' });
    const page = await context.newPage();
    await openRoom(page, { width: 390, height: 780, query });
    const bottom = await page.evaluate(() => {
      const node = [...document.querySelectorAll('.reading-next-passage-body p:not(:empty)')][1].firstChild;
      node.parentElement.scrollIntoView({ block: 'center' });
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, 7);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return range.getBoundingClientRect().bottom;
    });
    const bar = page.getByRole('toolbar', { name: 'Selected text tools' });
    await expect(bar).toBeVisible();
    expect((await bar.boundingBox()).y).toBeGreaterThan(bottom);
    await page.getByRole('button', { name: 'Note', exact: true }).tap();
    await page.getByLabel('Your note').fill('from a phone');
    await page.getByRole('button', { name: 'Save note' }).tap();
    await page.getByRole('button', { name: 'Note 1' }).tap();
    await expect(page.getByText('from a phone')).toBeInViewport();
    await context.close();
  }
});

test('the bar closes when the learner moves on from the words: Questions tab, keyboard, scroll', async ({ page }) => {
  await openRoom(page, { width: 390 });
  const bar = page.getByRole('toolbar', { name: 'Selected text tools' });
  const questions = page.getByRole('tab', { name: 'Questions' });
  const passage = page.getByRole('tab', { name: 'Reading passage' });
  const open = async () => {
    await passage.click();
    await selectWord(page, 'Marker1');
    await expect(bar).toBeVisible();
    // Nothing the learner did after the selection: the bar stays.
    await page.waitForTimeout(300);
    await expect(bar).toBeVisible();
  };
  await open();
  await questions.click();
  await expect(page.locator('#exam-questions')).toBeVisible();
  await expect(bar).toHaveCount(0);

  await open();
  await questions.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#exam-questions')).toBeVisible();
  await expect(bar).toHaveCount(0);

  await open();
  await page.mouse.wheel(0, 200);
  await expect(bar).toHaveCount(0);
});
