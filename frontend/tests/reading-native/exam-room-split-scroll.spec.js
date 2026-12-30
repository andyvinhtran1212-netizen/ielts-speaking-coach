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
    if (size.width >= 1024) await page.locator(`button[data-q="${LAST_Q}"]`).click();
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

// D-709: the bar says "Offline" while disconnected. The clock is never cut and the page never scrolls sideways,
// with five minutes left, disconnected, or both. "Under 5 minutes" gives way where the bar is too narrow for it.
for (const [width, height, five, both] of [[320, 640, false, false], [360, 740, false, false], [390, 844, false, false], [414, 896, false, false], [430, 932, true, false], [667, 375, true, false], [844, 390, true, true], [1280, 720, true, true]]) {
  test(`${width}x${height}: the clock and "Offline" fit in the bar with five minutes left`, async ({ page, context }) => {
    await openRoom(page, { width, height }, { startedAt: Date.now() - 3600_000 + 290_000 });
    const bar = page.locator('header').filter({ has: page.getByRole('timer') });
    const fits = async () => {
      await expect(bar.getByRole('timer')).toBeInViewport({ ratio: 1 });
      expect((await pageBox(page)).sideways).toBe(0);
    };
    await expect(bar.getByText('Under 5 minutes')).toBeVisible({ visible: five });
    await expect(bar.getByText('Offline')).toHaveCount(0);
    await fits();
    await context.setOffline(true);
    await expect(bar.getByText('Offline')).toBeInViewport({ ratio: 1 });
    await expect(bar.getByText('Under 5 minutes')).toBeVisible({ visible: both });
    await fits();
    await context.setOffline(false);
    await expect(bar.getByText('Offline')).toHaveCount(0);
  });
}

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

// READING-ROOM-EMBED-OPTIONS-1: a mock test embeds the room without its bars, so the question strip and Options
// stand at the foot of the frame, and Options opens above both columns.
for (const scheme of ['light', 'dark']) {
  for (const [width, height] of [[1280, 620], [390, 700], [360, 560]]) {
    test(`embedded ${width}x${height} ${scheme}: the strip reaches every passage, and Options opens in view`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await openRoom(page, { width, height, embedded: true });
      const strip = page.locator('[data-embedded-navigator]');
      const inStrip = () => strip.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const covered = [...node.querySelectorAll('button')].filter((el) => el.offsetParent && !el.disabled).filter((el) => {
          const r = el.getBoundingClientRect();
          return !el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        });
        return { foot: Math.round(innerHeight - box.bottom), covered: covered.map((el) => el.textContent) };
      });
      expect(await inStrip()).toEqual({ foot: 0, covered: [] });
      await expect(passage(page).getByRole('button', { name: /^(Passage |Question )?\d+$/ })).toHaveCount(0);
      if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/embed-${width}-${scheme}.png` });

      await passage(page).evaluate((node) => { node.scrollTop = 500; });
      const options = page.getByRole('button', { name: 'Options' });
      await expect(options).toHaveCount(1);
      await options.click();
      const size = page.getByLabel('Text size');
      await expect(size).toBeInViewport({ ratio: 1 });
      await expect(size).toBeFocused();
      expect((await page.getByLabel('Reading display options').boundingBox()).height).toBeLessThanOrEqual(height * 0.4);
      expect((await passage(page).boundingBox()).height).toBeGreaterThan(150);
      await size.selectOption('large');
      if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/embed-options-${width}-${scheme}.png` });
      expect(await scrolled(passage(page))).toBeGreaterThan(300);
      await page.keyboard.press('Escape');
      await expect(size).toHaveCount(0);
      await expect(options).toBeFocused();
      expect(await pageBox(page)).toEqual(HELD);

      if (width >= 1024) await strip.getByRole('button', { name: /^Passage 3/ }).click();
      else {
        await strip.getByRole('button', { name: 'Review', exact: true }).click();
        await page.getByRole('dialog').locator('button[data-q="40"]').click();
      }
      await expect(page.locator('.exam-questions__part-heading')).toContainText('Passage 3');
      await expect.poll(() => page.evaluate(() => document.body.dataset.textSize)).toBe('large');
    });
  }
}

test('1280x720: Options opens above both columns with the passage scrolled down', async ({ page }) => {
  await openRoom(page, { width: 1280, height: 720 });
  await passage(page).evaluate((node) => { node.scrollTop = 800; });
  await page.getByRole('button', { name: 'Options' }).click();
  await expect(page.getByLabel('Text size')).toBeInViewport({ ratio: 1 });
  expect(await scrolled(passage(page))).toBe(800);
  expect(await atEnd(questions(page))).toBe(true);
  expect(await pageBox(page)).toEqual(HELD);
});

test('1280x720: with the keyboard on the current question number, a second ring shows it', async ({ page }) => {
  await openRoom(page, { width: 1280, height: 720 });
  const current = page.locator('button[aria-current="true"]').first();
  const look = () => current.evaluate((el) => { const s = getComputedStyle(el); return `${s.outline} ${s.boxShadow}`; });
  const resting = await look();
  await page.keyboard.press('Tab');
  await current.focus();
  await expect(current).toBeFocused();
  expect(await look()).not.toBe(resting);
  expect(await current.evaluate((el) => getComputedStyle(el).boxShadow)).toContain('inset');
});
