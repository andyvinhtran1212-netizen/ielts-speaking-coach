// Mục 878 (ROOM-OFFLINE-BANNER-SHIFT-1), EXAMROOM-0066 FR-014: the connection strip stands right above the bottom bar.
// Nothing the learner is reading moves when it appears, when it says "Back online" and when it leaves, it covers no
// answer field, and a field being typed in stays in sight. Measured on the built app; all questions are invented.
const { test, expect } = require('@playwright/test');
const { cors, installReadingHarness } = require('./reading-native-harness');
const bundle = require('../fixtures/reading-b13t2-staging-player.json');

const ATTEMPT = '27a00000-0000-4000-8000-000000000002';
const SITTING = '22222222-2222-4222-8222-222222222222';
const LAST_Q = Math.max(...bundle.questions.filter((q) => q.passage_order === 1).map((q) => q.q_num));
const room = (scope) => scope.locator('[data-exam-room]').first();
const strip = (scope) => scope.locator('[data-connection-banner]');

const bootReading = async ({ route, url }) => {
  if (url.pathname !== `/api/reading/test/${bundle.test_id}/boot`) return false;
  await route.fulfill({ headers: cors, json: { test: bundle, in_progress: { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] } } });
  return true;
};

async function openReading(page, { embedded = false } = {}) {
  await installReadingHarness(page, {
    bundle, examRooms: ['reading'], handleApi: bootReading,
    route: `/reading/exam/session?test_id=${bundle.test_id}${embedded ? '&mock_embed=1' : ''}`,
  });
  if (!embedded) await page.getByRole('button', { name: 'Continue' }).click();
  await expect(room(page).locator('section').first()).toBeAttached();
}

const listeningPaper = {
  id: 'LS-UI', test_id: 'LS-UI', title: 'Collection information', test_type: 'practice', audio_url: 'https://audio.fixture/recording.wav',
  sections: [1, 2].map((part) => ({ section_num: part, exercises: [{ id: `ex-${part}`, exercise_type: 'dictation', payload: {
    template_kind: 'form_completion', instruction: 'Write ONE WORD for each answer.',
    questions: Array.from({ length: 20 }, (_, i) => ({ q_num: (part - 1) * 20 + i + 1, prompt: 'Collection ____' })),
    template: { heading: 'Collection information', rows: Array.from({ length: 20 }, (_, i) => ({ label: `Detail ${i + 1}`, q_num: (part - 1) * 20 + i + 1 })) },
  } }] })),
};

const WAV = (() => {
  const n = 80000;
  const b = Buffer.alloc(44 + n);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(8000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36);
  b.writeUInt32LE(n, 40); b.fill(128, 44);
  return b;
})();

async function openListening(page, paper = listeningPaper) {
  await page.route('https://audio.fixture/**', (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: WAV }));
  await page.addInitScript(() => { HTMLMediaElement.prototype.play = function play() { this.dispatchEvent(new Event('play')); return Promise.resolve(); }; });
  await installReadingHarness(page, {
    route: '/listening/test/session?id=LS-UI&admin_preview=1&exam_room=on',
    handleApi: async ({ route, url }) => {
      if (url.pathname !== '/admin/listening/tests/LS-UI/player-preview') return false;
      await route.fulfill({ json: paper, headers: cors });
      return true;
    },
  });
  const check = page.getByRole('dialog', { name: 'Check your headphones' });
  await expect(room(page).or(check).first()).toBeVisible();
  if (await check.count()) await check.getByRole('button', { name: /Play/ }).click();
  await expect(page.locator('.ielts-test-paper input').first()).toBeVisible();
}

async function openQuiz(page) {
  const session = '00000000-0000-4000-8000-000000000878';
  const quiz = {
    bank: { id: 'bank-1', code: 'fixture-quiz', title: 'Fixture Quick-Check', skill_area: 'vocab', meta: { correct_to_master: 1, require_distinct_skill: false, require_production_to_master: false, provisional_on_single_mcq: false, max_attempts_per_word: 2 } },
    questions: [{ qid: 'q-1', item_key: 'alpha', input: 'choice', type: 'meaning', skill: 'meaning', prompt: 'Choose alpha.', options: ['Distractor', 'Correct choice'], answer: 1, explain: 'Fixture explanation.' }],
    word_cards: {},
  };
  await installReadingHarness(page, {
    route: '/quiz?bank=bank-1', examRooms: ['drill'],
    handleApi: async ({ route, url }) => {
      if (!url.pathname.startsWith('/api/quiz/')) return false;
      await route.fulfill({ headers: cors, json: url.pathname.endsWith('/resume') ? [] : url.pathname === '/api/quiz/banks/bank-1' ? quiz : { session_id: session, id: session, resume: [], ok: true } });
      return true;
    },
  });
  await expect(page.locator('.qz-opt').first()).toBeVisible();
}

async function openFlashcards(page) {
  await installReadingHarness(page, {
    route: '/vocabulary/flashcards/study?stack=wiki:fixture', examRooms: ['drill'],
    handleApi: async ({ route, url }) => {
      if (url.pathname !== '/api/vocabulary/categories/fixture/cards') return false;
      await route.fulfill({ headers: cors, json: { category: 'fixture', cards: ['alpha', 'beta'].map((slug) => ({ slug, headword: slug, definition_vi: 'nghĩa thử', collocations: [], synonyms: [], antonyms: [] })) } });
      return true;
    },
  });
  await expect(page.getByRole('group', { name: 'Chấm mức nhớ' })).toBeVisible();
}

async function openMock(page, { server = {} } = {}) {
  await installReadingHarness(page, {
    bundle, examRooms: ['mock', 'reading'], route: `/mock-exam?sitting=${SITTING}`,
    handleApi: async (request) => {
      const { route, url } = request;
      if (url.pathname === `/api/mock-exams/sittings/${SITTING}`) {
        if (server.readDelay) await new Promise((done) => { setTimeout(done, server.readDelay); });
        await route.fulfill({ headers: cors, json: {
          sitting: { id: SITTING, mock_exam_id: 'exam-1', user_id: '00000000-0000-4000-8000-0000000000bb', status: 'lrw_in_progress', sealed: true, listening_attempt_id: 'la-1', reading_attempt_id: ATTEMPT, listening_submitted_at: '2026-12-22T01:00:00Z', reading_submitted_at: null, writing_submitted_at: null, writing_submission: null },
          exam: { listening_test_id: 'listen-1', reading_test_code: bundle.test_id, reading_title: 'Fixture Mock', writing_task1: null, writing_task2: null, speaking_topic_set: {}, total_minutes: 150, reading_minutes: 60, writing_minutes: 60, review_sla_days: 3 },
          exam_mode: 'sequential', assigned_skills: null, active_section: 'reading', collected_section: null, section_time_left_seconds: 3000, section_duration_seconds: 3600,
        } });
        return true;
      }
      if (url.pathname.startsWith(`/api/mock-exams/sittings/${SITTING}/`)) {
        await route.fulfill({ headers: cors, json: { ok: true } });
        return true;
      }
      if (server.refuseSaves && request.request.method() !== 'GET') { await route.abort(); return true; }
      if (server.silentFrame && url.pathname.endsWith('/boot')) return new Promise(() => {});
      return bootReading(request);
    },
  });
  if (server.silentFrame) await expect(page.locator('iframe')).toBeVisible();
  else await expect(page.locator('iframe').contentFrame().locator('[data-exam-room] section').first()).toBeAttached();
}

/** Remembers where everything on the screen stands; the returned function says how far the furthest of it has moved. */
async function watch(scope) {
  const seen = await room(scope).evaluateHandle((root) => [...root.querySelectorAll('p, input, button, h2, h3, li, label')]
    .filter((el) => !el.closest('[data-connection-banner], [data-embedded-navigator]'))
    .map((el) => ({ el, box: el.getBoundingClientRect() }))
    .filter(({ box }) => box.height > 0 && box.top >= 0 && box.top < innerHeight));
  expect(await seen.evaluate((all) => all.length)).toBeGreaterThan(2);
  return () => seen.evaluate((all) => Math.max(...all.map(({ el, box }) => Math.abs(el.getBoundingClientRect().top - box.top))));
}

/** The strip is whole, in sight, and stands on whatever is the bottom bar there. */
async function expectAboveTheBar(scope, bar) {
  await expect(strip(scope)).toBeInViewport({ ratio: 1 });
  const at = await strip(scope).boundingBox();
  if (bar) expect(at.y + at.height).toBeLessThanOrEqual((await bar.boundingBox()).y + 1);
}

const ROOMS = {
  Reading: { open: openReading, bar: (page) => page.locator('[class*="bottomBar"]'), sizes: [[1280, 720], [390, 844], [844, 390]] },
  'Reading in a mock test frame': { open: (page) => openReading(page, { embedded: true }), sizes: [[1280, 620], [390, 700]] },
  Listening: { open: openListening, bar: (page) => page.locator('[class*="bottomBar"]'), sizes: [[1280, 720], [390, 844], [844, 390]] },
  'Quick Check': { open: openQuiz, sizes: [[1280, 720], [390, 664]] },
  Flashcards: { open: openFlashcards, sizes: [[1280, 720], [390, 844]] },
  'Mock test': { open: openMock, frame: true, sizes: [[1280, 720], [390, 844]] },
};

for (const [name, { open, bar, frame, sizes }] of Object.entries(ROOMS)) {
  for (const [width, height] of sizes) {
    test(`${name} ${width}x${height}: nothing moves when the connection drops, returns and settles`, async ({ page, context }) => {
      await page.setViewportSize({ width, height });
      await open(page);
      const scope = frame ? page.locator('iframe').contentFrame() : page;
      const moved = await watch(scope);
      await context.setOffline(true);
      await expect(strip(scope)).toBeVisible();
      await expectAboveTheBar(scope, bar?.(page));
      // One strip on the whole screen: the page around a frame leaves it to the room inside.
      if (frame) await expect(strip(page)).toHaveCount(0);
      expect(await moved()).toBe(0);
      if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${name.replaceAll(' ', '-')}-${width}.png` });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
      await context.setOffline(false);
      await expect(strip(scope).getByRole('status')).toHaveText(/Back online|Đã kết nối lại|Đã có mạng/);
      if (frame) await expect(strip(page)).toHaveCount(0);
      expect(await moved()).toBe(0);
      await expect(strip(scope)).toHaveCount(0, { timeout: 10_000 });
      expect(await moved()).toBe(0);
    });
  }
}

for (const [name, open, height] of [['Reading', openReading, 664], ['Listening', openListening, 844]]) {
  test(`${name} 390x${height}: the field being typed in at the foot of the work stays in sight`, async ({ page, context }) => {
    await page.setViewportSize({ width: 390, height });
    await open(page);
    if (name === 'Reading') await page.getByRole('tab', { name: 'Questions' }).click();
    const field = page.getByRole('textbox').nth(3);
    await field.focus();
    // Brings the field to the very foot of its column, where the strip takes its room.
    await field.evaluate((el) => el.scrollIntoView({ block: 'end' }));
    await expect(field).toBeInViewport({ ratio: 1 });
    const before = (await field.boundingBox()).y;
    await context.setOffline(true);
    await expect(strip(page)).toBeVisible();
    const at = await field.boundingBox();
    expect(before + at.height).toBeGreaterThan((await strip(page).boundingBox()).y);
    expect(at.y + at.height).toBeLessThanOrEqual((await strip(page).boundingBox()).y);
    await page.keyboard.type('kept');
    await expect(field).toHaveValue('kept');
  });
}

/** How much of the question shows, out of what its column has room for: the bar's row count depends on the font, so a long question may not fit whole. */
const shareOfColumnRoom = (question) => question.evaluate((el) => {
  let column = el.parentElement;
  while (getComputedStyle(column).overflowY !== 'auto') column = column.parentElement;
  const [q, c] = [el.getBoundingClientRect(), column.getBoundingClientRect()];
  return (Math.min(q.bottom, c.bottom) - Math.max(q.top, c.top)) / Math.min(q.height, c.height);
});

test('Reading 390x664: every question number can be pressed while the strip is up', async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  await openReading(page);
  await context.setOffline(true);
  await expect(strip(page)).toBeVisible();
  for (const q of [1, LAST_Q]) {
    await page.getByRole('button', { name: 'Review', exact: true }).click();
    await page.getByRole('dialog').locator(`button[data-q="${q}"]`).click();
    await expect.poll(() => shareOfColumnRoom(page.locator(`#q-${q}`))).toBeGreaterThanOrEqual(0.9);
  }
});

test('Reading 844x390: the last answer of a page that scrolls ends above the strip', async ({ page, context }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await openReading(page);
  await page.getByRole('tab', { name: 'Questions' }).click();
  await context.setOffline(true);
  await expect(strip(page)).toBeVisible();
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  const last = await page.locator(`#q-${LAST_Q}`).boundingBox();
  expect(last.y + last.height).toBeLessThanOrEqual((await strip(page).boundingBox()).y);
});

// Item 897 (ROOM-OFFLINE-SHIFT-REST-1).
for (const [width, height] of [[1280, 720], [390, 844]]) {
  test(`Mock test ${width}x${height}: the frame keeps its place through an outage, a slow return and a save that fails`, async ({ page, context }) => {
    await page.setViewportSize({ width, height });
    const server = {};
    await openMock(page, { server });
    const inside = page.locator('iframe').contentFrame();
    if (width < 768) await inside.getByRole('tab', { name: 'Questions' }).click();
    // The furthest the frame gets from where it stood, looked at on every painted screen.
    await page.evaluate(() => {
      const frame = document.querySelector('iframe');
      const from = frame.getBoundingClientRect().top;
      window.__moved = 0;
      const look = () => { window.__moved = Math.max(window.__moved, Math.abs(frame.getBoundingClientRect().top - from)); requestAnimationFrame(look); };
      look();
    });
    const moved = () => page.evaluate(() => window.__moved);
    const everywhere = async () => `${await page.locator('body').innerText()} ${await inside.locator('body').innerText()}`;
    await context.setOffline(true);
    await expect(strip(inside)).toContainText('Keep this tab open and do not reload it.');
    await inside.getByRole('textbox').first().fill('kept');
    Object.assign(server, { readDelay: 2_500, refuseSaves: true });
    await context.setOffline(false);
    for (let i = 0; i < 8; i += 1) {
      expect(await everywhere()).not.toContain('has been saved');
      await page.waitForTimeout(500);
    }
    expect(await moved()).toBe(0);
    server.refuseSaves = false;
  });
}

test('Mock test: a frame that has not opened its room leaves the strip to the page around it', async ({ page, context }) => {
  await openMock(page, { server: { silentFrame: true } });
  await context.setOffline(true);
  await expect(strip(page)).toContainText('Keep this tab open and do not reload it.');
});

for (const [name, paper] of [['practice', listeningPaper], ['test', { ...listeningPaper, test_type: 'full' }]]) {
  for (const [width, height] of [[1280, 720], [390, 844], [390, 664], [844, 390]]) {
    test(`Listening ${name} ${width}x${height}: a recording that fails moves nothing, and the keyboard reaches Reload audio`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await openListening(page, paper);
      const top = () => page.locator('#listening-paper').evaluate((el) => el.getBoundingClientRect().top);
      const before = await top();
      await page.locator('audio').last().evaluate((el) => el.dispatchEvent(new Event('error')));
      const alert = page.getByRole('alert').filter({ hasText: 'Audio' });
      await expect(alert).toBeVisible();
      if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/audio-${name}-${width}x${height}.png` });
      expect(await top()).toBe(before);
      const reload = page.getByRole('button', { name: 'Reload audio' });
      await reload.focus();
      await page.keyboard.press('Enter');
      await expect(alert).toHaveCount(0);
      expect(await top()).toBe(before);
    });
  }
}
