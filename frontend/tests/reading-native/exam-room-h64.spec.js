// EXAMREAD-0067 H73: browser cases for the three behaviours H64 (#2829) fixed in the Reading exam room.
//   FR-005  "Continue current attempt" is the main button of the "Start a new attempt" box
//   FR-015  a tab that is not the writer has read-only fields and sends no autosave
//   FR-003  the prestart screen, the new-attempt box and the submit box do not scroll sideways at 390px
// The room itself at 390px (light/dark, mini/full test) is `exam-room-narrow.spec.js`; this file does not repeat it.
// `?exam_room=on` is honoured only outside production. Every API call is answered by a fixture; nothing reaches staging.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const ROOM = '/reading/exam/session?test_id=RD-NATIVE-1&exam_room=on';
const ANSWERS = `/api/reading/test/attempts/${ATTEMPT}/answers`;

const inProgress = () => ({
  attempt_id: ATTEMPT, started_at: new Date(Date.now() - 20_000).toISOString(), time_limit_minutes: 60,
  answers: [{ q_num: 1, user_answer: 'kept' }], submit_deadline_passed: false,
});

/** A fixture API that records the answer saves it receives. */
async function open(page, { width, theme = 'light' } = {}) {
  if (width) await page.setViewportSize({ width, height: 844 });
  await page.emulateMedia({ colorScheme: theme });
  const saves = [];
  const harness = await installReadingHarness(page, {
    route: ROOM,
    inProgress: inProgress(),
    handleApi: async ({ route, request, url }) => {
      if (request.method() === 'PATCH' && url.pathname === ANSWERS) {
        saves.push(request.postDataJSON());
        await route.fulfill({ json: { attempt_id: ATTEMPT, answered: 1 }, headers: cors });
        return true;
      }
      return false;
    },
  });
  return { ...harness, saves };
}

const newAttemptBox = (page) => page.getByRole('alertdialog', { name: 'Start a new attempt?' });

async function openNewAttemptBox(page) {
  await page.getByRole('button', { name: 'Start a new attempt' }).click();
  await expect(newAttemptBox(page)).toBeVisible();
}

/** Elements whose right edge is beyond the viewport, so a failure names them. */
async function overflow(page) {
  return page.evaluate(() => {
    const limit = document.documentElement.clientWidth;
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      const box = el.getBoundingClientRect();
      if (box.width > 0 && box.right > limit + 0.5) {
        out.push(`${el.tagName.toLowerCase()}${typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).join('.') : ''} right=${Math.round(box.right)} "${(el.textContent || '').trim().slice(0, 30)}"`);
      }
    }
    return { scrollWidth: document.documentElement.scrollWidth, clientWidth: limit, out: out.slice(0, 30) };
  });
}

/**
 * A modal <dialog> sits in the top layer with position:fixed, so it never widens documentElement.scrollWidth.
 * Its own box has to be measured to know it fits the phone.
 */
async function expectFits(locator, width) {
  const box = await locator.boundingBox();
  expect(box, 'the box has a layout').not.toBeNull();
  expect(box.x, 'left edge').toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `right edge of a ${Math.round(box.width)}px box`).toBeLessThanOrEqual(width);
}

test.describe('FR-005: the way back is the main button of the new-attempt box', () => {
  test('"Continue current attempt" is primary and has focus; "Start a new attempt" is a plain button', async ({ page }) => {
    await open(page);
    await openNewAttemptBox(page);
    const keep = newAttemptBox(page).getByRole('button', { name: 'Continue current attempt' });
    const start = newAttemptBox(page).getByRole('button', { name: 'Start a new attempt' });
    await expect(keep).toHaveClass(/primary/);
    await expect(start).not.toHaveClass(/primary|danger/);
    await expect(keep).toBeFocused();
  });

  test('pressing the way back closes the box and keeps the saved answer', async ({ page }) => {
    const { calls } = await open(page);
    await openNewAttemptBox(page);
    await newAttemptBox(page).getByRole('button', { name: 'Continue current attempt' }).click();
    await expect(newAttemptBox(page)).toHaveCount(0);
    expect(calls.some((call) => call.method === 'POST' && call.path.endsWith('/attempts'))).toBe(false);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByLabel('Answer 1')).toHaveValue('kept');
  });
});

test.describe('FR-015: a tab that is not the writer is read-only', () => {
  test('the second tab shows the notice, its fields cannot be typed in, and it sends no autosave', async ({ page, context }) => {
    const first = await open(page);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByLabel('Answer 1')).toBeEditable();
    await page.getByLabel('Answer 1').fill('typed in the first tab');
    await expect.poll(() => first.saves.length).toBeGreaterThan(0);

    const other = await context.newPage();
    const second = await open(other);
    await other.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(other.getByText('This test is open in another tab.')).toBeVisible();
    await expect(other.getByLabel('Answer 1')).not.toBeEditable();
    await expect(other.getByLabel('Answer 1')).toHaveAttribute('readonly', '');
    await expect(other.getByRole('button', { name: 'Submit', exact: true })).toBeDisabled();

    await other.getByLabel('Answer 1').click({ force: true });
    await other.keyboard.type('typed in the second tab');
    await other.waitForTimeout(1500);
    await expect(other.getByLabel('Answer 1')).toHaveValue('kept');
    expect(second.saves).toEqual([]);

    await other.getByRole('button', { name: 'Use this tab' }).click();
    await expect(other.getByText('This test is open in another tab.')).toHaveCount(0, { timeout: 15_000 });
    await expect(other.getByLabel('Answer 1')).toBeEditable();
  });
});

for (const theme of ['light', 'dark']) {
  test.describe(`FR-003: 390px, ${theme}`, () => {
    test('the prestart screen and the new-attempt box do not scroll sideways', async ({ page }, testInfo) => {
      await open(page, { width: 390, theme });
      await expect(page.getByRole('button', { name: 'Start a new attempt' })).toBeVisible();
      const prestart = await overflow(page);
      expect(prestart.scrollWidth, JSON.stringify(prestart)).toBeLessThanOrEqual(390);
      await openNewAttemptBox(page);
      await expectFits(newAttemptBox(page), 390);
      const box = await overflow(page);
      await page.screenshot({ path: testInfo.outputPath(`new-attempt-390-${theme}.png`) });
      expect(box.scrollWidth, JSON.stringify(box)).toBeLessThanOrEqual(390);
    });

    test('the submit box with blank questions does not scroll sideways', async ({ page }, testInfo) => {
      await open(page, { width: 390, theme });
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      await page.getByRole('tab', { name: 'Questions' }).click();
      await expect(page.getByLabel('Answer 1')).toBeVisible();
      await page.getByRole('button', { name: 'Submit', exact: true }).click();
      const box = page.getByRole('alertdialog');
      await expect(box).toBeVisible();
      await expect(box).toContainText('unanswered');
      await expectFits(box, 390);
      const measured = await overflow(page);
      await page.screenshot({ path: testInfo.outputPath(`submit-box-390-${theme}.png`) });
      expect(measured.scrollWidth, JSON.stringify(measured)).toBeLessThanOrEqual(390);
    });
  });
}
