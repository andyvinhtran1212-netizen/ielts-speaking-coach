// Permanent staging smoke device matrix. This bounded browser journey is
// intentionally repeated on Chromium desktop, WebKit desktop and WebKit with
// an iPhone viewport. WebKit emulation is NOT real Safari/iOS evidence; the
// synthetic compatibility coverage, not real Safari/iOS certification.
// @ts-check
const { test, expect } = require('./fixtures');
const { PRODUCTION_ORIGINS, primeBypassCookie, gotoWithTlsRetry, expectPublicLibraryChrome } = require('./helpers');
const { automated_projects: automatedProjects } = require('../../tooling/staging-device-matrix.json');

const MATRIX_PROJECTS = new Set(
  automatedProjects
    .filter((project) => project.scope === 'device-matrix-spec')
    .map((project) => project.project),
);
/** @type {WeakMap<import('@playwright/test').Page, string[]>} */
const productionRequestsByPage = new WeakMap();

test.beforeEach(async ({ context, baseURL, page }, testInfo) => {
  expect(MATRIX_PROJECTS.has(testInfo.project.name)).toBe(true);
  const productionRequests = [];
  productionRequestsByPage.set(page, productionRequests);
  page.on('request', (request) => {
    if (PRODUCTION_ORIGINS.some((origin) => request.url().includes(origin))) {
      productionRequests.push(request.url());
    }
  });
  await primeBypassCookie(context, baseURL);
});

test.afterEach(async ({ page }) => {
  const productionRequests = productionRequestsByPage.get(page) || [];
  expect(
    productionRequests,
    `production egress during matrix test: ${productionRequests.join(', ')}`,
  ).toEqual([]);
});

// U-03: `/next-probe` is a 404 on staging now, so the Next endpoints of the
// seam are the always-public native `/login` page.
test('Next → redirected legacy alias → Next seam keeps origin storage and never calls production', async ({ page }) => {
  await gotoWithTlsRetry(page, '/login');
  await expect(page.getByRole('heading', { level: 1, name: 'Đăng nhập' })).toBeVisible();
  await page.evaluate(() => localStorage.setItem('av-theme', 'dark'));

  await page.evaluate(() => {
    window.location.assign('/grammar.html?from=staging-matrix#main');
  });
  await page.waitForURL('**/grammar?from=staging-matrix#main');
  // G06-T14 (b) (#2515) replaced the old hero, and its "IELTS Grammar Reference"
  // badge, with the Wiki home index; its heading is the stable marker now.
  await expect(page.locator('h1')).toHaveText('Grammar Wiki');
  await expectPublicLibraryChrome(page, expect);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  await page.evaluate(() => window.location.assign('/login'));
  await page.waitForURL('**/login');
  await expect(page.getByRole('heading', { level: 1, name: 'Đăng nhập' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('av-theme'))).toBe('dark');
});

test('signed-out private route fails closed and login has no horizontal overflow', async ({ page }) => {
  await gotoWithTlsRetry(page, '/profile');
  await page.waitForURL('**/login*', { timeout: 20_000 });
  await expect(page.locator('body')).toContainText(/averlearning|Đăng nhập|Google/i);

  const layout = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    content: document.documentElement.scrollWidth,
  }));
  expect(layout.content).toBeLessThanOrEqual(layout.viewport + 1);
});
