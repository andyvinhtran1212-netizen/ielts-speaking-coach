// EXAMSPEAK-0072: a whole Full Test with the Speaking exam room on and off, from
// the last Part 1 question to the finalized chain, with a recorder that really
// runs. Both send the same answers in the same order. The network is a fixture: nothing is transcribed or graded.
const { test, expect } = require('@playwright/test');
const { API, SID, cors, installHarness } = require('./native-speaking-harness');

test.use({
  viewport: { width: 1280, height: 800 },
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

const P1 = SID;
const P2 = '22222222-2222-4222-8222-222222222202';
const P3 = '22222222-2222-4222-8222-222222222203';
const COUNT = { [P1]: 9, [P2]: 1, [P3]: 5 };
const PART = { [P1]: 1, [P2]: 2, [P3]: 3 };

const questions = (sessionId) => Array.from({ length: COUNT[sessionId] }, (_, i) => ({
  id: `p${PART[sessionId]}q${i + 1}`, part: PART[sessionId], order_num: i + 1,
  question_text: `Part ${PART[sessionId]} question ${i + 1}?`, subtopic: 'Home',
  ...(PART[sessionId] === 2 ? { cue_card_bullets: ['where it is', 'why you like it'] } : {}),
}));

for (const room of [true, false]) test(`Full Test, exam room ${room ? 'on' : 'off'}: Part 1 to 3, one upload per answer, one finalize`, async ({ page }) => {
  test.setTimeout(120_000);
  // Eight of nine Part 1 answers are already on the server.
  const answered = { [P1]: questions(P1).slice(0, 8).map((q) => q.id), [P2]: [], [P3]: [] };
  const uploads = [];
  const finalized = [];
  const session = (id) => ({
    id, session_id: id, mode: 'test_full', part: PART[id], topic: 'Home', status: 'in_progress',
    full_test_attempt_id: '44444444-4444-4444-8444-444444444444', submission_retry_safe: true, responses: [],
    response_receipts: answered[id].map((questionId) => ({ id: `r-${questionId}`, question_id: questionId })),
  });

  await page.clock.install();
  // Request bodies seen by a route handler leave out Blob parts, so the size of
  // each recording is read where it is sent.
  await page.addInitScript(() => {
    window.__audioSizes = [];
    const send = window.fetch.bind(window);
    window.fetch = (...args) => {
      const audio = args[1]?.body instanceof FormData ? args[1].body.get('audio_file') : null;
      if (audio) window.__audioSizes.push(audio.size);
      return send(...args);
    };
  });
  await page.route('**/js/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase: API, supabaseUrl: 'https://example.supabase.co', supabaseAnonKey: 'speaking-regression-test-key', examRoomSurfaces: room ? ['speaking'] : [] })});`,
  }));
  const dialogs = [];
  page.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  const { calls, pageErrors } = await installHarness(page, {
    session: () => session(P1),
    questions: questions(P1),
    expectBootstrapOnce: false,
    handleApi: async ({ route, request, path }) => {
      const reply = async (json) => { await route.fulfill({ json, headers: cors }); return true; };
      const method = request.method();
      if (method === 'POST' && path === '/sessions') return reply(session(request.postDataJSON().part === 2 ? P2 : P3));
      if (method === 'POST' && path === '/sessions/finalize-full-test') {
        finalized.push(request.postDataJSON());
        return reply({ accepted: true, session_ids: [P1, P2, P3] });
      }
      const match = /^\/sessions\/([^/]+)(\/.*)?$/.exec(path);
      if (!match || !COUNT[match[1]]) return false;
      const [, id, rest = ''] = match;
      if (method === 'POST' && rest === '/renderer-affinity') return reply({ session_id: id, renderer_affinity: 'next' });
      if (rest === '/questions' || rest === '/questions/generate') return reply(questions(id));
      if (method === 'POST' && rest === '/responses') {
        const body = request.postDataBuffer() || Buffer.alloc(0);
        const questionId = /name="question_id"\r\n\r\n([^\r]+)/.exec(body.toString('latin1'))?.[1];
        uploads.push({ id, questionId });
        answered[id].push(questionId);
        return reply({ response_id: `r-${questionId}`, question_id: questionId });
      }
      if (method === 'GET' && rest === '') return reply(session(id));
      return false;
    },
  });

  const answer = async (seconds) => {
    await page.locator('#prep-start-btn').click();
    await expect(page.locator('#rec-recording')).toBeVisible();
    await page.clock.runFor(seconds * 1000);
    await page.getByRole('button', { name: 'Dừng ghi âm' }).click();
    await page.locator('#rec-submit-btn').click();
  };
  const speakPart2 = async () => {
    await page.locator('#p2a-start-btn').click();
    await page.getByRole('button', { name: /Bắt đầu nói ngay/ }).click();
    await expect(page.locator('#state-p2c')).toHaveClass(/\bactive\b/);
  };
  const boxes = page.locator('dialog[open]');

  await expect(page.locator('#prep-q-counter')).toHaveText('Câu 9 / 9');
  await expect(page.locator('[data-exam-room-speaking]')).toHaveCount(room ? 1 : 0);
  await answer(16);

  // Part 2: no practice hint and no question before an early stop.
  await expect(page.locator('#state-p2a')).toHaveClass(/\bactive\b/, { timeout: 15_000 });
  await speakPart2();
  await page.clock.runFor(40_000);
  await expect(page.locator('[data-p2c-min-hint]')).toBeHidden();

  if (room) {
    // Leaving mid-answer asks, in English, and staying keeps the recorder running.
    await page.locator('header').getByRole('button').first().click();
    await expect(boxes).toHaveCount(1);
    await expect(boxes).toContainText('You have unsent recordings');
    await boxes.getByRole('button', { name: 'Stay' }).click();
    await expect(boxes).toHaveCount(0);
  }

  await page.locator('#state-p2c .practice-p2c-stop').click();
  await expect(boxes).toHaveCount(0);
  if (room) await expect(page.locator('[data-room-too-short]')).toContainText('Part 2 needs at least 80 seconds');
  expect(uploads.map((u) => u.id)).toEqual([P1]);

  await speakPart2();
  await page.clock.runFor(85_000);
  await page.locator('#state-p2c .practice-p2c-stop').click();

  for (let i = 1; i <= 5; i += 1) {
    await expect(page.locator('#prep-q-counter')).toHaveText(`Câu ${i} / 5`, { timeout: 15_000 });
    await answer(27);
  }

  await expect(page.locator('#state-completion')).toHaveClass(/\bactive\b/);
  await page.clock.runFor(10_000);
  await expect(page.locator('#completion-submit-status')).toHaveText('Đã xác nhận toàn bộ bản ghi trên máy chủ.');
  expect(uploads.map((u) => u.questionId)).toEqual(['p1q9', 'p2q1', 'p3q1', 'p3q2', 'p3q3', 'p3q4', 'p3q5']);
  const sizes = await page.evaluate(() => window.__audioSizes);
  expect(sizes).toHaveLength(7);
  expect(Math.min(...sizes)).toBeGreaterThan(0);
  expect(finalized).toEqual([{ p1_id: P1, p2_id: P2, p3_id: P3 }]);
  expect(calls.filter((call) => call === 'POST /sessions')).toHaveLength(2);

  // Everything is on the server: nothing on the way out may say otherwise.
  if (room) {
    const time = page.locator('header').first();
    const stopped = await time.innerText();
    await page.clock.runFor(60_000);
    expect(await time.innerText()).toBe(stopped);
    // Handed in: "Leave test" goes straight to the Speaking page, no question.
    await page.locator('header').getByRole('button').first().click();
    await expect(page).toHaveURL(/\/speaking$/);
  } else {
    await page.locator('#completion-ctas a').first().click();
    await expect(page).toHaveURL(/result/);
  }
  expect(dialogs).toEqual([]);
  expect(pageErrors).toEqual([]);
});

// LEARNER-V2-TAP-REST-2
for (const width of [390, 1280]) test(`the microphone button gives a finger 44 px beside the record button, ${width}px`, async ({ page }) => {
  const { tapArea } = await import('../visual/tap-area.mjs');
  await page.setViewportSize({ width, height: 844 });
  await page.addInitScript(() => {
    navigator.permissions.query = async () => ({ state: 'prompt', addEventListener() {}, removeEventListener() {} });
  });
  await page.route('**/js/runtime-config.js', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase: API, supabaseUrl: 'https://example.supabase.co', supabaseAnonKey: 'speaking-regression-test-key', examRoomSurfaces: ['speaking'] })});`,
  }));
  await installHarness(page, {
    session: { id: SID, session_id: SID, mode: 'practice', part: 1, topic: 'Home', status: 'in_progress', responses: [] },
    questions: questions(P1).slice(0, 3),
    expectBootstrapOnce: false,
  });
  const mic = await page.getByRole('button', { name: 'Cho phép micro' }).evaluate(tapArea);
  expect(mic.height).toBeGreaterThanOrEqual(43.5);
  expect(mic.width).toBeGreaterThanOrEqual(43.5);
  const record = await page.getByRole('button', { name: 'Bắt đầu ghi âm' }).evaluate(tapArea);
  expect(record.whole).toBe(true);
});
