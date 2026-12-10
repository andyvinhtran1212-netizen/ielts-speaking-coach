// EXAMREAD-0067 H64 (b): the Reading exam room (flag `reading` on) must not scroll sideways at 390px.
// QA H53b measured scrollWidth 423 inside the room while the prestart screen and its boxes were 390.
// The spec names the elements that stick out, so a regression says where, not only that.
// EXAMREAD-0067 H84: the 390px cases above could not tell which CSS rule kept the room inside the phone. The
// bottom bar wraps at <=480px, and that alone hides `min-width: 0` on `.bottomBar` and on `[data-legacy-room-root]`,
// whose effect shows at 481-530px, with the bar still on one row. The cases below use a test as long as a real one
// (40 questions in three sections, a long title) at both sides of that breakpoint, so removing any one rule fails.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const ROOM_API = 'https://reading-room.fixture.invalid';

/** A test as long as a real one: 40 questions in three sections and a long title (the mini fixture is 3 questions). */
function realLengthTest() {
  const total = 40;
  return {
    test_id: 'RD-NATIVE-1', title: 'Cambridge IELTS 19 Academic Reading Test 3 \u2014 Practice Edition with a Long Title', module: 'academic',
    test_type: 'full', time_limit_minutes: 60, total_questions: total,
    passages: [1, 2, 3].map((order) => ({ id: `p${order}`, passage_order: order, title: `Passage ${order}`, body_markdown: 'Paragraph A.' })),
    questions: Array.from({ length: total }, (_, i) => ({
      q_num: i + 1, passage_order: 1 + Math.floor(i / 14), question_type: 'short_answer', prompt: `What idea is explained in paragraph ${i + 1}?`,
    })),
  };
}

/**
 * A sealed reply in a real mock sitting makes `mock-exam-hook.js` replace the page and leave after 1.2 seconds, so the
 * room's own sealed screen (FR-016) is only on screen for an embedded or confidence-step sitting. Here the hook keeps its
 * real `isSealedResponse` and only its page takeover is turned off, so the room's screen can be read.
 */
async function keepSealedScreen(page) {
  await page.route('http://localhost:3211/js/mock-exam-hook.js*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: `${await response.text()}\nwindow.MockHook.showSealedAndReturn = function () {};` });
  });
}

async function openRoom(page, { width, height = 844, theme = 'light', fullTest = false, realLength = false, submitReply = null }) {
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme: theme });
  await page.route('http://localhost:3211/js/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase: ROOM_API, examRoomSurfaces: ['reading'] })});`,
  }));
  await installReadingHarness(page, {
    apiBase: ROOM_API,
    inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] },
    handleApi: async ({ route, request, url }) => {
      if (submitReply && request.method() === 'PATCH' && url.pathname.endsWith('/answers')) {
        await route.fulfill({ headers: cors, json: { attempt_id: ATTEMPT, answered: 1 } });
        return true;
      }
      if (submitReply && request.method() === 'POST' && url.pathname.endsWith('/submit')) {
        await route.fulfill({ headers: cors, json: submitReply });
        return true;
      }
      if (url.pathname.endsWith('/boot') && realLength) {
        await route.fulfill({ headers: cors, json: { test: realLengthTest(),
          in_progress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] } } });
        return true;
      }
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

/**
 * What a learner sees of the room's two bars at this width. Measured from the page, not read from the CSS.
 * `bottomBar` is found through the Submit button it holds (class names are hashed, only the suffix is stable).
 */
async function barsAt(page) {
  // The bar is measured only once it is fully drawn: the position, the flag button and Submit are all there.
  const bar = page.locator('[class*="bottomBar"]');
  await expect(bar.getByRole('button', { name: /^(Flag|Remove flag)/ })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Submit', exact: true })).toBeVisible();
  return page.evaluate(() => {
    const limit = document.documentElement.clientWidth;
    const submit = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Submit');
    const bottom = submit?.closest('[class*="bottomBar"]');
    const box = (el) => { const b = el.getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom), height: Math.round(b.height) }; };
    const flag = bottom ? [...bottom.querySelectorAll('button')].find((b) => /^(Flag|Remove flag)/.test(b.textContent.trim())) : null;
    // Text that is cut off: the element hides its overflow and its content is wider than its box.
    const cut = (root) => root ? [...root.querySelectorAll('*')]
      .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible'
        && !/title/.test(String(el.className)))
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).replace(/^_?\w+_/, '')} ${el.scrollWidth}>${el.clientWidth} "${(el.textContent || '').trim().slice(0, 20)}"`) : [];
    return {
      limit, scrollWidth: document.documentElement.scrollWidth,
      submit: submit ? box(submit) : null, flag: flag ? box(flag) : null, bottom: bottom ? box(bottom) : null,
      cutInBottomBar: cut(bottom),
    };
  });
}

// Both sides of the 480px breakpoint of the bottom bar, and a narrower phone. 481 and 520 are where the bar is
// still one row, so only `min-width: 0` (on the bar and on the room) keeps it inside the window.
for (const width of [360, 390, 480, 481, 520]) {
  test(`room with a real-length test at ${width}px: nothing sticks out and Submit is on screen`, async ({ page }, testInfo) => {
    await openRoom(page, { width, realLength: true });
    const bars = await barsAt(page);
    await page.screenshot({ path: testInfo.outputPath(`room-real-length-${width}.png`) });
    const why = JSON.stringify(bars);
    expect(bars.scrollWidth, why).toBeLessThanOrEqual(width);
    expect(bars.bottom, `bottom bar: ${why}`).not.toBeNull();
    expect(bars.bottom.right, `bottom bar right edge: ${why}`).toBeLessThanOrEqual(width);
    expect(bars.submit.right, `Submit right edge: ${why}`).toBeLessThanOrEqual(width);
    expect(bars.submit.left, `Submit left edge: ${why}`).toBeGreaterThanOrEqual(0);
  });
}

for (const width of [360, 390, 480]) {
  test(`phone bottom bar at ${width}px keeps the position and flag words (Submit wraps to its own row)`, async ({ page }) => {
    await openRoom(page, { width, realLength: true });
    const bars = await barsAt(page);
    const why = JSON.stringify(bars);
    expect(bars.cutInBottomBar, `words cut off in the bottom bar: ${why}`).toEqual([]);
    // Submit has its own row under the navigator and the flag button, not beside or above them.
    expect(bars.flag, `flag button: ${why}`).not.toBeNull();
    expect(bars.submit.top, `Submit is under the flag button: ${why}`).toBeGreaterThanOrEqual(bars.flag.bottom);
  });
}

for (const width of [1280, 390]) {
  test(`sealed screen at ${width}px says the answers were collected and stays inside the window`, async ({ page }, testInfo) => {
    await keepSealedScreen(page);
    await openRoom(page, { width, height: width > 600 ? 800 : 844, submitReply: { received: true, sealed: true } });
    if (width < 768) await page.getByRole('tab', { name: 'Questions' }).click();
    await page.getByLabel('Answer 1').fill('first idea');
    await page.getByRole('button', { name: 'Submit', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(page.getByText('Reading answers collected. Waiting for the next section…')).toBeVisible();
    await expect(page.getByText('Đang tải bài thi…')).toHaveCount(0);
    const measured = await overflow(page);
    await page.screenshot({ path: testInfo.outputPath(`sealed-${width}.png`) });
    expect(measured.scrollWidth, JSON.stringify(measured)).toBeLessThanOrEqual(width);
  });
}
