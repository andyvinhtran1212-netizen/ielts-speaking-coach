// Item 623: Back and Forward inside the app ask before unsaved work is dropped
// (lib/navigation-guard.ts). It lives here because this suite runs against the
// production build in CI: the order of the `popstate` listeners is Next's own.
const { test, expect } = require('@playwright/test');
const { cors, installReadingHarness } = require('./reading-native-harness');

const LEAVE = 'Phần đang sửa chưa lưu. Rời trang thì phần này sẽ mất.';
const NO_DIALOG = 'Còn phần chưa lưu. Bấm Back lần nữa để rời trang.';
const TYPED = 'Chữ giáo viên đang gõ.';
const REQUESTS = '/admin/writing/regrade-requests';
const QUEUE = '/admin/writing/queue';
const GRADE = '/admin/writing/grade?essay_id=e1';
const CONTENT = '11111111-1111-4111-8111-111111111111';
const GIST = `/admin/listening/gist?content_id=${CONTENT}`;

const essay = {
  id: 'e1', status: 'graded', task_type: 'task2', prompt_text: 'Prompt', essay_text: 'Essay text. '.repeat(400),
  created_at: '2026-08-12T00:00:00Z', grading_tier: 'standard', analysis_level: 3,
  student: { student_code: 'E1', full_name: 'Learner One' },
  feedback: { overall_band_score: 6, feedback_json: { overallBandScoreSummary: 'Original summary.' } },
};

const gistBlock = (n) => ({
  id: `exercise-${n}`, content_id: CONTENT, exercise_type: 'gist', order_num: n, status: 'draft', updated_at: '2026-08-14T00:00:00+00:00',
  payload: { prompt_text: `Main idea ${n}?`, model_answer: `Answer ${n}.`, rubric_keywords: ['topic'] },
});

function answer(path) {
  if (path === '/auth/me') return { id: '00000000-0000-4000-8000-0000000000bb', email: 'admin@test.local', role: 'admin' };
  if (path === '/admin/mfa/status') return { aal: 'aal2', enforce: false, verified_factor_count: 1, next_step: 'none' };
  if (path === '/admin/writing/essay-queue') return { items: [], total: 0, total_complete: true, limit: 25, offset: 0 };
  if (path === REQUESTS) return { requests: [], capped: false, regrade_hours: 48, thresholds_failed: false };
  if (path === '/admin/writing/essays/e1') return essay;
  if (path === `/admin/listening/content/${CONTENT}`) {
    return { id: CONTENT, title: 'Lecture', transcript: 'A talk.', audio_duration_seconds: 42, audio_signed_url: null, status: 'draft', source_type: 'upload_mp3' };
  }
  if (path === '/admin/listening/exercises') return { exercises: [gistBlock(1), gistBlock(2)] };
  if (path === '/admin/cohorts') return { cohorts: [] };
  return {};
}

/** `press` decides the dialog: 'stay', 'leave', or 'never shown' (the browser answers at once). */
async function open(page, { navigationApi, press = 'stay' }) {
  const state = { press, dialogs: [] };
  page.on('dialog', async (dialog) => {
    state.dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    // A person needs longer than the 100 ms that mark a dialog nobody saw.
    if (state.press !== 'never shown') await new Promise((resolve) => setTimeout(resolve, 200));
    if (state.press === 'leave') await dialog.accept(); else await dialog.dismiss();
  });
  if (!navigationApi) {
    await page.addInitScript(() => Object.defineProperty(window, 'navigation', { configurable: true, value: undefined }));
  }
  await installReadingHarness(page, {
    route: REQUESTS,
    handleApi: async ({ route, url }) => { await route.fulfill({ json: answer(url.pathname), headers: cors }); return true; },
  });
  await expect(page.locator('main.awr-shell')).toBeVisible();
  // Gone after a full page load, so the walk through the app stays a soft one.
  await page.evaluate(() => { window.__sameDocument = true; });
  return state;
}

async function goSoft(page, href) {
  await page.evaluate((to) => window.next.router.push(to), href);
  await page.waitForURL((url) => url.pathname + url.search === href);
}

const editor = (page) => page.locator('#edit-overview textarea');
const path = (page) => page.evaluate(() => location.pathname + location.search);

/** Requests list → queue → Writing grade page, with the summary changed and in the draft. */
async function editEssay(page) {
  await goSoft(page, QUEUE);
  await goSoft(page, GRADE);
  await page.locator('#section-overview .btn-edit').click();
  await editor(page).fill(TYPED);
  await page.locator('#edit-overview .btn-primary').click();
  await expect(page.locator('#section-overview')).toContainText(TYPED);
}

async function expectStillEditing(page, length) {
  // Longer than the 500 ms the guard allows for walking back.
  await page.waitForTimeout(800);
  expect(await path(page)).toBe(GRADE);
  await expect(page.locator('#section-overview')).toContainText(TYPED);
  expect(await page.evaluate(() => [window.__sameDocument, history.length])).toEqual([true, length]);
}

/** The address moves before the question, so a page left behind is what proves the way out. */
async function expectLeft(page, state, dialogs) {
  await expect(page.locator('#section-overview, #alge-prompt').filter({ visible: true })).toHaveCount(0);
  await page.waitForTimeout(800);
  expect(await path(page)).toBe(QUEUE);
  expect(state.dialogs).toEqual(Array(dialogs).fill(`confirm: ${LEAVE}`));
}

for (const navigationApi of [true, false]) {
  test.describe(navigationApi ? 'with the Navigation API' : 'without the Navigation API', () => {
    test('Back asks: stay keeps text, address and scroll; leave asks once and goes to the previous page', async ({ page }) => {
      const state = await open(page, { navigationApi });
      await editEssay(page);
      const length = await page.evaluate(() => history.length);
      await page.evaluate(() => window.scrollTo(0, 400));
      const scrolled = await page.evaluate(() => window.scrollY);
      for (const times of [1, 2]) {
        await page.evaluate(() => history.back());
        await expect.poll(() => state.dialogs.length).toBe(times);
        await expectStillEditing(page, length);
      }
      expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);

      state.press = 'leave';
      await page.evaluate(() => history.back());
      await expectLeft(page, state, 3);
      expect(await page.evaluate(() => history.length)).toBe(length);
    });

    test('two steps back asks once and returns to the page being edited', async ({ page }) => {
      const state = await open(page, { navigationApi });
      await editEssay(page);
      const length = await page.evaluate(() => history.length);
      await page.evaluate(() => history.go(-2));
      await expect.poll(() => state.dialogs.length).toBe(1);
      await expectStillEditing(page, length);
      // The way back was right: one more Back still reaches the page before.
      state.press = 'leave';
      await page.evaluate(() => history.back());
      await expectLeft(page, state, 2);
    });

    test('Forward asks too', async ({ page }) => {
      const state = await open(page, { navigationApi });
      await goSoft(page, GRADE);
      await goSoft(page, QUEUE);
      await page.evaluate(() => history.back());
      await page.locator('#section-overview .btn-edit').click();
      await editor(page).fill(TYPED);
      await page.locator('#edit-overview .btn-primary').click();
      const length = await page.evaluate(() => history.length);
      expect(state.dialogs).toEqual([]);

      await page.evaluate(() => history.forward());
      await expect.poll(() => state.dialogs.length).toBe(1);
      await expectStillEditing(page, length);
      state.press = 'leave';
      await page.evaluate(() => history.forward());
      await expectLeft(page, state, 2);
    });

    test('a browser that never shows the dialog: Back stays and says how to leave', async ({ page }) => {
      const state = await open(page, { navigationApi, press: 'never shown' });
      await editEssay(page);
      const length = await page.evaluate(() => history.length);
      await page.evaluate(() => history.back());
      await expect(page.getByText(NO_DIALOG)).toBeVisible();
      await expectStillEditing(page, length);
      await page.evaluate(() => history.back());
      await expectLeft(page, state, 1);
    });

    test('after a reload the way back is still known', async ({ page }) => {
      const state = await open(page, { navigationApi });
      await goSoft(page, QUEUE);
      await goSoft(page, GRADE);
      await page.reload();
      await page.locator('#section-overview .btn-edit').click();
      await editor(page).fill(TYPED);
      await page.locator('#edit-overview .btn-primary').click();
      await page.evaluate(() => { window.__sameDocument = true; });
      const length = await page.evaluate(() => history.length);
      await page.evaluate(() => history.go(-2));
      await expect.poll(() => state.dialogs.length).toBe(1);
      await expectStillEditing(page, length);
    });

    test('nothing unsaved: Back goes through without a question', async ({ page }) => {
      const state = await open(page, { navigationApi });
      await goSoft(page, QUEUE);
      await goSoft(page, GRADE);
      await expect(page.locator('#section-overview .btn-edit')).toBeVisible();
      await page.evaluate(() => history.back());
      await expectLeft(page, state, 0);
    });

    test('after saving, Back is not asked about', async ({ page }) => {
      const state = await open(page, { navigationApi });
      await editEssay(page);
      await page.locator('#btn-save').click();
      await expect(page.locator('#last-saved')).not.toBeEmpty();
      await page.evaluate(() => history.back());
      await expectLeft(page, state, 0);
    });

    test('Listening editor that rewrites its own address: stay returns to the block being edited', async ({ page }) => {
      const state = await open(page, { navigationApi });
      await goSoft(page, QUEUE);
      await page.evaluate((to) => window.next.router.push(to), GIST);
      await page.waitForURL('**/admin/listening/gist**exercise_id=exercise-1');
      await page.locator('#alge-block').selectOption('exercise-2');
      await page.waitForURL('**exercise_id=exercise-2');
      await page.locator('#alge-prompt').fill(TYPED);
      const [address, length] = await page.evaluate(() => [location.href, history.length]);

      await page.evaluate(() => history.back());
      await expect.poll(() => state.dialogs.length).toBe(1);
      await page.waitForTimeout(800);
      expect(await page.evaluate(() => [location.href, history.length, window.__sameDocument])).toEqual([address, length, true]);
      await expect(page.locator('#alge-prompt')).toHaveValue(TYPED);
      state.press = 'leave';
      await page.evaluate(() => history.back());
      await expectLeft(page, state, 2);
    });
  });
}
