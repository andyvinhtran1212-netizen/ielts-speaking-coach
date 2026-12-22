// Browser-backed contract for SkillProgramV2 (/listening/ielts/80-days):
// verifies real compiled av2 CSS tokens & responsive @media cascade at
// mobile (375px) and desktop (1280px) across light/dark themes, primary button
// contrast tokens, .av2-root shell containment, single-flight /auth/me, and
// stage filter URL round-trip without JSDOM CSS hacks. Also: the way there from
// Luyện tập for a learner with no work yet (390px and 1280px).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://localhost:3011';
const LOCAL_BACKEND = 'http://localhost:8000';
const NATIVE_FIXTURE_BACKEND = 'http://127.0.0.1:3999';
const PRODUCTION_BACKEND = 'https://ielts-speaking-coach-production.up.railway.app';
const ALLOWED_API_ORIGINS = new Set(
  [LOCAL_BACKEND, NATIVE_FIXTURE_BACKEND, PRODUCTION_BACKEND, process.env.AVER_API_BASE]
    .filter(Boolean)
    .map((origin) => {
      try { return new URL(origin).origin; } catch { return ''; }
    })
    .filter(Boolean),
);
const USER_ID = '00000000-0000-0000-0000-000000000801';

const supabaseStub = `
window.__AVER_SUPABASE_CLIENT__ = { auth: {
  getSession: async function () {
    return { data: { session: { access_token: 'skill-program-v2-fixture', user: { id: '${USER_ID}', email: 'skill-program@example.test', user_metadata: { display_name: 'Minh Anh' } } } }, error: null };
  },
  onAuthStateChange: function () { return { data: { subscription: { unsubscribe: function () {} } } }; },
  signOut: async function () { return { error: null }; }
} };`;

const EXPECTED_COLORS = {
  light: {
    accent: 'rgb(26, 53, 97)',
    onAccent: 'rgb(255, 255, 255)',
  },
  dark: {
    accent: 'rgb(163, 184, 223)',
    onAccent: 'rgb(28, 26, 22)',
  },
};

function make80DaysPayload() {
  const days = [];
  for (let d = 1; d <= 80; d += 1) {
    const group = d <= 50 ? 'short_practice' : d <= 60 ? 'teaching' : d <= 70 ? 'vocabulary' : 'mock';
    days.push({
      day: d,
      lesson_id: `lesson-${d}`,
      title: d === 54 ? 'Student services building' : d === 38 ? 'Lost property office' : `Day ${d} lesson`,
      group,
      form_count: group === 'vocabulary' ? 0 : 2,
      completed_form_count: d <= 53 && d !== 38 ? 2 : d === 38 ? 1 : 0,
      in_progress_form_count: d === 54 ? 1 : 0,
      source_position_count: 10,
      source_only_count: 0,
      href: `/listening/ielts/80-days/${d}`,
    });
  }
  return {
    groups: [
      { id: 'short_practice', title: 'Short', days: days.filter((x) => x.group === 'short_practice') },
      { id: 'teaching', title: 'Skill', days: days.filter((x) => x.group === 'teaching') },
      { id: 'vocabulary', title: 'Vocab', days: days.filter((x) => x.group === 'vocabulary') },
      { id: 'mock', title: 'Mock', days: days.filter((x) => x.group === 'mock') },
    ],
    partial_data: false,
  };
}

const LISTENING_AREAS = [
  ['Luyện nghe theo bài học', '/listening/general'],
  ['Kho bài nghe và chép chính tả', '/listening/browse'],
  ['IELTS theo dạng và chương trình 80 ngày', '/listening/ielts'],
];
const area = (group, [label, href]) => ({ group, label, count: null, done: null, href });
const NEW_LEARNER_API = {
  '/auth/check-active': { is_active: true },
  '/auth/me': {
    id: USER_ID, email: 'skill-program@example.test', display_name: 'Minh Anh', avatar_url: null,
    role: 'student', is_active: true, onboarding_completed: true, target_band: null, exam_date: null,
    self_level: null, preferred_topics: [], permissions: [], vocab_bank_enabled: false, d1_enabled: false,
    d3_enabled: false, flashcard_enabled: false, vocab_curated_enabled: false, learner_v2_enabled: true,
  },
  '/api/student/skill-hub': {
    skill: 'listening', credits: null, resume: [], suggestions: [], starter: null,
    catalog: [
      { group: 'full', label: 'Full test', count: 8, done: null, href: '/listening/tests' },
      { group: 'mini', label: 'Mini test', count: 3, done: null, href: '/listening/mini-test' },
      area('lessons', LISTENING_AREAS[0]), area('ielts', LISTENING_AREAS[2]), area('browse', LISTENING_AREAS[1]),
    ],
    catalog_href: '/listening/tests', history: [], history_href: '/listening/analytics',
    access: { blocked: false }, degraded: [],
  },
  '/api/listening/overview': {
    tests: { practice: 4, drill: 9, mini: 3, full: 8 }, programmes: [{ id: 'ielts-80-days-listening' }],
  },
  '/api/listening/source-collections/80-days': make80DaysPayload(),
};

async function launch() {
  try {
    return await chromium.launch();
  } catch (error) {
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (process.platform !== 'darwin' || !existsSync(chrome)) throw error;
    return chromium.launch({ executablePath: chrome });
  }
}

const browser = await launch();
try {
  const payload = make80DaysPayload();

  for (const theme of ['light', 'dark']) {
    for (const width of [375, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      await context.addInitScript({ content: supabaseStub });
      await context.addInitScript((selectedTheme) => {
        localStorage.setItem('av-theme', selectedTheme);
      }, theme);

      let authMeRequests = 0;
      const pageErrors = [];
      const consoleErrors = [];
      const failedRequests = [];
      const seenUrls = [];

      await context.route('**/*', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        seenUrls.push(`${request.method()} ${url.origin}${url.pathname}`);

        if (url.origin === BASE) {
          return route.continue();
        }

        if (/fonts\.(googleapis|gstatic)\.com/.test(url.hostname)) {
          return route.abort();
        }

        if (!ALLOWED_API_ORIGINS.has(url.origin)) {
          return route.abort();
        }

        const headers = {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET,POST,OPTIONS',
          'access-control-allow-headers': 'authorization,content-type,x-request-id',
        };
        if (request.method() === 'OPTIONS') {
          return route.fulfill({ status: 204, headers, body: '' });
        }

        if (url.pathname === '/auth/check-active') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers,
            body: JSON.stringify({ is_active: true }),
          });
        }

        if (url.pathname === '/auth/me') {
          authMeRequests += 1;
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers,
            body: JSON.stringify({
              id: USER_ID,
              email: 'skill-program@example.test',
              display_name: 'Minh Anh',
              avatar_url: null,
              role: 'student',
              is_active: true,
              onboarding_completed: true,
              target_band: 7.5,
              exam_date: null,
              self_level: 'intermediate',
              preferred_topics: [],
              permissions: [],
              vocab_bank_enabled: false,
              d1_enabled: false,
              d3_enabled: false,
              flashcard_enabled: false,
              vocab_curated_enabled: false,
              learner_v2_enabled: true,
            }),
          });
        }

        if (url.pathname === '/api/listening/source-collections/80-days') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers,
            body: JSON.stringify(payload),
          });
        }

        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers,
          body: '{}',
        });
      });

      const page = await context.newPage();
      page.on('pageerror', (err) => pageErrors.push(String(err)));
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      // Item 421: a request the page itself cancels (net::ERR_ABORTED, e.g. an
      // AbortController on re-render) is not a network failure, but only when
      // the same path later answers 200 or the request was a navigation.
      // Anything else (ERR_FAILED, other errors, an abort never followed by a
      // 200) still fails the run; 4xx/5xx fail via the Day 54 card and the 200
      // count below.
      let eventNo = 0;
      const okResponses = [];   // { path, at }
      const abortedRequests = [];   // { url, path, at, navigation }
      page.on('response', (res) => {
        if (res.status() === 200) okResponses.push({ path: new URL(res.url()).pathname, at: ++eventNo });
      });
      page.on('requestfailed', (req) => {
        if (/fonts\.(googleapis|gstatic)\.com/.test(req.url())) return;
        const errorText = req.failure()?.errorText;
        if (errorText === 'net::ERR_ABORTED') {
          abortedRequests.push({
            url: req.url(),
            path: new URL(req.url()).pathname,
            at: ++eventNo,
            navigation: req.isNavigationRequest() || req.resourceType() === 'document',
          });
          return;
        }
        failedRequests.push(`${req.url()}: ${errorText}`);
      });

      await page.goto(`${BASE}/listening/ielts/80-days`, { waitUntil: 'domcontentloaded' });
      const day54Card = page.locator('a[data-status="today"]', { hasText: 'Day 54' });
      try {
        await day54Card.waitFor({ timeout: 12000 });
      } catch (err) {
        console.error('URL:', page.url());
        console.error('BODY:', (await page.locator('body').innerText()).slice(0, 1200));
        console.error('SEEN:', seenUrls.filter((u) => !u.includes('/_next/')));
        console.error('ERRORS:', pageErrors);
        console.error('CONSOLE_ERRORS:', consoleErrors);
        console.error('FAILED:', failedRequests);
        throw err;
      }

      const unresolvedAborts = abortedRequests.filter((a) => !a.navigation
        && !okResponses.some((r) => r.path === a.path && r.at > a.at));
      const unresolvedApiAborts = unresolvedAborts.filter((a) => a.path.startsWith('/api/'));
      if (unresolvedAborts.length) console.error('ABORTED without a later 200:', unresolvedAborts.map((a) => a.url));
      for (const a of unresolvedAborts) {
        if (!a.path.startsWith('/api/')) failedRequests.push(`${a.url}: net::ERR_ABORTED (no later 200)`);
      }
      assert.equal(unresolvedApiAborts.length, 0,
        `${theme}/${width} /api/ requests aborted without a later 200: ${unresolvedApiAborts.map((a) => a.url).join('; ')}`);
      assert.ok(okResponses.some((r) => r.path === '/api/listening/source-collections/80-days'),
        `${theme}/${width} expected at least one 200 from /api/listening/source-collections/80-days`);
      assert.equal(pageErrors.length, 0, `${theme}/${width} pageErrors: ${pageErrors.join('; ')}`);
      assert.equal(failedRequests.length, 0, `${theme}/${width} failedRequests: ${failedRequests.join('; ')}`);
      assert.equal(authMeRequests, 1, `${theme}/${width} expected single /auth/me call, got ${authMeRequests}`);
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme, `${theme}/${width} data-theme`);
      assert.equal(await page.locator('aver-chrome').count(), 0, `${theme}/${width} no legacy aver-chrome`);

      const shellStats = await page.evaluate(() => {
        const root = document.querySelector('.av2-root');
        const header = document.querySelector('header');
        const nav = document.querySelector('nav');
        return {
          hasRoot: Boolean(root),
          headerInside: Boolean(root && header && root.contains(header)),
          navInside: Boolean(root && nav && root.contains(nav)),
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      });
      assert.equal(shellStats.hasRoot, true, `${theme}/${width} .av2-root present`);
      assert.equal(shellStats.headerInside, true, `${theme}/${width} <header> inside .av2-root`);
      assert.equal(shellStats.navInside, true, `${theme}/${width} <nav> inside .av2-root`);
      assert.equal(shellStats.overflow, false, `${theme}/${width} no horizontal overflow`);

      const expected = EXPECTED_COLORS[theme];
      const ctaStyles = await page.locator('a', { hasText: 'Làm tiếp Day 54' }).evaluate((el) => {
        const cs = getComputedStyle(el);
        return { color: cs.color, backgroundColor: cs.backgroundColor };
      });
      assert.equal(ctaStyles.color, expected.onAccent, `${theme}/${width} primaryBtn foreground`);
      assert.equal(ctaStyles.backgroundColor, expected.accent, `${theme}/${width} primaryBtn background`);

      const cardStyles = await day54Card.evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          flexDirection: cs.flexDirection,
          borderTopWidth: cs.borderTopWidth,
          borderTopStyle: cs.borderTopStyle,
          borderTopColor: cs.borderTopColor,
          borderLeftWidth: cs.borderLeftWidth,
          borderLeftStyle: cs.borderLeftStyle,
          borderLeftColor: cs.borderLeftColor,
        };
      });

      if (width <= 760) {
        assert.equal(cardStyles.flexDirection, 'row', `${theme}/${width} mobile dayCard flexDirection`);
        assert.equal(cardStyles.borderTopWidth, '0px', `${theme}/${width} mobile dayCard borderTopWidth`);
        assert.equal(cardStyles.borderLeftWidth, '4px', `${theme}/${width} mobile dayCard borderLeftWidth`);
        assert.equal(cardStyles.borderLeftStyle, 'solid', `${theme}/${width} mobile dayCard borderLeftStyle`);
        assert.equal(cardStyles.borderLeftColor, expected.accent, `${theme}/${width} mobile dayCard borderLeftColor`);
      } else {
        assert.equal(cardStyles.flexDirection, 'column', `${theme}/${width} desktop dayCard flexDirection`);
        assert.equal(cardStyles.borderTopWidth, '4px', `${theme}/${width} desktop dayCard borderTopWidth`);
        assert.equal(cardStyles.borderTopStyle, 'solid', `${theme}/${width} desktop dayCard borderTopStyle`);
        assert.equal(cardStyles.borderTopColor, expected.accent, `${theme}/${width} desktop dayCard borderTopColor`);

        const vocabTab = page.getByRole('button', { name: 'Từ vựng' });
        await vocabTab.click();
        assert.equal(await vocabTab.getAttribute('aria-pressed'), 'true', `${theme}/${width} vocab stage pressed`);
        assert.match(page.url(), /\?group=vocabulary/, `${theme}/${width} URL synced to ?group=vocabulary`);
        await page.locator('a[aria-label*="Day 61"]').waitFor({ timeout: 5000 });
        assert.equal(await day54Card.count(), 0, `${theme}/${width} Day 54 filtered out under Từ vựng`);
      }

      console.log(`PASS skill-program-v2 ${theme} ${width}px`);
      await context.close();
    }
  }

  // LEARNER-V2-LOST-ENTRIES-1: a learner who has done no work reaches the
  // lessons, the drill store and the 80-day programme by clicking from Luyện tập.
  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    await context.addInitScript({ content: supabaseStub });
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin === BASE) return route.continue();
      if (!ALLOWED_API_ORIGINS.has(url.origin)) return route.abort();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET,POST,OPTIONS',
          'access-control-allow-headers': 'authorization,content-type,x-request-id',
        },
        body: JSON.stringify(NEW_LEARNER_API[url.pathname] ?? {}),
      });
    });
    const page = await context.newPage();
    for (const [label, path] of LISTENING_AREAS) {
      await page.goto(`${BASE}/practice`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('region', { name: 'Kỹ năng', exact: true }).getByRole('link', { name: 'Listening' }).click();
      const store = page.getByRole('region', { name: 'Kho bài luyện' });
      await store.waitFor({ timeout: 12000 });
      assert.equal(await page.getByRole('region', { name: 'Làm tiếp' }).count(), 0, `${width} new learner has nothing to resume`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, `${width} hub overflow`);
      await store.getByRole('link', { name: label }).click();
      await page.waitForURL(`${BASE}${path}`, { timeout: 12000 });
      await page.getByRole('heading', { level: 1 }).first().waitFor({ timeout: 12000 });
    }
    // The last area is /listening/ielts, which leads on to the programme.
    await page.getByRole('region', { name: 'Bộ luyện 80 ngày' }).getByRole('link').click();
    await page.waitForURL(`${BASE}/listening/ielts/80-days`, { timeout: 12000 });
    await page.locator('a[data-status="today"]', { hasText: 'Day 54' }).waitFor({ timeout: 12000 });
    console.log(`PASS new learner reaches the Listening areas ${width}px`);
    await context.close();
  }
} finally {
  await browser.close();
}
