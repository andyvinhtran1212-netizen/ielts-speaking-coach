// Item 463 (LAZY-LOAD-RETRY-1, D-525): a real chunk that fails to load on the production build.
// The room's files are the ones the page asks for later, so they are not in the served HTML. Their names are hashes,
// which is why the test finds them by that and not by a name pattern.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, installReadingHarness } = require('./reading-native-harness');

const ROOM = '/reading/exam/session?test_id=RD-NATIVE-1&exam_room=on';

test('a room file that fails to load: reload opens the same attempt', async ({ page, request }, testInfo) => {
  const html = await (await request.get(ROOM)).text();
  let blocked = 0;
  const lateScripts = (url) => /\/_next\/static\/chunks\/[^/]+\.js$/.test(url.pathname) && !html.includes(url.pathname.split('/').pop());
  const fail = (route) => { blocked += 1; return route.abort('failed'); };
  await page.route(lateScripts, fail);

  const { calls } = await installReadingHarness(page, {
    route: ROOM,
    inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] },
  });
  await expect(page.getByRole('heading', { name: 'Chưa tải được trang này' })).toBeVisible();
  expect(blocked).toBeGreaterThan(0);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: testInfo.outputPath(`error-${width}.png`) });
  }

  await page.unroute(lateScripts, fail);
  await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Tải lại trang' }).click()]);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.locator('[data-exam-room]')).toBeVisible();
  await expect(page.locator('#q-1')).toBeAttached();
  expect(page.url()).toContain(ROOM);
  // Same attempt: it is resumed, and nothing ever asked the server for a new one.
  expect(calls.some((call) => call.path === `/api/reading/test/attempts/${ATTEMPT}/renderer-affinity`)).toBe(true);
  expect(calls.filter((call) => call.method === 'POST' && call.path.endsWith('/attempts'))).toEqual([]);
});
