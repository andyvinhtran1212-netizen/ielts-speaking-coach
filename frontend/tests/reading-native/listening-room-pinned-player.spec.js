// D-618 (item 502): in the Listening exam room only the question paper scrolls. The player, the question strip and the
// top bar stay where they are, and the paper keeps enough room on a phone. Measured on the built app.
const { test, expect } = require('@playwright/test');
const { cors, installReadingHarness } = require('./reading-native-harness');

const WAV = (() => {
  const n = 80000;
  const b = Buffer.alloc(44 + n);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(8000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36);
  b.writeUInt32LE(n, 40); b.fill(128, 44);
  return b;
})();
const paper = (testType) => ({
  id: 'LS-UI', test_id: 'LS-UI', title: 'Collection information', test_type: testType, audio_url: 'https://audio.fixture/recording.wav',
  sections: [1, 2, 3, 4].map((part) => ({ section_num: part, exercises: [{ id: `ex-${part}`, exercise_type: 'dictation', payload: {
    template_kind: 'form_completion', instruction: 'Write ONE WORD for each answer.',
    questions: Array.from({ length: 10 }, (_, i) => ({ q_num: (part - 1) * 10 + i + 1, prompt: 'Collection ____' })),
    template: { heading: 'Collection information', rows: Array.from({ length: 10 }, (_, i) => ({ label: `Detail ${i + 1}`, q_num: (part - 1) * 10 + i + 1 })) },
  } }] })),
});

async function open(page, kind, size, embedded = false) {
  await page.setViewportSize({ width: size.width, height: Math.max(size.height, 600) });
  await page.route('https://audio.fixture/**', (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: WAV }));
  await page.addInitScript(() => { HTMLMediaElement.prototype.play = function play() { this.dispatchEvent(new Event('play')); return Promise.resolve(); }; });
  await installReadingHarness(page, {
    route: `/listening/test/session?id=LS-UI&admin_preview=1&exam_room=on${embedded ? '&mock_embed=1' : ''}`,
    handleApi: async ({ route, url }) => {
      if (url.pathname !== '/admin/listening/tests/LS-UI/player-preview') return false;
      await route.fulfill({ json: paper(kind), headers: cors });
      return true;
    },
  });
  const check = page.getByRole('dialog', { name: 'Check your headphones' });
  await expect(page.locator('[data-exam-room]').or(check).first()).toBeVisible();
  if (await check.count()) await check.getByRole('button', { name: /Play/ }).click();
  await expect(page.locator('.ielts-test-paper input').first()).toBeAttached();
  await page.setViewportSize(size);
  // The room chooses its player from the window size, one render later.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

const measure = (page) => page.evaluate(() => {
  const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height }; };
  const player = document.querySelector('.listening-next-player');
  const scroller = document.querySelector('#listening-paper').closest('[tabindex="0"]');
  const hit = (el) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); };
  const strip = [...document.querySelectorAll('[data-embedded-navigator] button, [data-density] button')].filter((el) => el.offsetParent && !el.disabled);
  return {
    header: document.querySelector('header') && box(document.querySelector('header')), player: box(player), work: box(scroller),
    playerReach: [...player.querySelectorAll('button, input, select')].filter((el) => !hit(el)).map((el) => el.outerHTML.slice(0, 100)),
    stripReach: strip.filter((el) => !hit(el)).map((el) => el.outerHTML.slice(0, 100)), strip: strip.length,
    page: [document.documentElement.scrollHeight - innerHeight, document.documentElement.scrollWidth - innerWidth, scroller.scrollWidth - scroller.clientWidth],
  };
});

// [kind, width, height, embedded, least height of the work area]
const CASES = [
  ['full', 1280, 720, false, 450], ['practice', 1280, 720, false, 360],
  ['full', 1280, 620, true, 400], ['practice', 1280, 620, true, 300],
  ['full', 390, 844, false, 300], ['practice', 390, 844, false, 300],
  ['full', 390, 664, false, 220], ['practice', 390, 664, false, 220],
  ['full', 360, 640, false, 220], ['practice', 360, 640, false, 220],
  ['full', 844, 390, false, 215], ['practice', 844, 390, false, 215],
];

for (const [kind, width, height, embedded, least] of CASES) {
  test(`${kind} ${width}x${height}${embedded ? ' embedded' : ''}: only the paper scrolls, and it keeps ${least}px`, async ({ page }) => {
    await open(page, kind, { width, height }, embedded);
    const first = await measure(page);
    if (process.env.SHOW) console.log(kind, width, height, embedded, JSON.stringify(first));
    expect(first.page.every((extra) => extra <= 0), JSON.stringify(first.page)).toBe(true);
    expect(first.playerReach).toEqual([]);
    expect(first.strip).toBeGreaterThan(0);
    expect(first.work.height).toBeGreaterThanOrEqual(least);
    // A practice recording may play at the learner's remembered speed, so its button is in every window size.
    const speed = page.getByRole('button', { name: /^Speed / });
    await expect(speed).toHaveCount(kind === 'practice' ? 1 : 0);
    if (kind === 'practice') {
      const box = await speed.boundingBox();
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      expect((await page.getByRole('slider', { name: 'Volume' }).boundingBox()).width).toBeGreaterThanOrEqual(60);
    }

    // To the last question of the Part: nothing but the paper has moved.
    await page.locator('#listening-paper input').last().evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const last = await measure(page);
    expect(last.player).toEqual(first.player);
    expect(last.playerReach).toEqual([]);
    expect(last.stripReach).toEqual([]);
    expect(last.page[0]).toBeLessThanOrEqual(0);

    // A focused answer box is never behind a bar.
    for (const index of [9, 0]) {
      const input = page.locator('#listening-paper input').nth(index);
      await input.focus();
      const at = await input.boundingBox(); const now = await measure(page);
      expect(at.y).toBeGreaterThanOrEqual(now.work.top - 1);
      expect(at.y + at.height).toBeLessThanOrEqual(now.work.bottom + 1);
    }
  });
}

test('the strip brings a question into the paper; another Part starts at its top; the recording is one element throughout', async ({ page }) => {
  await open(page, 'practice', { width: 1280, height: 620 });
  await page.evaluate(() => { window.__recording = document.querySelector('audio'); });
  const same = () => page.evaluate(() => document.querySelectorAll('audio').length === 1 && document.querySelector('audio') === window.__recording);
  await page.locator('[data-q="9"]').click();
  await expect.poll(async () => { const at = await page.locator('#q-9').boundingBox(); const { work } = await measure(page); return at.y >= work.top && at.y + at.height <= work.bottom; }).toBe(true);
  await page.getByRole('button', { name: /^Part 3/ }).click();
  await expect(page.locator('#q-21')).toBeInViewport();
  expect(await same()).toBe(true);
  await page.setViewportSize({ width: 390, height: 664 });
  expect(await same()).toBe(true);
  await page.setViewportSize({ width: 844, height: 390 });
  expect(await same()).toBe(true);
});
