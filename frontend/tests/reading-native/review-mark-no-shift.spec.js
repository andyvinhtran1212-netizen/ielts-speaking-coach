// REVIEW-FLAG-STATUS-SHIFTS-1 (item 1249, D-1641): in the two rooms learners use today, saving a review mark moves nothing. The line about it used to
// stand on its own in the bottom bar: the bar grew by some 60px, the numbers jumped up and the lowest field went under the bar.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const NUMBERS = Array.from({ length: 12 }, (_, i) => i + 1);
const readingBundle = {
  test_id: 'RD-NATIVE-1', title: 'Invented marks fixture', module: 'academic', time_limit_minutes: 60, total_questions: 12,
  passages: [{ id: 'p1', passage_order: 1, title: 'Invented passage', body_markdown: 'Invented text.' }],
  questions: NUMBERS.map((q_num) => ({ q_num, passage_order: 1, question_type: 'short_answer', prompt: `Invented question ${q_num}?` })),
};
const listeningPaper = {
  id: 'LS-UI', test_id: 'LS-UI', title: 'Invented practice', test_type: 'practice', audio_url: 'https://audio.fixture/recording.wav',
  sections: [{ section_num: 1, exercises: [1, 5, 9].map((first) => {
    const own = NUMBERS.slice(first - 1, first + 3);
    return { id: `ex-${first}`, exercise_type: 'dictation', payload: {
      template_kind: 'form_completion', instruction: 'Write ONE WORD for each answer.',
      questions: own.map((q_num) => ({ q_num, prompt: 'Invented ____' })),
      template: { heading: 'Invented form', rows: own.map((q_num) => ({ label: `Detail ${q_num}`, q_num })) },
    } };
  }) }],
};

const ROOMS = {
  Reading: { route: '/reading/exam/session?test_id=RD-NATIVE-1', pane: '#exam-questions', bar: '.exam-palette', slot: '.reading-next-save-slot', answers: '.reading-next-save-banner' },
  Listening: { route: '/listening/test/session?id=LS-UI', pane: '#listening-paper', bar: '.listening-next-palette', slot: '.listening-next-save-slot', answers: '.ft-unsaved-note' },
};

// Two seconds of silence.
const silence = () => {
  const data = Buffer.alloc(16000); const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(8000, 24); head.writeUInt32LE(8000, 28);
  head.writeUInt16LE(1, 32); head.writeUInt16LE(8, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data.fill(128)]);
};

async function open(page, name, { width, height, embedded, marksUnread = false }) {
  const room = ROOMS[name];
  const server = { hold: false, markStatus: 200, answerStatus: 200, marksUnread, waiting: [] };
  await page.setViewportSize({ width, height });
  await page.route('https://audio.fixture/**', (route) => route.fulfill({ contentType: 'audio/wav', headers: { 'accept-ranges': 'bytes' }, body: silence() }));
  await installReadingHarness(page, {
    examRooms: [], bundle: readingBundle, route: `${room.route}${embedded ? '&mock_embed=1' : ''}`,
    inProgress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] },
    handleApi: async ({ route, request, url }) => {
      const reply = async (json, status = 200) => { await route.fulfill({ status, json, headers: cors }); return true; };
      if (url.pathname.endsWith('/review-flags')) {
        const scope = { attempt_id: ATTEMPT, protocol: 'question-cas-v1' };
        const row = (q_num) => ({ q_num, question_id: `question-${q_num}`, flagged: false, revision: 0, updated_at: null });
        if (request.method() === 'GET') return server.marksUnread ? reply({ detail: 'fixture' }, 503) : reply({ ...scope, review_flags: NUMBERS.map(row) });
        if (server.hold) await new Promise((resolve) => server.waiting.push(resolve));
        if (server.markStatus !== 200) return reply({ detail: 'fixture' }, server.markStatus);
        const body = request.postDataJSON();
        return reply({ ...scope, ...row(body.q_num), flagged: body.flagged, revision: body.expected_revision + 1, operation_id: body.operation_id, updated_at: new Date().toISOString(), accepted: true, reason: 'applied' });
      }
      if (url.pathname.endsWith('/answers')) return reply(server.answerStatus === 200 ? { saved: true } : { detail: 'fixture' }, server.answerStatus);
      if (url.pathname === '/api/listening/tests/LS-UI') return reply(listeningPaper);
      if (url.pathname === '/api/listening/tests/LS-UI/attempts/in-progress') return reply({ attempt: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), renderer_affinity: 'next', answers: [] } });
      return false;
    },
  });
  if (!embedded) await page.getByRole('button', { name: /^(Resume|Continue)/ }).click();
  await field(page, name, 1).waitFor();
  return Object.assign(server, { release: () => { server.hold = false; server.waiting.splice(0).forEach((go) => go()); } });
}

const field = (page, name, n) => (name === 'Reading'
  ? page.getByRole('textbox', { name: `Answer ${n}`, exact: true })
  : page.locator(`[name="q-${n}"], [data-q-num="${n}"] input`).first());
const bottomReview = (page, name) => page.locator(ROOMS[name].bar).getByRole('checkbox', { name: 'Review' });
const status = (page, name) => page.locator(ROOMS[name].slot).locator('.exam-review-flag-status');

/** The panes, the bar, and every field and button in them, except what stands in the place for messages and the mark button of a question, whose word changes. */
const layout = (page, name, beside = true) => page.evaluate(({ pane, bar, slot, beside }) => [...document.querySelectorAll(`${pane}, ${bar}, ${slot}, ${pane} :is(input, select, button), ${bar} :is(button, label, input)`)]
  .filter((node) => (node.matches(slot) || !node.closest(slot)) && !node.matches('.exam-q__flag') && (beside || !node.closest('.listening-next-submit-row')))
  .map((node, index) => { const { x, y, width, height } = node.getBoundingClientRect(); return [index, node.name || node.id || (node.matches('button, label') ? node.textContent.trim() : node.className), ...[x, y, width, height].map((n) => Math.round(n * 100) / 100)].join(' | '); }), { ...ROOMS[name], beside });

/** The first sentence of the message lies wholly inside its place, no sentence is cut, and its button can be pressed. */
async function expectInSlot(page, name) {
  expect(await page.locator(ROOMS[name].slot).evaluate((slot) => {
    const box = slot.getBoundingClientRect();
    const text = slot.querySelector('.exam-review-flag-status__text').getBoundingClientRect();
    const inside = (own, outer) => own.top >= outer.top - 0.5 && own.bottom <= outer.bottom + 0.5 && own.left >= outer.left - 0.5 && own.right <= outer.right + 0.5;
    const outside = (own) => own.left >= text.right - 0.5;
    const [first, ...rest] = [...slot.querySelectorAll('.exam-review-flag-status__text > span')].map((node) => node.getBoundingClientRect());
    return inside(slot.querySelector('.exam-review-flag-status button').getBoundingClientRect(), box) && inside(first, box) && inside(first, text) && rest.every((own) => inside(own, text) || outside(own));
  })).toBe(true);
}

for (const name of Object.keys(ROOMS)) {
  for (const [width, height, embedded] of [[1280, 800, false], [1280, 800, true], [768, 1024, false], [390, 844, false], [390, 844, true], [360, 740, false], [844, 390, false]]) {
    // Only the Listening room has a layout for a phone held sideways.
    if (width === 844 && name === 'Reading') continue;
    // Held sideways, the place for messages opens beside Previous and Review only when something was not saved; the bar and the paper stay.
    const beside = width !== 844;
    const where = `${name} ${width}x${height}${embedded ? ' inside the mock test' : ''}`;

    test(`${where}: marking a question moves nothing while the mark is being saved`, async ({ page }) => {
      const server = await open(page, name, { width, height, embedded });
      await expect(status(page, name)).toHaveCount(0);
      if (name === 'Listening') await page.locator('audio').first().evaluate((node) => { window.__audio = node; window.__reloads = 0; for (const type of ['loadstart', 'emptied', 'pause']) node.addEventListener(type, () => { window.__reloads += 1; }); });
      const before = await layout(page, name);
      server.hold = true;
      await bottomReview(page, name).check();
      await expect(status(page, name)).toHaveText('Đang lưu đánh dấu xem lại…');
      expect(await layout(page, name)).toEqual(before);
      server.release();
      await expect(status(page, name)).toHaveCount(0);
      expect(await layout(page, name)).toEqual(before);
      await expect(bottomReview(page, name)).toBeChecked();
      if (name === 'Listening') expect(await page.locator('audio').first().evaluate((node) => [node === window.__audio, window.__reloads])).toEqual([true, 0]);
    });

    test(`${where}: a mark that was not saved says so and can be sent again, and the bar keeps its height`, async ({ page }) => {
      const server = await open(page, name, { width, height, embedded });
      const before = await layout(page, name, beside);
      server.markStatus = 503;
      await bottomReview(page, name).check();
      await expect(status(page, name)).toContainText('Chưa lưu được đánh dấu xem lại ở 1 câu.');
      const retry = status(page, name).getByRole('button', { name: 'Thử lại' });
      await expect(retry).toBeInViewport({ ratio: 1 });
      await expectInSlot(page, name);
      expect(await layout(page, name, beside)).toEqual(before);
      if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${name}-${width}${embedded ? 'm' : ''}.png` });
      server.markStatus = 200;
      await retry.click();
      await expect(status(page, name)).toHaveCount(0);
      await expect(bottomReview(page, name)).toBeChecked();
    });

    test(`${where}: marks that could not be read leave the lowest field free to press and type in`, async ({ page }) => {
      const server = await open(page, name, { width, height, embedded });
      const free = await layout(page, name, beside);
      server.marksUnread = true;
      await page.reload();
      if (!embedded) await page.getByRole('button', { name: /^(Resume|Continue)/ }).click();
      await field(page, name, 1).waitFor();
      const retry = status(page, name).getByRole('button', { name: 'Thử lại' });
      await expect(retry).toBeInViewport({ ratio: 1 });
      await expectInSlot(page, name);
      expect(await layout(page, name, beside)).toEqual(free);
      // The lowest field that is wholly above the bar in the layout without a message.
      await field(page, name, 6).evaluate((node) => node.scrollIntoView({ block: 'center' }));
      const target = await page.evaluate(({ pane, bar }) => {
        const edge = document.querySelector(bar).getBoundingClientRect().top;
        const own = [...document.querySelectorAll(`${pane} input:not([type="checkbox"])`)].map((node) => node.getBoundingClientRect()).filter((box) => box.bottom <= edge).at(-1);
        return { x: own.x + own.width / 2, y: own.y + own.height - 2 };
      }, ROOMS[name]);
      await page.mouse.click(target.x, target.y);
      await page.keyboard.type('rope');
      expect(await page.evaluate(() => document.activeElement.value)).toBe('rope');
      server.marksUnread = false;
      await retry.click();
      await expect(status(page, name)).toHaveCount(0);
    });
  }

  test(`${name}: answers that were not saved come before review marks that were not`, async ({ page }) => {
    const server = await open(page, name, { width: 390, height: 844 });
    const answers = page.locator(ROOMS[name].slot).locator(ROOMS[name].answers);
    server.markStatus = 503; server.answerStatus = 422;
    await bottomReview(page, name).check();
    await expect(status(page, name).getByRole('button', { name: 'Thử lại' })).toBeVisible();
    await field(page, name, 1).fill('rope');
    await expect(answers).toContainText('1 answers have not been saved to the server.');
    await expect(answers.getByRole('button', { name: 'Retry' })).toBeInViewport({ ratio: 1 });
    // Still said to a screen reader, with nothing to see or press over the other message.
    await expect(status(page, name)).toContainText('Chưa lưu được đánh dấu xem lại');
    await expect(status(page, name).getByRole('button')).toHaveCount(0);
    expect((await status(page, name).boundingBox()).height).toBeLessThanOrEqual(1);
    server.answerStatus = 200;
    await answers.getByRole('button', { name: 'Retry' }).click();
    await expect(status(page, name).getByRole('button', { name: 'Thử lại' })).toBeVisible();
    await expect(answers).toHaveCount(0);
  });
}
