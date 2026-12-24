// LISTENING-ROOM-FIRST-TYPING-LOST-1 (item 907): entering the Listening room, the fields are locked until this tab may
// write, so nothing typed is dropped. A long wait is said in one line that moves no question. All questions are invented.
const { test, expect } = require('@playwright/test');
const { ATTEMPT, cors, installReadingHarness } = require('./reading-native-harness');

const WAIT = 'Loading your saved answers. You can answer in a moment.';
const WAV = (() => {
  const n = 8000;
  const b = Buffer.alloc(44 + n);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(8000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36);
  b.writeUInt32LE(n, 40); b.fill(128, 44);
  return b;
})();
const row = (q_num) => ({ q_num, prompt: `Sample ${q_num} ____` });
const pick = (q_num) => ({ q_num, prompt: `Pick ${q_num}`, options: ['A', 'B', 'C'].map((label) => ({ label, text: `Choice ${label}` })) });
const paper = (test_type) => ({
  id: 'LS-UI', test_id: 'LS-UI', title: 'Sample', test_type, audio_url: 'https://audio.fixture/recording.wav',
  sections: [{ section_num: 1, exercises: [
    { id: 'gap', payload: { template_kind: 'form_completion', questions: [row(1), row(2)], template: { heading: 'Form', rows: [{ label: 'Place', q_num: 1 }, { label: 'Day', q_num: 2 }] } } },
    { id: 'one', payload: { template_kind: 'mcq_3option', questions: [pick(3)] } },
    { id: 'many', payload: { template_kind: 'mcq_multi', questions: [pick(4), pick(5)], options: pick(4).options, metadata: { match_options: pick(4).options } } },
    { id: 'list', payload: { template_kind: 'plan_label', questions: [{ q_num: 6, prompt: 'Door' }], metadata: { letter_options: ['A', 'B'] } } },
    { id: 'keep', payload: { template_kind: 'keep_change', questions: [row(7)] } },
  ].map((exercise) => ({ exercise_type: 'dictation', ...exercise })) }],
});

/** Opens the room; `lease()` answers each request for the right to write. Returns the saved answers. */
async function open(page, { type = 'practice', mock = false, stored = [], lease }) {
  const saved = [];
  await page.route('https://audio.fixture/**', (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: WAV }));
  // Where question 1 stands in every frame, and whether the line is there.
  await page.addInitScript((words) => {
    window.__frames = [];
    const look = () => {
      const first = document.querySelector('#listening-paper [data-q-num="1"]');
      if (first) window.__frames.push([first.getBoundingClientRect().top, document.body.innerText.includes(words)]);
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, WAIT);
  const root = '/api/listening/tests/LS-UI';
  const attempt = {
    attempt_id: ATTEMPT, started_at: new Date().toISOString(), renderer_affinity: 'next', attempt_purpose: 'practice', write_guarded: true, answers: stored,
  };
  await installReadingHarness(page, {
    route: `/listening/test/session?id=LS-UI${mock ? '&mock_embed=1' : ''}`, examRooms: ['listening'],
    handleApi: async ({ route, url, request }) => {
      const reply = (json, status = 200) => route.fulfill({ json, status, headers: cors }).then(() => true);
      if (url.pathname === root) return reply(paper(type));
      if (url.pathname === `${root}/attempts/in-progress`) return reply({ attempt });
      if (url.pathname.endsWith('/review-flags')) return reply({ attempt_id: ATTEMPT, protocol: 'question-cas-v1', review_flags: [] });
      if (url.pathname.endsWith('/write-lease')) return (await lease()) ? reply({ lease_token: 'lease-1', expires_in_seconds: 60 }) : reply({ detail: 'busy' }, 503);
      if (request.method() === 'PATCH' && url.pathname.endsWith('/answers')) {
        const body = request.postDataJSON();
        saved.push([body.q_num, body.user_answer]);
        return reply({ attempt_id: ATTEMPT, q_num: body.q_num, user_answer: body.user_answer });
      }
      return false;
    },
  });
  if (!mock) await page.getByRole('button', { name: 'Resume test' }).click();
  await expect(page.locator('#listening-paper [data-q-num="7"]').first()).toBeAttached();
  return saved;
}

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const line = (page) => page.getByText(WAIT);
const first = (page) => page.locator('#listening-paper input[type="text"], #listening-paper input:not([type])').first();
const fields = (page) => page.evaluate(() => [...document.querySelectorAll('#listening-paper :is(input, select, textarea, button)')].map((el) => el.matches(':disabled')));

for (const mock of [false, true]) for (const [width, height] of [[1280, 720], [390, 844]]) {
  test(`${mock ? 'mock test' : 'practice'} ${width}px, slow start: every field waits, the line moves nothing, then typing is saved`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    let release;
    const held = new Promise((done) => { release = done; });
    const saved = await open(page, { type: mock ? 'full' : 'practice', mock, stored: [{ q_num: 2, user_answer: 'Monday' }], lease: () => held.then(() => true) });
    expect((await fields(page)).length).toBeGreaterThanOrEqual(9);
    expect(await fields(page)).not.toContain(false);
    await first(page).click({ force: true });
    await page.keyboard.type('early');
    await expect(line(page)).toBeInViewport({ ratio: 1 });
    await wait(300);
    release();
    await expect(first(page)).toBeEnabled();
    await expect(line(page)).toHaveCount(0);
    // Only the keep/change box still waits, for its own choice.
    expect((await fields(page)).filter(Boolean)).toHaveLength(1);
    await expect(first(page)).toHaveValue('');
    await expect(page.locator('#listening-paper input').nth(1)).toHaveValue('Monday');
    await first(page).fill('library');
    await expect.poll(() => saved).toContainEqual([1, 'library']);
    await expect(first(page)).toHaveValue('library');
    const frames = await page.evaluate(() => window.__frames);
    expect(frames.some(([, shown]) => shown)).toBe(true);
    const from = frames.findIndex(([, shown]) => shown) - 10;
    const to = frames.findLastIndex(([, shown]) => shown) + 10;
    expect([...new Set(frames.slice(from, to).map(([top]) => top))]).toHaveLength(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });
}

test('a quick start says nothing', async ({ page }) => {
  await open(page, { lease: () => wait(300).then(() => true) });
  await expect(first(page)).toBeEnabled();
  expect((await page.evaluate(() => window.__frames)).some(([, shown]) => shown)).toBe(false);
});

test('a second tab is read-only without the line; "Use this tab" opens its fields', async ({ page, context }) => {
  await open(page, { lease: async () => true });
  await expect(first(page)).toBeEnabled();
  const second = await context.newPage();
  const saved = await open(second, { lease: async () => true });
  await expect(second.getByRole('button', { name: 'Use this tab' })).toBeVisible();
  await wait(3_000);
  await expect(line(second)).toHaveCount(0);
  await expect(first(second)).toBeDisabled();
  await second.getByRole('button', { name: 'Use this tab' }).click();
  await expect(first(second)).toBeEnabled();
  await first(second).fill('library');
  await expect.poll(() => saved).toContainEqual([1, 'library']);
});

test('a full test: Play waits with the fields and opens after the retry', async ({ page }) => {
  let asked = 0;
  await open(page, { type: 'full', lease: async () => { asked += 1; return asked > 1; } });
  const play = page.getByRole('region', { name: 'Audio controls' }).getByRole('button', { name: /Play/ });
  await expect(page.getByText(/Unable to confirm your saved answers yet/)).toBeVisible();
  await expect(play).toBeDisabled();
  await expect(first(page)).toBeDisabled();
  await expect(play).toBeEnabled({ timeout: 10_000 });
  await expect(first(page)).toBeEnabled();
});
