// Staging platform invariants (plan Gate A groundwork):
//   1. the deployed runtime config is the STAGING one,
//   2. ZERO requests to production origins while browsing (B25/§7.1 —
//      the browser-level zero-production-egress assertion),
//   3. the landing stats come from the staging API (staging DB), not
//      production.
// @ts-check
const { test, expect } = require('./fixtures');
const { BYPASS_HEADERS, PRODUCTION_ORIGINS, primeBypassCookie } = require('./helpers');

test.beforeEach(async ({ context, baseURL }) => {
  await primeBypassCookie(context, baseURL);
});

test('runtime config served on staging is the staging config', async ({ request }) => {
  const res = await request.get('/js/runtime-config.js', { headers: BYPASS_HEADERS });
  expect(res.ok()).toBeTruthy();
  const body = await res.text();
  expect(body).toContain('"environment": "staging"');
  expect(body).toContain('ielts-speaking-coach-staging.up.railway.app');
  for (const origin of PRODUCTION_ORIGINS) {
    expect(body, `production origin ${origin} leaked into staging config`).not.toContain(origin);
  }
});

test('zero production egress while loading the landing page', async ({ page }) => {
  /** @type {string[]} */
  const offenders = [];
  page.on('request', (req) => {
    if (PRODUCTION_ORIGINS.some((o) => req.url().includes(o))) offenders.push(req.url());
  });

  await page.goto('/', { waitUntil: 'networkidle' });
  expect(offenders, `requests to PRODUCTION origins from staging: ${offenders.join(', ')}`)
    .toEqual([]);
});

test('runtime-config failure stays fail-closed on staging', async ({ page }) => {
  /** @type {string[]} */
  const offenders = [];
  page.on('request', (req) => {
    if (PRODUCTION_ORIGINS.some((origin) => req.url().includes(origin))) {
      offenders.push(req.url());
    }
  });
  await page.route('**/js/runtime-config.js', (route) => route.abort('failed'));

  await page.goto('/', { waitUntil: 'networkidle' });
  expect(offenders, `runtime-config fallback reached production: ${offenders.join(', ')}`)
    .toEqual([]);
});

// PUBLICSITE-0059 FR-001: the home page no longer shows live site counters, so it
// makes no `/api/public-stats` call at all (the old landing did). What must hold
// on the staging deploy: the new home renders its hero, and the browser never
// reaches production or a stats endpoint from it.
test('home renders the public home page and calls no stats endpoint', async ({ page }) => {
  const requested = [];
  page.on('request', (req) => requested.push(req.url()));
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Đăng nhập', exact: true }).first()).toBeVisible();
  expect(requested.filter((url) => url.includes('/api/public-stats'))).toEqual([]);
});

test('login page renders its chrome', async ({ page }) => {
  await page.goto('/login');
  await expect(page.locator('body')).toContainText(/averlearning|Đăng nhập|Google/i);
});
