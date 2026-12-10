// EXAMROOM-0066 / EXAMREAD-0067 (H101 b): in the Reading exam room (flag `reading` on) a heading scrolled to the top of the
// window (`scrollIntoView({ block: 'start' })`, an anchor, the review jump) must land BELOW the sticky top bar, not under the
// exit button or the bar. H74 measured 17–22 covered headings per run on B13-T2 at 360, 390 and 1280.
// The room flag is turned on for the page itself (runtime-config), so this runs in the default suite.
const { test, expect } = require('@playwright/test');
const { cors, installReadingHarness } = require('./reading-native-harness');
const bundle = require('../fixtures/reading-b13t2-staging-player.json');

const ATTEMPT = '27a00000-0000-4000-8000-000000000001';
const ROOM_API = 'https://reading-room.fixture.invalid';

// H115: the same must hold at the other end — a heading scrolled to the bottom of the window (block:'end') must not
// stop under the bottom strip (question navigator / compact bar).
for (const [width, block] of [[360, 'start'], [390, 'start'], [1280, 'start'], [360, 'end'], [390, 'end'], [1280, 'end']]) {
  test(`room headings stay clear of the bars after a block:${block} scroll at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 640 ? 780 : 800 });
    await page.route('http://localhost:3211/js/runtime-config.js', (route) => route.fulfill({
      contentType: 'application/javascript',
      body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase: ROOM_API, examRoomSurfaces: ['reading'] })});`,
    }));
    await installReadingHarness(page, {
      apiBase: ROOM_API,
      bundle,
      route: `/reading/exam/session?test_id=${bundle.test_id}`,
      handleApi: async ({ route, url }) => {
        if (url.pathname === `/api/reading/test/${bundle.test_id}/boot`) {
          await route.fulfill({ headers: cors, json: { test: bundle, in_progress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] } } });
          return true;
        }
        return false;
      },
    });
    await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('[data-exam-room]').first()).toBeVisible();
    const measure = () => page.evaluate(async (block) => {
      const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const covered = [];
      let measured = 0;
      for (const el of document.querySelectorAll('main :is(h1, h2, h3, h4, th, .exam-questions__part-heading, .exam-questions__group-title, .exam-questions__instructions)')) {
        if (!el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') continue;
        el.scrollIntoView({ block, inline: 'nearest' });
        await frame();
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        measured += 1;
        // Sample the heading's edge that faces the bar: any overlap, however thin, covers it.
        const y = block === 'end' ? Math.min(r.bottom, innerHeight) - 1 : Math.max(r.top, 0) + 1;
        for (const x of [r.left + Math.min(6, r.width / 2), r.left + r.width / 2]) {
          const hit = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight ? document.elementFromPoint(x, y) : null;
          if (!hit || (!el.contains(hit) && !hit.contains(el))) {
            covered.push({ heading: el.textContent.trim().slice(0, 50), by: hit ? `${hit.tagName}.${hit.className}` : 'off-screen' });
            break;
          }
        }
      }
      return { measured, covered };
    }, block);
    const report = { measured: 0, covered: [] };
    const merge = (part) => { report.measured += part.measured; report.covered.push(...part.covered); };
    merge(await measure());
    // Under 900px the passage and the questions are tabs; the other tab is measured once it is shown.
    const questionsTab = page.getByRole('tab', { name: 'Questions' });
    if (await questionsTab.count()) {
      await questionsTab.click();
      merge(await measure());
    }
    expect(report.measured).toBeGreaterThan(2);  // a selector that matches nothing must not pass
    expect(report.covered).toEqual([]);
  });
}
