// D-713 (item 603): when an answer is not saved, the line that says so and its Retry button can be read and tapped,
// next to everything else the bar can hold. Measured on the built app: colours as painted, not as written.
const { test, expect } = require('@playwright/test');
const { cors, installReadingHarness } = require('./reading-native-harness');
const bundle = require('../fixtures/reading-b13t2-staging-player.json');

const ATTEMPT = '27a00000-0000-4000-8000-000000000003';
const ROOM_API = 'https://reading-room.fixture.invalid';

async function openUnsaved(page, { width, height }) {
  await page.setViewportSize({ width, height });
  await page.route('http://localhost:3211/js/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase: ROOM_API, examRoomSurfaces: ['reading'] })});`,
  }));
  await installReadingHarness(page, {
    apiBase: ROOM_API,
    bundle,
    route: `/reading/exam/session?test_id=${bundle.test_id}`,
    handleApi: async ({ route, request, url }) => {
      if (url.pathname === `/api/reading/test/${bundle.test_id}/boot`) {
        await route.fulfill({ headers: cors, json: { test: bundle, in_progress: { attempt_id: ATTEMPT, started_at: new Date(Date.now() - 3600_000 + 290_000).toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] } } });
        return true;
      }
      if (request.method() === 'PATCH' && url.pathname.endsWith('/answers')) {
        await route.fulfill({ status: 422, json: { detail: 'fixture' }, headers: cors });
        return true;
      }
      return false;
    },
  });
  await page.getByRole('button', { name: 'Continue' }).click();
  if (width < 900) await page.getByRole('tab', { name: 'Questions' }).click();
  const field = page.locator('[data-exam-room] section input').first();
  await field.waitFor();
  if (await field.getAttribute('type') === 'radio') await field.check({ force: true });
  else await field.fill('cinnamon');
}

// Contrast of the element's text against the first solid background behind it.
const contrast = (locator) => locator.evaluate((node) => {
  const rgb = (value) => value.match(/[\d.]+/g).map(Number);
  const light = ([r, g, b]) => [r, g, b].map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  let back = node;
  while (back.parentElement && (rgb(getComputedStyle(back).backgroundColor)[3] ?? 1) === 0) back = back.parentElement;
  const pair = [light(rgb(getComputedStyle(node).color)), light(rgb(getComputedStyle(back).backgroundColor))].sort((a, b) => b - a);
  return (pair[0] + 0.05) / (pair[1] + 0.05);
});

const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

for (const [width, height, theme] of [[320, 640, 'light'], [390, 844, 'dark'], [768, 1024, 'light'], [844, 390, 'light'], [844, 390, 'dark'], [1280, 720, 'dark']]) {
  test(`${width}x${height} ${theme}: "Not saved" and Retry are readable and nothing leaves the screen`, async ({ page, context }) => {
    await page.addInitScript((value) => localStorage.setItem('av-theme', value), theme);
    await openUnsaved(page, { width, height });
    const line = page.getByText('Not saved.', { exact: true });
    const retry = line.locator('xpath=..').getByRole('button', { name: 'Retry' });
    await expect(retry).toBeInViewport({ ratio: 1 });
    await expect(line).toBeInViewport({ ratio: 1 });
    // 7, not 4.5: on a phone the quiet "Saving…" is a readable grey, and this line must stand out from it.
    expect(await contrast(line)).toBeGreaterThanOrEqual(7);
    expect(await contrast(retry)).toBeGreaterThanOrEqual(7);
    // The whole 44px target takes the tap: its corners are its own.
    const target = await retry.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const own = [[2, 2], [box.width - 2, 2], [2, box.height - 2], [box.width - 2, box.height - 2]]
        .every(([x, y]) => node.contains(document.elementFromPoint(box.left + x, box.top + y)));
      return { width: box.width, height: box.height, own };
    });
    expect(target).toEqual({ width: expect.any(Number), height: 44, own: true });
    expect(target.width).toBeGreaterThanOrEqual(44);
    await expect(page.locator('header').getByRole('timer')).toBeInViewport({ ratio: 1 });
    if (width >= 768) await expect(page.locator('header').getByText('Under 5 minutes')).toBeInViewport({ ratio: 1 });
    // D-726: next to Submit the learner is told what to do, and both fit in the bottom bar.
    await expect(page.getByText('Answers not saved. Press Retry.', { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: /^Submit/ })).toBeInViewport({ ratio: 1 });
    expect(await sideways(page)).toBe(0);
    // Disconnected as well, the fullest the bar gets.
    await context.setOffline(true);
    await expect(page.locator('header').getByText('Offline')).toBeInViewport({ ratio: 1 });
    await expect(line).toBeInViewport({ ratio: 1 });
    await expect(page.locator('header').getByRole('timer')).toBeInViewport({ ratio: 1 });
    expect(await sideways(page)).toBe(0);
  });
}
