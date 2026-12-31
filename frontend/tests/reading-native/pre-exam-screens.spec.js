// Mục 864 (PRE-EXAM-SCREENS-FIX-1). Two things about the screens before a test starts.
// A: with the new room on, a full test opened on a phone shows one page in one colour (the old page colour used to
//    show around the block when the app is dark), with one <main>, and it scrolls only when it does not fit.
// B: the buttons on the Listening screen before the test are at least 44px tall, in both rooms.
// Measured in the browser. All questions here are invented.
const { test, expect } = require('@playwright/test');
const { completionBundle, cors, installReadingHarness } = require('./reading-native-harness');

const paper = {
  id: 'LS-UI', test_id: 'LS-UI', title: 'Collection day', test_type: 'full', audio_url: 'https://audio.fixture/recording.wav',
  sections: [{ section_num: 1, exercises: [{ id: 'ex', exercise_type: 'dictation', payload: { template_kind: 'short_answer', questions: [{ q_num: 1, prompt: 'Sample ____' }] } }] }],
};

function openListening(page, room, test_type = 'full') {
  return installReadingHarness(page, {
    route: '/listening/test/session?id=LS-UI', examRooms: room ? ['listening'] : [],
    handleApi: async ({ route, url }) => {
      const root = '/api/listening/tests/LS-UI';
      const json = url.pathname === root ? { ...paper, test_type } : url.pathname === `${root}/attempts/in-progress` ? { attempt: null } : null;
      if (!json) return false;
      await route.fulfill({ json, headers: cors });
      return true;
    },
  });
}
const openReading = (page) => installReadingHarness(page, { examRooms: ['reading'], bundle: { ...completionBundle(), test_type: 'full' } });

for (const [skill, open] of [['Reading', openReading], ['Listening', (page) => openListening(page, true)]]) {
  for (const colorScheme of ['light', 'dark']) for (const [width, height] of [[390, 664], [740, 360]]) {
    test(`${skill}, ${colorScheme}, ${width}x${height}: the phone block is one page in one colour`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      await open(page);
      const block = page.getByRole('region', { name: 'Full tests cannot be taken on a phone' });
      await expect(block).toBeVisible();
      await expect(page.locator('main')).toHaveCount(1);
      await expect(page.locator('main').getByRole('region', { name: 'Full tests cannot be taken on a phone' })).toBeVisible();
      // The colour the learner sees at each edge of the page: the first opaque background from the topmost element up.
      const edges = () => page.evaluate(() => {
        const shown = (x, y) => {
          for (let el = document.elementFromPoint(x, y); el; el = el.parentElement) {
            const colour = getComputedStyle(el).backgroundColor;
            if (!/, 0\)$/.test(colour)) return colour;
          }
          return 'none';
        };
        const points = () => [[2, 2], [innerWidth - 3, 2], [2, innerHeight - 3], [innerWidth - 3, innerHeight - 3]].map(([x, y]) => shown(x, y));
        scrollTo(0, 0);
        const top = points();
        scrollTo(0, document.documentElement.scrollHeight);
        return [...new Set([...top, ...points(), getComputedStyle(document.querySelector('[data-legacy-room-root]')).backgroundColor])];
      });
      // The page colour fades in.
      await expect.poll(async () => (await edges()).length, { message: 'colours at the edges of the page' }).toBe(1);
      const spare = await block.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return { scroll: document.documentElement.scrollHeight - innerHeight, room: innerHeight - box.height };
      });
      if (spare.room > 64) expect(spare.scroll).toBeLessThanOrEqual(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    });
  }
}

for (const [where, room] of [['the player used today', false], ['the new room', true]]) for (const [width, type] of [[1280, 'full'], [390, 'mini']]) {
  test(`Listening, ${where}, ${width}px: the buttons before the test are at least 44px tall`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openListening(page, room, type);
    // Only a full test has the sound check.
    for (const name of [...(type === 'full' ? ['Play sample'] : []), '← Back', 'Start test']) {
      const control = page.locator('.ft-prestart').getByRole(name === '← Back' ? 'link' : 'button', { name, exact: true });
      expect((await control.boundingBox()).height, name).toBeGreaterThanOrEqual(44);
    }
  });
}
