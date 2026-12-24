// LEGACY-PLAYER-DARK-CONTRAST-1 / D-1015: the shared <audio-player> in a real
// browser. Its play and speed buttons must stay readable in the dark theme, keep
// their light colours, and follow the accent of the room that hosts them.
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const esbuild = require('esbuild');
const { contrastRatio, parseCssColor } = require('../helpers/wcag-contrast');

const FRONTEND = path.resolve(__dirname, '../..');
const AA_NORMAL_TEXT = 4.5;

async function mountPlayer(page, theme, hostClass = '') {
  // The buttons fade between colours, so they are read with expect.poll.
  await page.goto('/tests/e2e/fixtures/harness.html');
  await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
  await page.addScriptTag({ url: '/js/components/audio-player.js', type: 'module' });
  await page.evaluate(async (className) => {
    await customElements.whenDefined('audio-player');
    const host = document.createElement('div');
    host.className = className;
    host.append(document.createElement('audio-player'));
    document.body.replaceChildren(host);
  }, hostClass);
}

const colours = (locator) => locator.evaluate((element) => {
  const style = getComputedStyle(element);
  return { text: style.color, background: style.backgroundColor };
});

const ratio = async (locator) => {
  const { text, background } = await colours(locator);
  return contrastRatio(text, parseCssColor(background));
};

const play = (page) => page.locator('audio-player .av-btn--primary');
const chosenSpeed = (page) => page.locator('audio-player .av-speed-btn[aria-pressed="true"]');

test.describe('<audio-player> button colours', () => {
  test('dark theme: play, play on hover and the chosen speed reach 4.5:1', async ({ page }) => {
    await mountPlayer(page, 'dark');
    await expect.poll(() => ratio(play(page))).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
    await expect.poll(() => ratio(chosenSpeed(page))).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);

    const resting = (await colours(play(page))).background;
    await play(page).hover();
    await expect.poll(async () => (await colours(play(page))).background).not.toBe(resting);
    await expect.poll(() => ratio(play(page))).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
  });

  test('light theme keeps its colours', async ({ page }) => {
    await mountPlayer(page, 'light');
    const resting = { text: 'rgb(255, 255, 255)', background: 'rgb(15, 118, 110)' };
    await expect.poll(() => colours(play(page))).toEqual(resting);
    await expect.poll(() => colours(chosenSpeed(page))).toEqual(resting);
    await play(page).hover();
    await expect.poll(() => colours(play(page))).toEqual({ ...resting, background: 'rgb(17, 94, 89)' });
  });

  for (const theme of ['light', 'dark']) {
    test(`the new drill room's accent also colours the hovered play button (${theme})`, async ({ page }) => {
      const out = esbuild.buildSync({
        stdin: {
          contents: "import styles from './components/learner/listening-drill/listening-drill-v2.module.css'; module.exports = styles;",
          resolveDir: FRONTEND,
        },
        bundle: true,
        format: 'cjs',
        outdir: path.join(FRONTEND, '.esbuild-out-unused'),
        write: false,
        logLevel: 'silent',
        loader: { '.module.css': 'local-css' },
      });
      const output = (extension) => out.outputFiles.find((file) => file.path.endsWith(extension)).text;
      const styles = { exports: {} };
      new Function('module', output('.js'))(styles);
      const room = (styles.exports.default ?? styles.exports).player;
      expect(room).toBeTruthy();

      await mountPlayer(page, theme, room);
      await page.addStyleTag({ url: '/styles/av2/tokens.css' });
      await page.addStyleTag({ content: output('.css') });
      const accent = await page.evaluate((className) => {
        const probe = document.createElement('i');
        document.querySelector(`.${className}`).append(probe);
        const read = (name) => {
          probe.style.color = `var(${name})`;
          return getComputedStyle(probe).color;
        };
        return { rest: read('--av2-accent'), hover: read('--av2-accent-hover') };
      }, room);
      expect(accent.rest).not.toBe(accent.hover);

      await expect.poll(async () => (await colours(play(page))).background).toBe(accent.rest);
      await play(page).hover();
      await expect.poll(async () => (await colours(play(page))).background).toBe(accent.hover);
      await expect.poll(() => ratio(play(page))).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
    });
  }
});
