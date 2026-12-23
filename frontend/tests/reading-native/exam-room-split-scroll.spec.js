// EXAM-ROOM-SPLIT-SCROLL-1: in the Reading exam room the page is held to one screen; the passage and the questions
// scroll on their own, and the bars stay. The room flag is turned on for the page itself (runtime-config), so this
// runs in the default suite.
const { test, expect } = require('@playwright/test');
const { cors, installReadingHarness } = require('./reading-native-harness');
const bundle = require('../fixtures/reading-b13t2-staging-player.json');

const ATTEMPT = '27a00000-0000-4000-8000-000000000002';
const ROOM_API = 'https://reading-room.fixture.invalid';
const LAST_Q = Math.max(...bundle.questions.filter((q) => q.passage_order === 1).map((q) => q.q_num));

async function openRoom(page, { width, height, embedded = false }, { startedAt = Date.now() } = {}) {
  await page.setViewportSize({ width, height });
  await page.route('http://localhost:3211/js/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase: ROOM_API, examRoomSurfaces: ['reading'] })});`,
  }));
  await installReadingHarness(page, {
    apiBase: ROOM_API,
    bundle,
    route: `/reading/exam/session?test_id=${bundle.test_id}${embedded ? '&mock_embed=1' : ''}`,
    handleApi: async ({ route, url }) => {
      if (url.pathname === `/api/reading/test/${bundle.test_id}/boot`) {
        await route.fulfill({ headers: cors, json: { test: bundle, in_progress: { attempt_id: ATTEMPT, started_at: new Date(startedAt).toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] } } });
        return true;
      }
      return false;
    },
  });
  if (!embedded) await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.locator('[data-exam-room]').first()).toBeVisible();
  await expect(page.locator('[data-exam-room] section').first()).toBeAttached();
}

const passage = (page) => page.locator('[data-exam-room] section').first();
const questions = (page) => page.locator('[data-exam-room] section').nth(1);
const scrolled = (pane) => pane.evaluate((node) => Math.round(node.scrollTop));
const pageBox = (page) => page.evaluate(() => ({
  scrolls: document.documentElement.scrollHeight - innerHeight, y: scrollY, sideways: document.documentElement.scrollWidth - innerWidth,
}));
const HELD = { scrolls: 0, y: 0, sideways: 0 };
const atEnd = (pane) => pane.evaluate((node) => {
  node.scrollTop = node.scrollHeight;
  const box = node.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.bottom - 4);
  return node.contains(hit) && box.bottom <= innerHeight;
});

// 911×512 is a 1366×768 laptop at 150% zoom.
for (const [name, size] of [['1280x720', { width: 1280, height: 720 }], ['1366x768', { width: 1366, height: 768 }], ['1920x1080', { width: 1920, height: 1080 }], ['911x512', { width: 911, height: 512 }], ['embedded 1280x620', { width: 1280, height: 620, embedded: true }]]) {
  test(`${name}: each column scrolls on its own and the bars stay`, async ({ page }) => {
    await openRoom(page, size);
    expect(await pageBox(page)).toEqual(HELD);
    const box = await passage(page).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 500);
    await expect.poll(() => scrolled(passage(page))).toBeGreaterThan(100);
    expect(await scrolled(questions(page))).toBe(0);
    // At the end of the passage the wheel does not start moving anything else.
    expect(await atEnd(passage(page))).toBe(true);
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(200);
    expect(await scrolled(questions(page))).toBe(0);
    const reading = await scrolled(passage(page));
    if (size.embedded) await page.locator(`#q-${LAST_Q}`).evaluate((node) => node.scrollIntoView({ block: 'center' }));
    else if (size.width >= 1024) await page.locator(`button[data-q="${LAST_Q}"]`).click();
    else {
      await page.getByRole('button', { name: 'Review', exact: true }).click();
      await page.getByRole('dialog').locator(`button[data-q="${LAST_Q}"]`).click();
    }
    await expect(page.locator(`#q-${LAST_Q}`)).toBeInViewport({ ratio: 0.9 });
    expect(await scrolled(passage(page))).toBe(reading);
    expect(await atEnd(questions(page))).toBe(true);
    if (!size.embedded) {
      await expect(page.getByRole('button', { name: /Leave test/ })).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('button', { name: /^Submit/ })).toBeInViewport({ ratio: 1 });
    }
    expect(await pageBox(page)).toEqual(HELD);
  });
}

test('1280x720: the offline notice takes its own room and the bars stay', async ({ page, context }) => {
  await openRoom(page, { width: 1280, height: 720 });
  const before = (await passage(page).boundingBox()).height;
  await context.setOffline(true);
  await expect.poll(async () => (await passage(page).boundingBox()).height).toBeLessThan(before);
  expect(await atEnd(passage(page))).toBe(true);
  expect(await atEnd(questions(page))).toBe(true);
  await expect(page.getByRole('button', { name: 'Flag for review' })).toBeInViewport({ ratio: 1 });
  expect(await pageBox(page)).toEqual(HELD);
  await context.setOffline(false);
});

for (const [width, height] of [[1280, 720], [390, 664]]) {
  test(`${width}x${height}: time up shows its message whole, and the page scrolls again`, async ({ page }) => {
    await openRoom(page, { width, height }, { startedAt: Date.now() - 3600_000 + 4000 });
    await expect(page.locator('[data-exam-room][data-fit]')).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator('[data-outcome]')).toBeInViewport({ ratio: 1 });
    const box = await pageBox(page);
    expect(box.scrolls).toBeGreaterThan(400);
    expect(box.sideways).toBeLessThanOrEqual(0);
  });
}

test('1280x720: the keyboard scrolls a column, and another passage starts at its top', async ({ page }) => {
  await openRoom(page, { width: 1280, height: 720 });
  await passage(page).focus();
  await page.keyboard.press('PageDown');
  await expect.poll(() => scrolled(passage(page))).toBeGreaterThan(200);
  // PageDown scrolls over several frames; changing the passage before it ends leaves the last frame's pixel.
  await expect.poll(async () => { const at = await scrolled(passage(page)); await page.waitForTimeout(120); return (await scrolled(passage(page))) - at; }).toBe(0);
  await page.getByRole('button', { name: /^Passage 2\b/ }).first().click();
  await expect.poll(() => scrolled(passage(page))).toBe(0);
});

for (const height of [844, 664]) {
  test(`390x${height}: the open tab scrolls, and each tab keeps its place`, async ({ page }) => {
    await openRoom(page, { width: 390, height });
    expect(await pageBox(page)).toEqual(HELD);
    await passage(page).evaluate((node) => { node.scrollTop = 400; });
    await page.getByRole('tab', { name: 'Questions' }).click();
    expect(await atEnd(questions(page))).toBe(true);
    await page.getByRole('tab', { name: 'Reading passage' }).click();
    expect(await scrolled(passage(page))).toBe(400);
    await expect(page.getByRole('tab', { name: 'Questions' })).toBeInViewport({ ratio: 1 });
    expect(await pageBox(page)).toEqual(HELD);
  });
}

test('390x844: after a jump to a question of another passage, that passage opens at its top', async ({ page }) => {
  await openRoom(page, { width: 390, height: 844 });
  await passage(page).evaluate((node) => { node.scrollTop = 400; });
  await expect.poll(() => scrolled(passage(page))).toBe(400);
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  await page.getByRole('dialog').locator(`button[data-q="${LAST_Q + 1}"]`).click();
  await expect(page.getByRole('tab', { name: 'Questions' })).toHaveAttribute('aria-selected', 'true');
  await expect(passage(page)).toBeHidden();
  await page.getByRole('tab', { name: 'Reading passage' }).click();
  await expect(passage(page)).toBeVisible();
  await expect.poll(() => scrolled(passage(page))).toBe(0);
  // The next visit to the same passage keeps its place.
  await passage(page).evaluate((node) => { node.scrollTop = 250; });
  await page.getByRole('tab', { name: 'Questions' }).click();
  await page.getByRole('tab', { name: 'Reading passage' }).click();
  expect(await scrolled(passage(page))).toBe(250);
});

test('390x844: in the question sheet each passage name stands clear of its questions', async ({ page }) => {
  await openRoom(page, { width: 390, height: 844 });
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  const heading = page.getByRole('dialog').getByRole('heading', { level: 3 }).first();
  const [name, first] = [await heading.boundingBox(), await page.getByRole('dialog').locator('button[data-q="1"]').boundingBox()];
  expect(first.y - (name.y + name.height)).toBeGreaterThanOrEqual(4);
  expect(await heading.evaluate((node) => getComputedStyle(node).fontSize)).toBe('14px');
});

test('844x390: a window this low keeps the page scrolling', async ({ page }) => {
  await openRoom(page, { width: 844, height: 390 });
  const box = await pageBox(page);
  expect(box.scrolls).toBeGreaterThan(400);
  expect(box.sideways).toBeLessThanOrEqual(0);
});
