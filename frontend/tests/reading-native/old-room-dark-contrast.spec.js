// Mục 604 (EXAM-ROOM-STATE-CONTRAST-1, P3): in the Listening and Reading rooms learners use today, the Part labels, the
// "have not finished saving" line, the audio error and the last-five-minutes clock stay readable when the app is dark.
// The ratio comes from the colours the browser resolved, not from the stylesheet text.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness, resumeTest } = require('./reading-native-harness');

const AA = 4.5;
const THEMES = [
  ['light', { colorScheme: 'light', saved: 'light' }],
  ['dark', { colorScheme: 'light', saved: 'dark' }],
  ['dark from the system, nothing chosen', { colorScheme: 'dark', saved: null }],
];

const paper = {
  id: 'LS-UI', test_id: 'LS-UI', title: 'Practice', test_type: 'practice', audio_url: 'https://audio.fixture/recording.wav',
  sections: [1, 2].map((part) => ({ section_num: part, exercises: [{ id: `ex-${part}`, exercise_type: 'dictation', payload: {
    template_kind: 'form_completion', instruction: 'Write ONE WORD for each answer.',
    questions: [1, 2].map((i) => ({ q_num: (part - 1) * 2 + i, prompt: 'Collection ____' })),
    template: { heading: 'Collection', rows: [1, 2].map((i) => ({ label: `Detail ${i}`, q_num: (part - 1) * 2 + i })) },
  } }] })),
};

async function useTheme(page, { colorScheme, saved }) {
  await page.emulateMedia({ colorScheme });
  await page.addInitScript((value) => { if (value) localStorage.setItem('av-theme', value); }, saved);
}

/** Text colour over the first opaque background above it. */
function contrast(locator) {
  return locator.evaluate((el) => {
    const parse = (value) => {
      const nums = (value.match(/[\d.]+/g) || []).map(Number);
      return value.startsWith('color(srgb') ? [...nums.slice(0, 3).map((n) => n * 255), nums[3] ?? 1] : [...nums.slice(0, 3), nums[3] ?? 1];
    };
    const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
    const lin = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    const bg = layers.reverse().reduce((under, layer) => over(layer, under), [255, 255, 255]);
    const fg = over(parse(getComputedStyle(el).color), bg);
    const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return { ratio: Number(((hi + 0.05) / (lo + 0.05)).toFixed(2)), fg: fg.map(Math.round), bg: bg.map(Math.round) };
  });
}

async function expectReadable(locator, name) {
  await expect(locator, name).toBeVisible();
  const measured = await contrast(locator);
  expect(measured.ratio, `${name}: ${JSON.stringify(measured)}`).toBeGreaterThanOrEqual(AA);
}

for (const [name, theme] of THEMES) {
  test(`Listening, ${name}: Part labels, the unsaved line and the audio error reach AA`, async ({ page }) => {
    await useTheme(page, theme);
    await page.route('https://audio.fixture/**', (route) => route.abort());
    await installReadingHarness(page, {
      route: '/listening/test/session?id=LS-UI',
      handleApi: async ({ route, url }) => {
        const root = '/api/listening/tests/';
        if (url.pathname === `${root}LS-UI`) { await route.fulfill({ json: paper, headers: cors }); return true; }
        if (url.pathname === `${root}LS-UI/attempts/in-progress`) {
          await route.fulfill({ json: { attempt: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), renderer_affinity: 'next', answers: [] } }, headers: cors });
          return true;
        }
        // Refused for good: the line under the group shows once a save has failed.
        if (url.pathname.endsWith('/answers')) { await route.fulfill({ status: 422, json: { detail: 'fixture' }, headers: cors }); return true; }
        return false;
      },
    });
    await page.getByRole('button', { name: /resume|continue/i }).first().click();
    await page.locator('.ielts-test-paper input').first().fill('river');
    await expectReadable(page.getByText(/have not finished saving/), 'unsaved line');
    await expectReadable(page.locator('.ft-audio-error'), 'audio error');
    const label = page.getByRole('button', { name: /^Part 1/ });
    await expectReadable(label, 'Part 1 label');
    await expectReadable(label.locator('span').first(), 'Part 1 count');
    await expectReadable(page.getByRole('button', { name: /^Part 2/ }), 'Part 2 label');
  });

  test(`Listening, ${name}: the sound check before the test reaches AA`, async ({ page }) => {
    await useTheme(page, theme);
    await installReadingHarness(page, {
      route: '/listening/test/session?id=LS-UI',
      handleApi: async ({ route, url }) => {
        const root = '/api/listening/tests/LS-UI';
        if (url.pathname === root) { await route.fulfill({ json: { ...paper, test_type: 'full' }, headers: cors }); return true; }
        if (url.pathname === `${root}/attempts/in-progress`) { await route.fulfill({ json: { attempt: null }, headers: cors }); return true; }
        return false;
      },
    });
    await expectReadable(page.getByText(/^Put on your headphones/), 'sound check instructions');
    await expectReadable(page.getByText(/^The sample is not part of the test/), 'sound check note');
  });

  test(`Listening (new room), ${name}: every line on the screen before the test reaches AA`, async ({ page }) => {
    await useTheme(page, theme);
    await installReadingHarness(page, {
      route: '/listening/test/session?id=LS-UI&exam_room=on',
      handleApi: async ({ route, url }) => {
        const root = '/api/listening/tests/LS-UI';
        if (url.pathname === root) { await route.fulfill({ json: { ...paper, title: 'Collection day', test_type: 'full' }, headers: cors }); return true; }
        if (url.pathname === `${root}/attempts/in-progress`) { await route.fulfill({ json: { attempt: null }, headers: cors }); return true; }
        return false;
      },
    });
    const paperSheet = page.locator('[data-exam-room-prestart] .ft-prestart');
    await expectReadable(paperSheet.getByRole('heading', { name: 'Collection day' }), 'test title');
    await expectReadable(paperSheet.locator('.eyebrow'), 'kind of test');
    await expectReadable(paperSheet.getByText(/parts · /), 'number of parts');
    for (const rule of await paperSheet.locator('.ft-rules li').all()) await expectReadable(rule, 'rule');
    await expectReadable(paperSheet.getByRole('heading', { name: 'Sound check' }), 'sound check title');
    await expectReadable(paperSheet.getByText(/^Put on your headphones/), 'sound check instructions');
    await expectReadable(paperSheet.locator('.ft-audio-controls label'), 'volume label');
    for (const control of await paperSheet.locator('.ft-control-btn').all()) await expectReadable(control, `control "${await control.textContent()}"`);
    // A short room must not leave a band of another colour under it.
    // The page colour fades in, so wait for it to settle.
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor === getComputedStyle(document.querySelector('[data-legacy-room-root]')).backgroundColor),
      { message: 'page colour under the room' }).toBe(true);
  });

  for (const room of ['', '&exam_room=on']) test(`Listening${room ? ' (new room)' : ''}, ${name}: the message shown when a test cannot load reaches AA`, async ({ page }) => {
    await useTheme(page, theme);
    await installReadingHarness(page, {
      route: `/listening/test/session?id=LS-UI${room}`,
      handleApi: async ({ route, url }) => {
        if (!url.pathname.startsWith('/api/listening/tests/LS-UI')) return false;
        await route.fulfill({ status: 500, json: { detail: 'fixture' }, headers: cors });
        return true;
      },
    });
    const banner = page.locator('main [role="alert"]');
    await expectReadable(banner.getByText(/^Không tải được/), 'error message');
    await expectReadable(banner.getByRole('link'), 'link back to the tests');
  });

  test(`Reading, ${name}: the clock reaches AA in the last five minutes`, async ({ page }) => {
    await useTheme(page, theme);
    await installReadingHarness(page, {
      inProgress: { attempt_id: ATTEMPT, started_at: new Date(Date.now() - 56 * 60_000).toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] },
    });
    await resumeTest(page);
    const clock = page.locator('.exam-timer[data-state="critical"]');
    await expectReadable(clock, 'clock');
  });
}
