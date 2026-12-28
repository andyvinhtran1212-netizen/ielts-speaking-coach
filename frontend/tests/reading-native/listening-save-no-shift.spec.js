// Item 1245 (D-1635): in the Listening room learners use today, a save moves nothing. While one ran, a line under the
// group and a line in the bottom bar pushed the next group 33px down; a learner who went from the last field of a group
// to the first of the next one missed it, and the recording does not play twice.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const form = (first) => ({ id: `ex-${first}`, exercise_type: 'dictation', payload: {
  template_kind: 'form_completion', instruction: 'Write ONE WORD for each answer.',
  questions: [first, first + 1].map((q_num) => ({ q_num, prompt: 'Invented ____' })),
  template: { heading: 'Invented form', rows: [first, first + 1].map((q_num) => ({ label: `Detail ${q_num}`, q_num })) },
} });
const paper = {
  id: 'LS-UI', test_id: 'LS-UI', title: 'Invented practice', test_type: 'practice', audio_url: 'https://audio.fixture/recording.wav',
  sections: [{ section_num: 1, exercises: [form(1), form(3), form(5)] }],
};

// Two seconds of silence.
const silence = () => {
  const data = Buffer.alloc(16000); const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(8000, 24); head.writeUInt32LE(8000, 28);
  head.writeUInt16LE(1, 32); head.writeUInt16LE(8, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data.fill(128)]);
};

async function open(page, { width, height, embedded }) {
  const saves = { hold: false, status: 200, waiting: [] };
  await page.setViewportSize({ width, height });
  await page.route('https://audio.fixture/**', (route) => route.fulfill({ contentType: 'audio/wav', headers: { 'accept-ranges': 'bytes' }, body: silence() }));
  await installReadingHarness(page, {
    examRooms: [],
    route: `/listening/test/session?id=LS-UI${embedded ? '&mock_embed=1' : ''}`,
    handleApi: async ({ route, url }) => {
      const root = '/api/listening/tests/LS-UI';
      if (url.pathname === root) { await route.fulfill({ json: paper, headers: cors }); return true; }
      if (url.pathname === `${root}/attempts/in-progress`) {
        await route.fulfill({ json: { attempt: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), renderer_affinity: 'next', answers: [] } }, headers: cors });
        return true;
      }
      if (!url.pathname.endsWith('/answers')) return false;
      if (saves.hold) await new Promise((resolve) => saves.waiting.push(resolve));
      await route.fulfill({ status: saves.status, json: saves.status === 200 ? { saved: true } : { detail: 'fixture' }, headers: cors });
      return true;
    },
  });
  if (!embedded) await page.getByRole('button', { name: /^(Resume|Continue)/ }).click();
  await page.locator('[name="q-1"], [data-q-num="1"] input').first().waitFor();
  return { release: () => { saves.hold = false; saves.waiting.splice(0).forEach((go) => go()); }, set: (next) => Object.assign(saves, next) };
}

const field = (page, n) => page.locator(`[name="q-${n}"], [data-q-num="${n}"] input`).first();

/** Every field and button of the paper and the bar, and the two panes themselves. */
const layout = (page) => page.evaluate(() => [...document.querySelectorAll('#listening-paper, .listening-next-palette, #listening-paper :is(input, select, button), .listening-next-palette :is(button, label, input)')]
  .filter((node) => !node.closest('.ft-unsaved-note'))
  .map((node) => { const { x, y, width, height } = node.getBoundingClientRect(); return [node.getAttribute('aria-label') || node.name || node.id || node.textContent.trim(), ...[x, y, width, height].map((n) => Math.round(n * 100) / 100)].join(' | '); }));

for (const [width, height, embedded] of [[1280, 800, false], [1280, 800, true], [768, 1024, false], [390, 932, false], [844, 390, false]]) {
  const where = `${width}x${height}${embedded ? ' inside the mock test' : ''}`;

  test(`${where}: the last answer of a group is being saved and the next group takes the tap and the typing`, async ({ page }) => {
    const saves = await open(page, { width, height, embedded });
    await field(page, 2).fill('first');
    await expect(page.getByText(/have not finished saving/)).toHaveCount(0);
    // Both fields on screen; the player keeps the element it is playing.
    await field(page, 2).evaluate((node) => node.scrollIntoView({ block: 'start' }));
    await page.locator('audio').first().evaluate((node) => { window.__audio = node; window.__reloads = 0; for (const name of ['loadstart', 'emptied', 'pause']) node.addEventListener(name, () => { window.__reloads += 1; }); });
    const before = await layout(page);
    const next = await field(page, 3).boundingBox();
    // A phone held sideways shows one group at a time: there the next field is measured, not tapped.
    const tapped = height > 500;

    saves.set({ hold: true });
    await field(page, 2).evaluate((node) => { node.focus({ preventScroll: true }); node.select(); });
    await page.keyboard.type('rope');
    await expect(page.getByRole('status').filter({ hasText: 'Questions 2 have not finished saving.' })).toHaveCount(1);
    await expect(page.locator('.ft-unsaved-note')).toHaveText('Saving 1 answers. Keep this tab open until saving finishes.');
    expect(await layout(page)).toEqual(before);
    if (tapped) {
      await page.mouse.click(next.x + next.width / 2, next.y + next.height / 2);
      await page.keyboard.type('string');
      await expect(field(page, 3)).toHaveValue('string');
    }
    await expect(field(page, 2)).toHaveValue('rope');
    const during = await layout(page);
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${width}${embedded ? 'm' : ''}-saving.png` });

    saves.release();
    await expect(page.locator('.ft-unsaved-note')).toHaveCount(0);
    expect(await layout(page)).toEqual(during);
    expect(await page.locator('audio').first().evaluate((node) => [node === window.__audio, window.__reloads])).toEqual([true, 0]);
  });

  test(`${where}: a save that failed names the question and offers Retry`, async ({ page }) => {
    const saves = await open(page, { width, height, embedded });
    saves.set({ status: 422 });
    await field(page, 2).fill('rope');
    const line = page.getByText('Questions 2 have not finished saving.');
    await expect(line).toHaveClass('listening-next-exercise-save');
    await expect(line).toBeVisible();
    const note = page.locator('.ft-unsaved-note');
    await expect(note).toContainText('1 answers have not been saved to the server.');
    await expect(note).toBeInViewport({ ratio: 1 });
    // All of the message lies inside its slot, clear of the buttons beside it.
    expect(await note.evaluate((node) => { const slot = node.parentElement; return slot.scrollHeight <= slot.clientHeight && slot.scrollWidth <= slot.clientWidth; })).toBe(true);
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${width}${embedded ? 'm' : ''}-failed.png` });
    saves.set({ status: 200 });
    await note.getByRole('button', { name: 'Retry' }).click();
    await expect(note).toHaveCount(0);
    await expect(line).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });
}
