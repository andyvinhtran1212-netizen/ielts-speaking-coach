// EXAM-INPUT-IOS-ZOOM-1. iPhone Safari zooms the page into a field whose text is smaller than 16px, so on a touch
// screen every field a learner types or picks in keeps 16px, in the rooms learners use today and in the new ones, at
// every text size. Measured from the size the browser resolved. All questions here are invented.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, completionBundle, cors, installReadingHarness } = require('./reading-native-harness');

const ROOMS = [['the player used today', false], ['the new room', true]];

const row = (n) => ({ q_num: n, prompt: `Sample ${n} ____` });
const paper = {
  id: 'LS-UI', test_id: 'LS-UI', title: 'Practice', test_type: 'practice', audio_url: 'https://audio.fixture/recording.wav',
  sections: [{ section_num: 1, exercises: [
    { id: 'form', payload: { template_kind: 'form_completion', questions: [row(1)], template: { heading: 'Form', rows: [{ label: 'Colour', q_num: 1 }] } } },
    { id: 'table', payload: { template_kind: 'table_completion', questions: [row(2)], template: { headers: ['Item', 'Size'], rows: [['Box', { q_num: 2 }]] } } },
    { id: 'short', payload: { template_kind: 'short_answer', questions: [row(3)] } },
    { id: 'plan', payload: { template_kind: 'plan_label', questions: [{ q_num: 4, prompt: 'Door' }], metadata: { letter_options: ['A', 'B'] } } },
  ].map((exercise) => ({ exercise_type: 'dictation', ...exercise })) }],
};
const attempt = () => ({ attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] });

async function openListening(page, room) {
  await page.route('https://audio.fixture/**', (route) => route.abort());
  await installReadingHarness(page, {
    route: '/listening/test/session?id=LS-UI', examRooms: room ? ['listening'] : [],
    handleApi: async ({ route, url }) => {
      const root = '/api/listening/tests/LS-UI';
      const json = url.pathname === root ? paper : url.pathname === `${root}/attempts/in-progress` ? { attempt: attempt() } : null;
      if (!json) return false;
      await route.fulfill({ json, headers: cors });
      return true;
    },
  });
  await page.getByRole('button', { name: /resume|continue/i }).first().click();
  await expect(page.locator('.ielts-test-paper [data-q-num="4"]')).toBeAttached();
}

async function openReading(page, room) {
  await installReadingHarness(page, { examRooms: room ? ['reading'] : [], bundle: completionBundle(), inProgress: attempt() });
  await page.getByRole('button', { name: room ? 'Continue' : 'Resume test', exact: true }).click();
  await expect(page.locator('#exam-questions, .exam-questions').first().locator('input, select').first()).toBeAttached();
}

/** Every text field and picker on the page, shown or not, with the size its text has. */
const fields = (page) => page.evaluate(() => [...document.querySelectorAll('input, select, textarea')]
  .filter((el) => !['radio', 'checkbox', 'range', 'hidden'].includes(el.type))
  .map((el) => ({ field: el.outerHTML.slice(0, 110), px: parseFloat(getComputedStyle(el).fontSize) })));

test.describe('touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  for (const [where, room] of ROOMS) for (const [skill, open, least] of [['Listening', openListening, 5], ['Reading', openReading, 14]]) {
    for (const size of ['small', 'medium', 'large']) {
      test(`${skill}, ${where}, ${size} text: every field is at least 16px and nothing scrolls sideways`, async ({ page }) => {
        await page.addInitScript((value) => localStorage.setItem('ielts-text-size', value), size);
        await open(page, room);
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
        const found = await fields(page);
        expect(found.length).toBeGreaterThanOrEqual(least);
        expect(found.filter(({ px }) => px < 16)).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      });
    }
  }
});
